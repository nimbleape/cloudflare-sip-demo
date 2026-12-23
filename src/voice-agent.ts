import { END_RESULT, END_TOOL_NAME, untilQuiet } from "./end-call";
import type { LogEntry } from "./vcon";
import { encodePacket, monoToStereo } from "./packet";
import SYSTEM_PROMPT from "./system-prompt.md";
import { runTool, TOOLS } from "./tools";
import { FRAME_MONO_BYTES, FRAME_MS, FRAME_SAMPLES, RATE, TTS, VOICE } from "./voice";

const LLM = "@cf/daily-co/phonellm-mini-alpha-2";
const STT = "@cf/deepgram/flux";

export const STT_RATE = 16_000; // what Flux is sent by default: 16 kHz mono s16le

/**
 * The voice agent itself, independent of how the call arrived (SIP or WhatsApp):
 *   caller audio (16 kHz mono) -> Flux STT -> LLM (+tools) -> Aura TTS -> 48 kHz paced into an ingest adapter socket.
 * The owner (a Durable Object) feeds it caller audio, gives it the ingest socket, and ends the call.
 */
export class VoiceAgent {
  #env: Env;
  #waitUntil: (promise: Promise<unknown>) => void;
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
  #closing = false; // time is up: say goodbye, ignore the caller
  #stopped = false;
  #history: Record<string, unknown>[] = [{ role: "system", content: SYSTEM_PROMPT }];

  #sttRate: number;

  /** Set by the call's owner: the model has asked to hang up. */
  onEndCall: () => void = () => {};
  /** Set by the call's owner: what was said and looked up, for the call's record. */
  onLog: (entry: LogEntry) => void = () => {};
  #tools: unknown[] = TOOLS;
  #runTool = runTool;

  /** Give this call's agent an extra prompt and different tools. Call before the conversation starts. */
  customise(extra: { prompt: string; tools: unknown[]; runTool: typeof runTool }) {
    this.#history = [{ role: "system", content: SYSTEM_PROMPT + extra.prompt }];
    this.#tools = extra.tools;
    this.#runTool = extra.runTool;
  }

  /** `sttRate`: the sample rate of the mono s16le audio given to `hear`, which Flux is opened at. */
  constructor(env: Env, waitUntil: (promise: Promise<unknown>) => void, sttRate = STT_RATE) {
    this.#sttRate = sttRate;
    this.#env = env;
    this.#waitUntil = waitUntil;
  }

  // ---- agent -> caller: ingest adapter ----

  /** Start playing into the ingest adapter's socket. `onClosed` fires if the socket goes away. */
  playTo(ws: WebSocket, onClosed: (why: string) => void) {
    this.#ingest = ws;
    this.#pacerStart = Date.now();
    this.#framesSent = 0;
    // Send a frame every 20 ms, speech if we have it and silence otherwise, so the track stays alive.
    this.#pacer = setInterval(() => this.#pace(ws), FRAME_MS / 2);
    ws.addEventListener("close", (event) => {
      console.log("ingest close", event.code, event.reason);
      onClosed("ingest closed");
    });
    ws.addEventListener("error", () => onClosed("ingest error"));
    ws.addEventListener("message", (event) =>
      console.log("ingest message from SFU", typeof event.data === "string" ? event.data.slice(0, 300) : `binary ${(event.data as ArrayBuffer).byteLength}`),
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

  // ---- caller -> agent: Flux ----

  /** Caller audio, 16 kHz mono s16le. Buffered until Flux is connected. */
  hear(mono: Uint8Array) {
    if (this.#flux) this.#flux.send(mono);
    else if (this.#fluxBacklog.length < 200) this.#fluxBacklog.push(mono);
  }

  startListening() {
    this.#waitUntil(this.#openFlux());
  }

  async #openFlux() {
    const resp = (await (this.#env.AI as any).run(STT, { encoding: "linear16", sample_rate: String(this.#sttRate) }, { websocket: true })) as {
      webSocket?: WebSocket;
    };
    const ws = resp.webSocket;
    if (!ws) throw new Error("Flux did not return a WebSocket");
    ws.accept();
    ws.addEventListener("message", (event) => this.#onFlux(event.data));
    ws.addEventListener("close", () => !this.#stopped && console.error("flux closed unexpectedly"));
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
      this.#waitUntil(this.#reply(msg.transcript.trim()));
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
    this.onLog({ at: Date.now(), kind: "caller", text: transcript });
    this.#history.push({ role: "user", content: transcript });
    try {
      // The model may answer, or ask for tools (then we run them and let it continue), at most 3 rounds.
      for (let round = 0; round < 3; round++) {
        const stream = (await (this.#env.AI as any).run(LLM, { messages: this.#history, tools: this.#tools, stream: true, max_tokens: 200 })) as ReadableStream;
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
              await this.say(sentence, turn);
            }
          }
          for (const call of delta?.tool_calls ?? []) {
            const c = (calls[call.index ?? 0] ??= { id: "", name: "", args: "" });
            if (call.id) c.id = call.id;
            if (call.function?.name) c.name += call.function.name;
            if (call.function?.arguments) c.args += call.function.arguments;
          }
        }
        if (pending.trim() && turn === this.#turn) await this.say(pending.trim(), turn);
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
          const ending = c.name === END_TOOL_NAME;
          if (ending) this.onEndCall();
          const result = ending ? END_RESULT : await this.#runTool(c.name, c.args);
          console.log("tool", c.name, c.args, JSON.stringify(result));
          if (!ending) this.onLog(toolEntry(c.name, c.args, result));
          this.#history.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(result) });
        }
      }
    } catch (error) {
      console.error("reply failed", error);
    }
  }

  /** The first thing the caller hears. */
  greet(text: string) {
    return this.say(text);
  }

  /** One Aura request per sentence; its audio is streamed into the playout buffer as it arrives. */
  async say(text: string, turn = this.#turn) {
    if (!text) return;
    console.log("agent:", text);
    this.onLog({ at: Date.now(), kind: "butler", text });
    const abort = new AbortController();
    this.#ttsAbort = abort;
    try {
      const res = (await (this.#env.AI as any).run(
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

  /** Resolves when we have finished talking. */
  whenQuiet() {
    return untilQuiet(() => this.#pcm.length > 0 || this.#ttsAbort !== null);
  }

  /** Time is up: drop whatever is in flight, say `text`, and wait (up to 12 s) for it to play out. */
  async sayFinal(text: string) {
    this.#closing = true;
    this.#turn++; // drops any reply in flight
    this.#ttsAbort?.abort();
    this.#pcm = new Uint8Array(0);
    await this.say(text, this.#turn);
    for (let waited = 0; this.#pcm.length > 0 && waited < 12_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500)); // let the last word out
  }

  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#turn++; // a reply still in flight must not keep speaking after hang-up
    if (this.#pacer) clearInterval(this.#pacer);
    this.#ttsAbort?.abort();
    for (const ws of [this.#ingest, this.#flux]) {
      try {
        ws?.close(1000, "done");
      } catch {}
    }
  }
}

/** A tool call for the record, without the nudge we add for the model's benefit. */
export function toolEntry(name: string, argsJson: string, result: unknown): LogEntry {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(argsJson || "{}");
  } catch {}
  const { then: _, ...rest } = (result ?? {}) as Record<string, unknown>;
  return { at: Date.now(), kind: "tool", name, args, result: rest };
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
