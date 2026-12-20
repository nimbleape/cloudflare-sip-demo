import { DurableObject } from "cloudflare:workers";
import { decodePacket, encodePacket, g711To16k, guessLaw, monoToStereo, type G711Law } from "./packet";
import SYSTEM_PROMPT from "./system-prompt.md";
import { runTool, TOOLS } from "./tools";
import { FRAME_MONO_BYTES, FRAME_MS, FRAME_SAMPLES, RATE, TTS, VOICE } from "./voice";
import type { CallLimiter } from "./limiter";
import { Sfu, SfuError, type Track } from "./sfu";

const LLM = "@cf/daily-co/phonellm-mini-alpha-2";
const STT = "@cf/deepgram/flux";

const STT_RATE = 16_000; // what we send Flux: the caller is 8 kHz G.711, upsampled 2x

const GREETING = "Good day, and welcome to the Cloudflare SIP demo line. How may I be of service?";

// This line is public, so every call is capped: Cloudflare has no max-duration setting for SIP calls
// (only inactivity timeouts), so a Durable Object alarm ends it with a polite goodbye.
const MAX_CALL_MS = 60_000;
const MAX_CONCURRENT_CALLS = 5; // across all callers; extra callers get a busy signal
const TIME_UP = "I'm afraid that's all the time we have for this demo. Thank you ever so much for calling, and cheerio.";

type SipEvent = { id: string; type: string; callId: string; destination?: string };

// The generated Env types don't know which class a Durable Object binding holds, so say so for RPC calls.
const limiterFor = (env: Env) => env.LIMITER.get(env.LIMITER.idFromName("agent")) as unknown as DurableObjectStub<CallLimiter>;

/** HMAC of the call id, used as the secret in the adapter URLs we hand to Cloudflare. */
export async function adapterToken(secret: string, callId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`adapter:${callId}`)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One phone call answered by an AI agent:
 *   caller track -> egress WS adapter -> (stereo->mono) -> Flux STT -> LLM -> Aura TTS
 *   -> (mono->stereo) -> ingest WS adapter -> agent track -> /mix -> caller.
 */
export class AgentCall extends DurableObject<Env> {
  #sfu = new Sfu(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_BEARER_TOKEN);
  #callId = "";
  #law: G711Law | null = null;
  #lastSample = 0;
  #started = false;
  #ended = false;
  #agentTrack: Track | null = null;
  #egressAdapterId: string | undefined;
  #ingest: WebSocket | null = null;
  #flux: WebSocket | null = null;
  #fluxBacklog: Uint8Array[] = [];
  #pacer: ReturnType<typeof setInterval> | null = null;
  #seq = 0;
  #ts = 0;
  #pacerStart = 0;
  #framesSent = 0;
  #pcm = new Uint8Array(0); // mono 48 kHz s16le waiting to be played
  #ttsAbort: AbortController | null = null;
  #speaking = false;
  #turn = 0; // bumped on every barge-in / new reply so stale work stops
  #closing = false; // time is up: say goodbye, ignore the caller, hang up
  #holdsSlot = false; // we took one of the concurrent-call slots and must give it back
  #history: Record<string, unknown>[] = [{ role: "system", content: SYSTEM_PROMPT }];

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
    this.#closing = true;
    this.#turn++; // drops any reply in flight
    this.#ttsAbort?.abort();
    this.#pcm = new Uint8Array(0);
    await this.#say(TIME_UP, this.#turn);
    for (let waited = 0; this.#pcm.length > 0 && waited < 12_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500)); // let the last word out
    await this.#sfu.terminateCall(this.#callId, "time_limit").catch((error) => console.error("terminate failed", error));
    await this.#teardown("time limit");
  }

  // ---- call setup ----

  async #start(origin: string) {
    if (this.#started) return;
    this.#started = true;
    try {
      // The line is public, so only MAX_CONCURRENT_CALLS calls run at once. The rest hear a busy tone.
      if (!(await limiterFor(this.env).acquire(this.#callId, MAX_CONCURRENT_CALLS, MAX_CALL_MS * 2))) {
        console.log("line busy, rejecting", this.#callId);
        this.#ended = true; // nothing to tear down
        await this.#sfu.rejectCall(this.#callId, 486, "Busy Here").catch((error) => console.error("reject failed", error));
        return;
      }
      this.#holdsSlot = true;
      // Accept in silence first: the agent's track does not exist until our ingest socket is up.
      const state = await this.#sfu.acceptCall(this.#callId, []);
      if (!state.callsIngress) throw new SfuError(200, "no_callsIngress");
      await this.ctx.storage.setAlarm(Date.now() + MAX_CALL_MS);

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
    this.ctx.storage.deleteAlarm().catch(() => {});
    if (this.#holdsSlot) {
      this.#holdsSlot = false;
      limiterFor(this.env).release(this.#callId).catch(() => {});
    }
    if (this.#pacer) clearInterval(this.#pacer);
    this.#ttsAbort?.abort();
    for (const ws of [this.#ingest, this.#flux]) {
      try {
        ws?.close(1000, "done");
      } catch {}
    }
    if (this.#egressAdapterId) await this.#sfu.closeAdapter(this.#egressAdapterId).catch(() => {});
  }

  // ---- agent -> caller: ingest adapter ----

  #onIngest(ws: WebSocket) {
    this.#ingest = ws;
    this.#pacerStart = Date.now();
    this.#framesSent = 0;
    // Send a frame every 20 ms, speech if we have it and silence otherwise, so the track stays alive.
    this.#pacer = setInterval(() => this.#pace(ws), FRAME_MS / 2);
    ws.addEventListener("close", (event) => {
      console.log("ingest close", event.code, event.reason);
      this.#teardown("ingest closed");
    });
    ws.addEventListener("error", () => this.#teardown("ingest error"));
    ws.addEventListener("message", (event) =>
      console.log("ingest message from SFU", typeof event.data === "string" ? event.data.slice(0, 300) : `binary ${(event.data as ArrayBuffer).byteLength}`),
    );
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
          await this.#say(GREETING);
        } catch (error) {
          console.error("mix/greeting failed", error instanceof SfuError ? error.code : error);
        }
      })(),
    );
  }

  #pace(ws: WebSocket) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const due = Math.floor((Date.now() - this.#pacerStart) / FRAME_MS) - this.#framesSent;
    for (let i = 0; i < Math.min(due, 5); i++) {
      let mono: Uint8Array;
      if (this.#pcm.length >= FRAME_MONO_BYTES) {
        mono = this.#pcm.subarray(0, FRAME_MONO_BYTES);
        this.#pcm = this.#pcm.subarray(FRAME_MONO_BYTES);
      } else if (this.#pcm.length > 0 && !this.#ttsAbort) {
        // The tail of a reply: pad with silence to a whole frame.
        mono = new Uint8Array(FRAME_MONO_BYTES);
        mono.set(this.#pcm);
        this.#pcm = new Uint8Array(0);
      } else {
        mono = new Uint8Array(FRAME_MONO_BYTES); // silence (or waiting for TTS to catch up)
      }
      ws.send(encodePacket(this.#seq++, this.#ts, monoToStereo(mono)));
      this.#ts += FRAME_SAMPLES;
      this.#framesSent++;
    }
    this.#speaking = this.#pcm.length > 0 || this.#ttsAbort !== null;
  }

  // ---- caller -> agent: egress adapter -> Flux ----

  #onEgress(ws: WebSocket) {
    ws.binaryType = "arraybuffer";
    this.ctx.waitUntil(this.#openFlux());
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
      if (this.#flux) this.#flux.send(mono);
      else if (this.#fluxBacklog.length < 200) this.#fluxBacklog.push(mono);
    });
    ws.addEventListener("close", () => this.#teardown("egress closed"));
  }

  async #openFlux() {
    const resp = (await (this.env.AI as any).run(STT, { encoding: "linear16", sample_rate: String(STT_RATE) }, { websocket: true })) as {
      webSocket?: WebSocket;
    };
    const ws = resp.webSocket;
    if (!ws) throw new Error("Flux did not return a WebSocket");
    ws.accept();
    ws.addEventListener("message", (event) => this.#onFlux(event.data));
    ws.addEventListener("close", () => !this.#ended && console.error("flux closed unexpectedly"));
    this.#flux = ws;
    for (const chunk of this.#fluxBacklog) ws.send(chunk);
    this.#fluxBacklog = [];
  }

  #onFlux(data: unknown) {
    if (typeof data !== "string" || this.#closing) return;
    let msg: { event?: string; transcript?: string };
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.event === "StartOfTurn" || msg.event === "EndOfTurn") console.log("flux", msg.event, msg.transcript ?? "");
    if (msg.event === "StartOfTurn" && this.#speaking) {
      this.#bargeIn();
    } else if (msg.event === "EndOfTurn" && msg.transcript?.trim()) {
      this.ctx.waitUntil(this.#reply(msg.transcript.trim()));
    }
  }

  // ---- thinking and speaking ----

  #bargeIn() {
    this.#turn++;
    this.#ttsAbort?.abort();
    this.#ttsAbort = null;
    this.#pcm = new Uint8Array(0);
    console.log("barge-in");
  }

  async #reply(transcript: string) {
    const turn = ++this.#turn;
    console.log("caller:", transcript);
    this.#history.push({ role: "user", content: transcript });
    try {
      // The model may answer, or ask for tools (then we run them and let it continue), at most 3 rounds.
      for (let round = 0; round < 3; round++) {
        const stream = (await (this.env.AI as any).run(LLM, { messages: this.#history, tools: TOOLS, stream: true, max_tokens: 200 })) as ReadableStream;
        const calls: { id: string; name: string; args: string }[] = [];
        let text = "";
        let pending = "";
        for await (const chunk of sse(stream)) {
          if (turn !== this.#turn) return; // interrupted
          const delta = chunk.choices?.[0]?.delta;
          const token: string = chunk.response ?? delta?.content ?? "";
          if (token) {
            pending += token;
            text += token;
            const cut = pending.search(/[.!?]\s/);
            if (cut >= 0) {
              const sentence = pending.slice(0, cut + 1).trim();
              pending = pending.slice(cut + 1);
              await this.#say(sentence, turn);
            }
          }
          for (const call of delta?.tool_calls ?? []) {
            const c = (calls[call.index ?? 0] ??= { id: "", name: "", args: "" });
            if (call.id) c.id = call.id;
            if (call.function?.name) c.name += call.function.name;
            if (call.function?.arguments) c.args += call.function.arguments;
          }
        }
        if (pending.trim() && turn === this.#turn) await this.#say(pending.trim(), turn);
        if (!calls.length) {
          this.#history.push({ role: "assistant", content: text.trim() });
          return;
        }
        // Keep the history valid even if the caller interrupts: assistant tool calls are always followed by results.
        this.#history.push({
          role: "assistant",
          content: text.trim() || null,
          tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })),
        });
        for (const c of calls) {
          const result = await runTool(c.name, c.args);
          console.log("tool", c.name, c.args, JSON.stringify(result));
          this.#history.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(result) });
        }
      }
    } catch (error) {
      console.error("reply failed", error);
    }
  }

  /** One Aura request per sentence; its audio is streamed into the playout buffer as it arrives. */
  async #say(text: string, turn = this.#turn) {
    if (!text) return;
    console.log("agent:", text);
    const abort = new AbortController();
    this.#ttsAbort = abort;
    try {
      const res = (await (this.env.AI as any).run(
        TTS,
        { text, speaker: VOICE, encoding: "linear16", container: "none", sample_rate: RATE },
        { returnRawResponse: true, signal: abort.signal },
      )) as Response;
      if (!res.ok || !res.body) throw new Error(`tts ${res.status}`);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || turn !== this.#turn) break;
        const joined = new Uint8Array(this.#pcm.length + value.length);
        joined.set(this.#pcm);
        joined.set(value, this.#pcm.length);
        this.#pcm = joined;
      }
    } catch (error) {
      if (!abort.signal.aborted) console.error("tts failed", error);
    } finally {
      if (this.#ttsAbort === abort) this.#ttsAbort = null;
    }
  }
}

/** Yield text tokens from a Workers AI server-sent-event stream (native or OpenAI-style chunks). */
async function* sse(stream: ReadableStream): AsyncGenerator<any> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") return;
      try {
        yield JSON.parse(payload);
      } catch {}
    }
  }
}
