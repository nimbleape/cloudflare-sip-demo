import { maskNumber } from "./mask";
import { backstopMs, startAgent, type CallAgent } from "./pipecat-agent";
import { DurableObject } from "cloudflare:workers";
import { adapterToken, limiterFor, MAX_CALL_MS, MAX_CONCURRENT_CALLS, TIME_UP } from "./agent";
import { decodePacket, stereo48ToMono16k, stereo48ToMono48k } from "./packet";
import { Sfu, SfuError, type Track } from "./sfu";
import { VoiceAgent } from "./voice-agent";
import { audioMid, keepSha256Fingerprints, WhatsAppCalls, type WhatsAppCallEvent } from "./whatsapp";

const REPLY = "Try out the demo by calling. Tap the button to talk to our AI butler.";
const REPLY_FALLBACK = "Try out the demo by calling. Tap the phone icon at the top of this chat to talk to our AI butler.";
/** At most one reply per sender in this window, so nobody can make us spam them or ourselves. */
const REPLY_EVERY_MS = 60_000;
/** How long "typing..." shows before the reply arrives. */
const TYPING_MS = 2_000;

export const GREETING = "Good day, and welcome to the Cloudflare demo line, on WhatsApp. How may I be of service?";

/** The name of the WhatsApp caller's transceiver in the SFU. The agent's track is pulled into it as `#wa-mic`. */
const CALLER_TRACK = "wa-mic";

/**
 * One WhatsApp call answered by the same AI agent as the phone line, with no media bridge:
 *   Meta's SDP offer -> one bidirectional SFU session (published as `wa-mic`) -> SFU answer back to Meta (pre_accept + accept)
 *   caller: egress adapter on `wa-mic` (48 kHz stereo PCM) -> VoiceAgent
 *   agent:  ingest adapter track "agent" -> pulled into the caller's own transceiver (`#wa-mic`), so no renegotiation.
 */
export class WhatsAppCall extends DurableObject<Env> {
  #sfu = new Sfu(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_BEARER_TOKEN);
  #graph = new WhatsAppCalls(this.env.WHATSAPP_TOKEN, this.env.WHATSAPP_PHONE_NUMBER_ID);
  // Flux is sent the caller's native 48 kHz, as a technical showcase. Set WHATSAPP_STT_RATE=16000 to downsample instead.
  #sttRate = (this.env as unknown as Record<string, string | undefined>).WHATSAPP_STT_RATE === "16000" ? 16_000 : 48_000;
  #voice: CallAgent = new VoiceAgent(this.env, (p) => this.ctx.waitUntil(p), this.#sttRate); // replaced by Pipecat when it starts
  #callId = "";
  #simulated = false; // a test call from /api/whatsapp/simulate: nothing is sent to Meta
  #started = false;
  #accepted = false;
  #ended = false;
  #holdsSlot = false;
  #session = ""; // the caller's SFU session
  #mid = "";
  #agentTrack: Track | null = null;
  #egressAdapterId: string | undefined;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      pair[1].accept();
      if (url.pathname.startsWith("/adapter/wa/ingest/")) this.#onIngest(pair[1]);
      else if (url.pathname.startsWith("/adapter/wa/egress/")) this.#onEgress(pair[1]);
      else return new Response("not found", { status: 404 });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Real calls: a Meta webhook event, forwarded by the Worker once its signature was checked.
    if (url.pathname === "/event") {
      const { event, origin } = (await request.json()) as { event: WhatsAppCallEvent; origin: string };
      const seen = `seen:${event.event}:${event.id}`; // Meta retries webhooks, so dedupe
      if (await this.ctx.storage.get(seen)) return new Response(null, { status: 204 });
      await this.ctx.storage.put(seen, Date.now());
      this.#callId = event.id;
      await this.ctx.storage.put("callId", event.id);
      if (event.event === "connect") console.log("whatsapp call from", maskNumber(event.from), event.id);
      if (event.event === "connect" && event.sdp) this.ctx.waitUntil(this.#start(event.sdp, origin).then(() => {}));
      else if (event.event === "terminate") this.ctx.waitUntil(this.#teardown(`meta terminate (${event.status ?? "?"}, ${event.duration ?? 0}s)`));
      return new Response(null, { status: 204 });
    }

    // A user's text message to the number, forwarded by the Worker (this object is named for the sender, not a call).
    if (url.pathname === "/message") {
      const { id, from } = (await request.json()) as { id: string; from: string };
      if (await this.ctx.storage.get(`seen:${id}`)) return new Response(null, { status: 204 }); // Meta retries
      await this.ctx.storage.put(`seen:${id}`, Date.now());
      console.log("whatsapp message from", maskNumber(from));
      const last = (await this.ctx.storage.get<number>("lastReply")) ?? 0;
      if (Date.now() - last < REPLY_EVERY_MS) return new Response(null, { status: 204 });
      await this.ctx.storage.put("lastReply", Date.now());
      this.ctx.waitUntil(
        (async () => {
          // "typing..." is only a nicety, so a failure here must not stop the reply. The pause lets them see it.
          await this.#graph.markReadAndType(id).then(() => new Promise((r) => setTimeout(r, TYPING_MS))).catch((e) => console.error("typing indicator failed", e));
          await this.#graph.sendCallButton(from, REPLY, "Call the demo").catch(async (error) => {
            console.error("call button failed, sending text", error);
            await this.#graph.sendText(from, REPLY_FALLBACK).catch((e) => console.error("text reply failed", e));
          });
        })(),
      );
      return new Response(null, { status: 204 });
    }

    // Test calls: act as Meta, so the whole media path can be exercised without a WhatsApp account.
    if (url.pathname === "/simulate") {
      const { sdp, origin, callId, pipecat } = (await request.json()) as { sdp: string; origin: string; callId: string; pipecat?: boolean };
      this.#callId = callId;
      this.#simulated = true;
      await this.ctx.storage.put("callId", callId);
      await this.ctx.storage.put("simulated", true);
      const answer = await this.#start(sdp, origin, pipecat);
      return answer ? Response.json({ callId, sdp: answer }) : Response.json({ error: "call not started" }, { status: 503 });
    }
    return new Response("not found", { status: 404 });
  }

  /** The time limit: say goodbye, let it play out, then hang up through Meta's API. */
  async alarm() {
    if (this.#ended) return;
    this.#callId ||= (await this.ctx.storage.get<string>("callId")) ?? "";
    this.#simulated ||= (await this.ctx.storage.get<boolean>("simulated")) ?? false;
    if (!this.#callId) return;
    console.log("whatsapp call time limit reached");
    await this.#voice.sayFinal(TIME_UP);
    await this.#end("time limit");
  }

  /** End the call from our side. */
  async #end(why: string) {
    if (this.#ended) return;
    await this.#hangUp();
    await this.#teardown(why);
  }

  async #hangUp() {
    if (this.#simulated) return;
    await this.#graph.terminate(this.#callId).catch((error) => console.error("terminate failed", error));
  }

  // ---- call setup ----

  /** Answer the offer. Returns the SDP answer given to Meta, or null if the call was not taken. */
  async #start(offerSdp: string, origin: string, usePipecat?: boolean): Promise<string | null> {
    if (this.#started) return null;
    this.#started = true;
    try {
      // Same line cap as the phone numbers. A busy WhatsApp line is rejected through Meta's API.
      if (!(await limiterFor(this.env).acquire(this.#callId, MAX_CONCURRENT_CALLS, MAX_CALL_MS * 2))) {
        console.log("whatsapp line busy, rejecting");
        this.#ended = true;
        if (!this.#simulated) await this.#graph.reject(this.#callId).catch((error) => console.error("reject failed", error));
        return null;
      }
      this.#holdsSlot = true;

      const mid = audioMid(offerSdp);
      if (!mid) throw new Error("offer has no audio line");
      this.#mid = mid;
      console.log("whatsapp offer", JSON.stringify(offerSdp));
      // Starts alongside the media setup; only answering waits for it.
      const starting = startAgent(this.env, (p) => this.ctx.waitUntil(p), {
        callId: this.#callId,
        channel: "whatsapp",
        inRate: this.#sttRate,
        fallback: this.#voice,
        onEnded: (why) => this.#end(why),
        usePipecat,
      }).then((agent) => {
        this.#voice = agent;
        if (this.#ended) agent.stop(); // they gave up while it was starting
      });
      this.#session = await this.#sfu.newSession(true); // thirdparty: Renan's option for peers like WhatsApp
      // With a=ice-lite in the offer the SFU answers setup:passive; without it, setup:active (DTLS client), which is what Meta expects.
      const answer = keepSha256Fingerprints(await this.#sfu.publishBidirectional(this.#session, offerSdp.replace(/^a=ice-lite\r?\n/gm, ""), mid, CALLER_TRACK));
      console.log("whatsapp answer", JSON.stringify(answer));

      if (!this.#simulated) {
        // pre_accept lets Meta connect media before the call is answered; accept must carry the identical SDP.
        await this.#graph.preAccept(this.#callId, answer);
      }
      await starting;
      if (this.#ended) return null;
      if (!this.#simulated) await this.#graph.accept(this.#callId, answer);
      this.#accepted = true;
      await this.ctx.storage.setAlarm(Date.now() + backstopMs(this.#voice, MAX_CALL_MS));

      // A test caller only gets the answer from our response, and sends no media until it has it.
      if (this.#simulated) this.ctx.waitUntil(this.#connectMedia(origin).catch((error) => this.#failed(error)));
      else await this.#connectMedia(origin);
      return answer;
    } catch (error) {
      await this.#failed(error);
      return null;
    }
  }

  async #failed(error: unknown) {
    console.error("whatsapp start failed", error instanceof SfuError ? error.code : error);
    if (!this.#simulated) {
      await (this.#accepted ? this.#graph.terminate(this.#callId) : this.#graph.reject(this.#callId)).catch(() => {});
    }
    await this.#teardown("setup failed");
  }

  /** The two SFU adapters that join the caller to the agent. */
  async #connectMedia(origin: string) {
      const token = await adapterToken(this.env.SIP_SIGNING_SECRET, this.#callId);
      const wss = origin.replace(/^http/, "ws");
      const path = (kind: string) => `${wss}/adapter/wa/${kind}/${encodeURIComponent(this.#callId)}?token=${token}`;
      const ingest = await retry(() => this.#sfu.createIngestAdapter(path("ingest"), "agent"));
      this.#agentTrack = { sessionId: ingest.sessionId, trackName: "agent" };
      // The caller's track only exists once Meta's media connects (ICE + DTLS), which takes a few seconds after accept.
      const egress = await retry(() => this.#sfu.createEgressAdapter({ sessionId: this.#session, trackName: CALLER_TRACK }, path("egress")), 40);
      this.#egressAdapterId = egress.adapterId;
  }

  async #teardown(why: string) {
    if (this.#ended) return;
    this.#ended = true;
    console.log("whatsapp teardown", why);
    this.ctx.storage.deleteAlarm().catch(() => {});
    if (this.#holdsSlot) {
      this.#holdsSlot = false;
      limiterFor(this.env).release(this.#callId).catch(() => {});
    }
    this.#voice.stop();
    if (this.#egressAdapterId) await this.#sfu.closeAdapter(this.#egressAdapterId).catch(() => {});
    if (this.#session && this.#mid) await this.#sfu.closeTrack(this.#session, this.#mid).catch(() => {});
  }

  // ---- agent -> caller ----

  #onIngest(ws: WebSocket) {
    this.#voice.playTo(ws, (why) => this.#teardown(why));
    this.ctx.waitUntil(
      (async () => {
        try {
          // Meta's PeerConnection connects only after our accept, so the pull answers 425 until then.
          // A brand new ingest track can also answer invalid_params for a moment.
          for (let attempt = 1; ; attempt++) {
            try {
              await this.#sfu.pullInto(this.#session, CALLER_TRACK, this.#agentTrack!);
              console.log("agent track pulled into the caller's transceiver, attempt", attempt);
              break;
            } catch (error) {
              const retryable = error instanceof SfuError && (error.status === 425 || error.code === "invalid_params" || error.code === "session_error");
              if (!retryable || attempt >= 30 || this.#ended) throw error;
              await new Promise((r) => setTimeout(r, 350));
            }
          }
          await this.#voice.greet(GREETING);
        } catch (error) {
          console.error("pull/greeting failed", error instanceof SfuError ? error.code : error);
          await this.#hangUp();
          await this.#teardown("pull failed");
        }
      })(),
    );
  }

  // ---- caller -> agent ----

  #onEgress(ws: WebSocket) {
    console.log("whatsapp flux input rate", this.#sttRate);
    ws.binaryType = "arraybuffer";
    this.#voice.startListening();
    let packets = 0;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") return;
      const packet = decodePacket(new Uint8Array(event.data as ArrayBuffer));
      if (!packet || !packet.payload.length) return;
      if (packets === 0 || packets === 100) console.log("whatsapp egress packet", packets, packet.sequenceNumber, packet.timestamp, packet.payload.length);
      packets++;
      // Observed: for a WebRTC (Opus) track the egress adapter gives 48 kHz stereo s16le PCM, 3840 B per 20 ms.
      this.#voice.hear(this.#sttRate === 48_000 ? stereo48ToMono48k(packet.payload) : stereo48ToMono16k(packet.payload));
    });
    ws.addEventListener("close", () => this.#teardown("egress closed"));
  }
}

/** Adapter creation once answered 503 "Backend error" and then worked on the next try. */
async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const transient = error instanceof SfuError && (error.status >= 500 || error.code === "internal_error" || error.code === "upstream_error");
      if (!transient || attempt >= attempts) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
