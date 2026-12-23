import { untilQuiet } from "./end-call";
import { encodePacket, monoToStereo } from "./packet";
import type { Channel } from "./pipecat";
import type { VoiceAgent } from "./voice-agent";
import { FRAME_MONO_BYTES, FRAME_MS, FRAME_SAMPLES, RATE } from "./voice";

/** Which agent answers real calls: Pipecat in a container, or (false) the hand-built `VoiceAgent`. */
export const PIPECAT_ON_LIVE_CALLS = true;
/** WhatsApp callers are recorded, and told so: they are sent a link to listen and delete. Phone callers get no link. */
const RECORD_CHANNEL: Channel = "whatsapp";

const READY_BUDGET_MS = 12_000; // a SIP call that isn't answered in about 30 s is dropped by Cloudflare

export type CallAgent = Pick<VoiceAgent, "playTo" | "startListening" | "hear" | "greet" | "sayFinal" | "whenQuiet" | "stop">;

type Options = {
  callId: string;
  channel: Channel;
  inRate: number; // of the mono s16le given to `hear`
  fallback: CallAgent;
  onEnded: (why: string) => void; // the agent has finished with the call (time up)
  usePipecat?: boolean;
};

/** A Pipecat agent that is up and waiting, or the fallback if it can't be had. Call this before answering. */
export async function startAgent(env: Env, waitUntil: (p: Promise<unknown>) => void, options: Options): Promise<CallAgent> {
  if (!(options.usePipecat ?? PIPECAT_ON_LIVE_CALLS)) return options.fallback;
  const agent = new PipecatAgent(options);
  const connected = agent.connect(env);
  waitUntil(connected.catch(() => {}));
  try {
    await Promise.race([connected, new Promise((_, reject) => setTimeout(() => reject(new Error("too slow")), READY_BUDGET_MS))]);
    console.log("pipecat ready", options.callId);
    return agent;
  } catch (error) {
    console.error("pipecat unavailable, using the built-in agent", options.callId, String(error));
    agent.stop();
    return options.fallback;
  }
}

/** Whether this agent is recording the call. */
export const isRecording = (agent: CallAgent) => agent instanceof PipecatAgent && agent.recording;

/** The container enforces the time limit for Pipecat calls, so our own alarm is only a backstop. */
export const backstopMs = (agent: CallAgent, maxCallMs: number) => (agent instanceof PipecatAgent ? maxCallMs + 45_000 : maxCallMs);

/**
 * Looks like `VoiceAgent` to the call's Durable Object, but the conversation happens in the container:
 * caller PCM goes down a WebSocket and the agent's 48 kHz PCM comes back, to be paced into the ingest adapter.
 */
class PipecatAgent implements CallAgent {
  #options: Options;
  #box: WebSocket | null = null;
  #ingest: WebSocket | null = null;
  #pacer: ReturnType<typeof setInterval> | null = null;
  #seq = 0;
  #ts = 0;
  #pacerStart = 0;
  #framesSent = 0;
  #pcm = new Uint8Array(0);
  #lastHeard = 0;
  #lastAudio = 0;
  #greeted = false;
  #ending: string | null = null;
  #stopped = false;

  constructor(options: Options) {
    this.#options = options;
  }

  get recording() {
    return this.#options.channel === RECORD_CHANNEL;
  }

  async connect(env: Env): Promise<void> {
    const { callId, channel, inRate } = this.#options;
    const box = env.PIPECAT.get(env.PIPECAT.idFromName(callId));
    const query = `channel=${channel}&rate=${inRate}&out_rate=${RATE}&hold=1&record=${channel === RECORD_CHANNEL ? 1 : 0}`;
    const response = await box.fetch(`https://box/call?${query}`, { headers: { Upgrade: "websocket" } });
    const ws = response.webSocket;
    if (!ws) throw new Error(`no websocket (${response.status})`);
    ws.accept();
    ws.binaryType = "arraybuffer";
    if (this.#stopped) return ws.close(1000, "not wanted");
    this.#box = ws;
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return this.#onAudio(new Uint8Array(event.data as ArrayBuffer));
        const message = JSON.parse(event.data) as { type: string; reason?: string };
        if (message.type === "ready") resolve();
        else if (message.type === "clear") this.#pcm = new Uint8Array(0); // the caller interrupted
        else if (message.type === "session.ending") {
          console.log("pipecat session ending", event.data);
          this.#ending = message.reason ?? "ended";
        }
      });
      ws.addEventListener("close", () => {
        reject(new Error("closed before it was ready"));
        this.#finish();
      });
    });
  }

  /** Let what is left play out, then tell the owner. */
  async #finish() {
    if (this.#stopped || !this.#greeted) return;
    for (let waited = 0; this.#pcm.length >= FRAME_MONO_BYTES && waited < 12_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    if (!this.#stopped) this.#options.onEnded(`pipecat ${this.#ending ?? "connection lost"}`);
  }

  #onAudio(chunk: Uint8Array) {
    const joined = new Uint8Array(this.#pcm.length + chunk.length);
    joined.set(this.#pcm);
    joined.set(chunk, this.#pcm.length);
    this.#pcm = joined;
    this.#lastAudio = Date.now();
  }

  playTo(ws: WebSocket, onClosed: (why: string) => void) {
    this.#ingest = ws;
    this.#pacerStart = Date.now();
    this.#framesSent = 0;
    this.#pacer = setInterval(() => this.#pace(ws), FRAME_MS / 2);
    ws.addEventListener("close", (event) => {
      console.log("ingest close", event.code, event.reason);
      onClosed("ingest closed");
    });
    ws.addEventListener("error", () => onClosed("ingest error"));
  }

  /** A frame every 20 ms: speech if we have it, silence otherwise, so the track stays alive. */
  #pace(ws: WebSocket) {
    // Flux stops transcribing after a few seconds with no audio, so fill any gap in the caller's.
    if (this.#greeted && Date.now() - this.#lastHeard > 200) this.hear(new Uint8Array(this.#options.inRate / 5)); // 100 ms
    if (ws.readyState !== WebSocket.OPEN) return;
    const due = Math.floor((Date.now() - this.#pacerStart) / FRAME_MS) - this.#framesSent;
    for (let i = 0; i < Math.min(due, 5); i++) {
      let mono = new Uint8Array(FRAME_MONO_BYTES);
      if (this.#pcm.length >= FRAME_MONO_BYTES) {
        mono = this.#pcm.slice(0, FRAME_MONO_BYTES);
        this.#pcm = this.#pcm.slice(FRAME_MONO_BYTES);
      } else if (this.#pcm.length && Date.now() - this.#lastAudio > 100) {
        mono.set(this.#pcm); // the tail of a reply
        this.#pcm = new Uint8Array(0);
      }
      ws.send(encodePacket(this.#seq++, this.#ts, monoToStereo(mono)));
      this.#ts += FRAME_SAMPLES;
      this.#framesSent++;
    }
  }

  startListening() {} // the container is already listening

  hear(mono: Uint8Array) {
    this.#lastHeard = Date.now();
    if (this.#box?.readyState === WebSocket.OPEN) this.#box.send(mono);
  }

  /** The caller can hear us now. The container speaks its own greeting and starts its one-minute clock. */
  async greet(_text: string) {
    this.#greeted = true;
    if (this.#box?.readyState !== WebSocket.OPEN) return this.#options.onEnded("pipecat gone before greeting");
    this.#box.send(JSON.stringify({ type: "start" }));
  }

  async sayFinal(_text: string) {} // the container says its own goodbye

  whenQuiet() {
    return untilQuiet(() => this.#pcm.length >= FRAME_MONO_BYTES || Date.now() - this.#lastAudio < 200);
  }

  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#pacer) clearInterval(this.#pacer);
    for (const ws of [this.#ingest, this.#box]) {
      try {
        ws?.close(1000, "done");
      } catch {}
    }
  }
}
