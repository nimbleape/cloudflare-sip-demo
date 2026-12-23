import { DurableObject } from "cloudflare:workers";
import { decodePacket, g711To16k, guessLaw, type G711Law } from "./packet";
import type { CallLimiter } from "./limiter";
import { note, record } from "./call-record";
import { maskNumber } from "./mask";
import { backstopMs, startAgent, type CallAgent } from "./pipecat-agent";
import { Sfu, SfuError, type Track } from "./sfu";
import type { LogEntry } from "./vcon";
import { VoiceAgent } from "./voice-agent";

export const GREETING = "Good day, and welcome to the Cloudflare SIP demo line. This call is saved as a vCon. How may I be of service?";

// This line is public, so every call is capped: Cloudflare has no max-duration setting for SIP calls
// (only inactivity timeouts), so a Durable Object alarm ends it with a polite goodbye.
export const MAX_CALL_MS = 60_000;
export const MAX_CONCURRENT_CALLS = 5; // across all callers; extra callers get a busy signal
export const TIME_UP = "I'm afraid that's all the time we have for this demo. Thank you ever so much for calling, and cheerio.";

type SipEvent = { id: string; type: string; callId: string; destination?: string };

// The generated Env types don't know which class a Durable Object binding holds, so say so for RPC calls.
export const limiterFor = (env: Env) => env.LIMITER.get(env.LIMITER.idFromName("agent")) as unknown as DurableObjectStub<CallLimiter>;

/** HMAC of the call id, used as the secret in the adapter URLs we hand to Cloudflare. */
export async function adapterToken(secret: string, callId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`adapter:${callId}`)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One phone call answered by an AI agent. This class is the SIP side: accept/reject/terminate, the call cap,
 * and the G.711 caller audio. The conversation itself is `VoiceAgent`.
 *   caller track -> egress WS adapter -> G.711 -> 16 kHz -> VoiceAgent -> ingest WS adapter -> agent track -> /mix -> caller.
 */
export class AgentCall extends DurableObject<Env> {
  #sfu = new Sfu(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_BEARER_TOKEN);
  #voice: CallAgent = this.#builtInAgent(); // replaced by Pipecat when it starts

  #builtInAgent(): VoiceAgent {
    const agent = new VoiceAgent(this.env, (p) => this.ctx.waitUntil(p));
    agent.onEndCall = () => void this.endAfterGoodbye();
    agent.onLog = (entry) => this.ctx.waitUntil(this.note(entry));
    return agent;
  }

  /** Note something for this call's record. */
  async note(entry: LogEntry): Promise<void> {
    await note(this.ctx.storage, entry);
  }

  /** The `end_call` tool, for either agent. */
  async endAfterGoodbye(): Promise<void> {
    this.ctx.waitUntil(this.#voice.whenQuiet().then(() => this.#hangUp("agent said goodbye")));
  }
  #callId = "";
  #law: G711Law | null = null;
  #lastSample = 0;
  #started = false;
  #ended = false;
  #agentTrack: Track | null = null;
  #egressAdapterId: string | undefined;
  #holdsSlot = false; // we took one of the concurrent-call slots and must give it back

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      pair[1].accept(); // no hibernation: we need timers and a live Flux socket
      if (url.pathname.startsWith("/adapter/ingest/")) this.#onIngest(pair[1]);
      else if (url.pathname.startsWith("/adapter/egress/")) this.#onEgress(pair[1]);
      else return new Response("not found", { status: 404 });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === "/event") {
      const { event, origin } = (await request.json()) as { event: SipEvent; origin: string };
      const seen = `seen:${event.id}`;
      if (await this.ctx.storage.get(seen)) return new Response(null, { status: 204 });
      await this.ctx.storage.put(seen, Date.now());
      this.#callId = event.callId;
      await this.ctx.storage.put("callId", event.callId); // the alarm needs it if this object was evicted
      if (event.type === "sip.incoming_call") this.ctx.waitUntil(this.#start(origin));
      else if (event.type === "sip.call_ended") this.ctx.waitUntil(this.#teardown("call ended"));
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  /** The time limit: say goodbye, let it play out, then end the call on the SIP side. */
  async alarm() {
    if (this.#ended) return;
    this.#callId ||= (await this.ctx.storage.get<string>("callId")) ?? "";
    if (!this.#callId) return;
    console.log("call time limit reached", this.#callId);
    await this.#voice.sayFinal(TIME_UP);
    await this.#hangUp("time limit");
  }

  /** End the call from our side. */
  async #hangUp(why: string) {
    if (this.#ended) return;
    await this.#sfu.terminateCall(this.#callId, "time_limit").catch((error) => console.error("terminate failed", error));
    await this.#teardown(why);
  }

  // ---- call setup ----

  async #start(origin: string) {
    if (this.#started) return;
    this.#started = true;
    // Who rang, masked. The webhook omits the number, so ask for the call's state, without holding up the answer.
    this.ctx.waitUntil(
      this.#sfu
        .getCall(this.#callId)
        .then((call) => console.log("phone call from", maskNumber(call.sipFrom), this.#callId))
        .catch((error) => console.error("caller lookup failed", error instanceof SfuError ? error.code : error)),
    );
    try {
      // The line is public, so only MAX_CONCURRENT_CALLS calls run at once. The rest hear a busy tone.
      if (!(await limiterFor(this.env).acquire(this.#callId, MAX_CONCURRENT_CALLS, MAX_CALL_MS * 2))) {
        console.log("line busy, rejecting", this.#callId);
        this.#ended = true; // nothing to tear down
        await this.#sfu.rejectCall(this.#callId, 486, "Busy Here").catch((error) => console.error("reject failed", error));
        return;
      }
      this.#holdsSlot = true;
      // Don't answer until the agent is ready: the caller hears ringing while Pipecat's container starts.
      this.#voice = await startAgent(this.env, (p) => this.ctx.waitUntil(p), {
        callId: this.#callId,
        channel: "sip",
        inRate: 16_000,
        fallback: this.#voice,
        onEnded: (why) => this.#hangUp(why),
      });
      if (this.#ended) return this.#voice.stop(); // they gave up while it was starting
      // Accept in silence first: the agent's track does not exist until our ingest socket is up.
      const state = await this.#sfu.acceptCall(this.#callId, []);
      await this.ctx.storage.put("startedAt", Date.now());
      if (!state.callsIngress) throw new SfuError(200, "no_callsIngress");
      await this.ctx.storage.setAlarm(Date.now() + backstopMs(this.#voice, MAX_CALL_MS));

      const token = await adapterToken(this.env.SIP_SIGNING_SECRET, this.#callId);
      const wss = origin.replace(/^http/, "ws");
      const ingestUrl = `${wss}/adapter/ingest/${this.#callId}?token=${token}`;
      const egressUrl = `${wss}/adapter/egress/${this.#callId}?token=${token}`;

      const ingest = await this.#sfu.createIngestAdapter(ingestUrl, "agent");
      this.#agentTrack = { sessionId: ingest.sessionId, trackName: "agent" };
      const egress = await this.#sfu.createEgressAdapter(state.callsIngress, egressUrl);
      this.#egressAdapterId = egress.adapterId;
    } catch (error) {
      console.error("agent start failed", this.#callId, error instanceof SfuError ? error.code : error);
      await this.#sfu.terminateCall(this.#callId, "agent_setup_failed").catch(() => {});
      await this.#teardown("setup failed");
    }
  }

  async #teardown(why: string) {
    if (this.#ended) return;
    this.#ended = true;
    console.log("agent teardown", this.#callId, why);
    this.ctx.waitUntil(record(this.env, this.ctx.storage, "sip").catch((error) => console.error("record failed", error)));
    this.ctx.storage.deleteAlarm().catch(() => {});
    if (this.#holdsSlot) {
      this.#holdsSlot = false;
      limiterFor(this.env).release(this.#callId).catch(() => {});
    }
    this.#voice.stop();
    if (this.#egressAdapterId) await this.#sfu.closeAdapter(this.#egressAdapterId).catch(() => {});
  }

  // ---- agent -> caller: ingest adapter ----

  #onIngest(ws: WebSocket) {
    this.#voice.playTo(ws, (why) => this.#teardown(why));
    // Now the track can exist: put it in the caller's mix, then greet.
    this.ctx.waitUntil(
      (async () => {
        try {
          await new Promise((r) => setTimeout(r, 300));
          // The first attempt once got invalid_params (track not live yet), so retry briefly.
          for (let attempt = 1; ; attempt++) {
            try {
              await this.#sfu.setMix(this.#callId, crypto.randomUUID(), [this.#agentTrack!]);
              break;
            } catch (error) {
              if (attempt >= 4 || !(error instanceof SfuError && error.code === "invalid_params")) throw error;
              await new Promise((r) => setTimeout(r, 300));
            }
          }
          await this.#voice.greet(GREETING);
        } catch (error) {
          console.error("mix/greeting failed", error instanceof SfuError ? error.code : error);
        }
      })(),
    );
  }

  // ---- caller -> agent: egress adapter ----

  #onEgress(ws: WebSocket) {
    ws.binaryType = "arraybuffer";
    this.#voice.startListening();
    let packets = 0;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") return;
      const packet = decodePacket(new Uint8Array(event.data as ArrayBuffer));
      if (!packet || !packet.payload.length) return;
      if (packets === 0 || packets === 100 || packets === 300) {
        const hex = Array.from(packet.payload.subarray(0, 32), (v) => v.toString(16).padStart(2, "0")).join("");
        console.log("egress packet", packets, packet.sequenceNumber, packet.timestamp, packet.payload.length, hex);
      }
      packets++;
      // Observed: the egress adapter hands over the SIP track's native G.711 (160 B = 20 ms at 8 kHz).
      this.#law ??= guessLaw(packet.payload);
      const { pcm: mono, last } = g711To16k(packet.payload, this.#law, this.#lastSample);
      this.#lastSample = last;
      this.#voice.hear(mono);
    });
    ws.addEventListener("close", () => this.#teardown("egress closed"));
  }
}
