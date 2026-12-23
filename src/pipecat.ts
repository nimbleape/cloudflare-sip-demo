import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { type AgentCall, GREETING as PHONE_GREETING, TIME_UP } from "./agent";
import { END_RESULT, END_TOOL_NAME } from "./end-call";
import SYSTEM_PROMPT from "./system-prompt.md";
import { runTool, TOOLS } from "./tools";
import type { LogEntry } from "./vcon";
import { toolEntry } from "./voice-agent";
import { VOICE } from "./voice";
import type { WhatsAppCall } from "./whatsapp-call";
import { SEND_TOOL, SEND_TOOL_NAME, WHATSAPP_PROMPT, withOffer } from "./whatsapp-tools";
import { GREETING as WHATSAPP_GREETING } from "./whatsapp-call";

/**
 * The Cloudflare side of the Pipecat agent (container/): `PipecatBox` runs one container per call, and `AiProxy` is
 * what that container sees as `http://ai.internal`. The container has no keys and no internet.
 */

const LLM = "@cf/daily-co/phonellm-mini-alpha-2";
const STT = "@cf/deepgram/flux";
const TTS = "@cf/deepgram/aura-2-en";

const PORT = 8080;
const INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000; // more than the longest hold plus call
const READY_MAX_MS = 20_000;
const RECORDING_NOTICE = "This call is being recorded, transcribed and summarised."; // only spoken when the container is recording

// Flux settings Pipecat may put on the URL that we hand on to Workers AI.
const FLUX_PARAMS = ["encoding", "sample_rate", "eot_threshold", "eager_eot_threshold", "eot_timeout_ms"];

export type Channel = "sip" | "whatsapp";

/** One of these per call: it starts the call's container and passes the call's WebSocket to it. */
export class PipecatBox extends DurableObject<Env> {
  #starting: Promise<void> | undefined;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const channel: Channel = url.searchParams.get("channel") === "whatsapp" ? "whatsapp" : "sip";
    try {
      this.#starting ??= this.#start(channel).finally(() => (this.#starting = undefined));
      await this.#starting;
    } catch (error) {
      console.error("pipecat container not ready", String(error));
      await this.ctx.container!.destroy(); // or it would come up later with no caller
      return new Response("container not ready", { status: 503 });
    }
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  async #start(channel: Channel) {
    const t0 = Date.now();
    const container = this.ctx.container!;
    if (!container.running) {
      // The props are how AiProxy knows whose request it is: the container doesn't get to say.
      await container.interceptOutboundHttp("ai.internal", this.ctx.exports.AiProxy({ props: { callId: this.ctx.id.name!, channel } }));
      container.start({ image: container.images.base, instance: "standard-1", enableInternet: false });
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    const port = container.getTcpPort(PORT);
    let lastError: unknown;
    while (Date.now() - t0 < READY_MAX_MS) {
      try {
        const response = await port.fetch("http://container/health", { signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          // The only way to see what the container says about itself: its own logs aren't queryable.
          console.log("pipecat container ready", Date.now() - t0, "ms", await response.text());
          return;
        }
        await response.body?.cancel();
      } catch (error) {
        lastError = error;
      }
      await scheduler.wait(200);
    }
    throw new Error("container did not become ready", { cause: lastError });
  }
}

/** Runs in our Worker, so the container's AI requests use the Workers AI binding and need no keys. */
export class AiProxy extends WorkerEntrypoint<Env, { callId: string; channel: Channel }> {
  #call() {
    const ns = this.ctx.props.channel === "whatsapp" ? this.env.WHATSAPP : this.env.AGENT;
    return ns.get(ns.idFromName(this.ctx.props.callId)) as unknown as DurableObjectStub<AgentCall | WhatsAppCall>;
  }

  /** For the call's record. Never holds up the audio. */
  #note(entry: LogEntry) {
    this.ctx.waitUntil(Promise.resolve(this.#call().note(entry)).catch((error) => console.error("note failed", String(error))));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const ai = this.env.AI as any;
    const upgrade = request.headers.get("Upgrade") === "websocket";
    const whatsapp = this.ctx.props.channel === "whatsapp";

    if (url.pathname === "/session") {
      return Response.json({
        system_prompt: whatsapp ? SYSTEM_PROMPT + WHATSAPP_PROMPT : SYSTEM_PROMPT,
        greeting: whatsapp ? WHATSAPP_GREETING : PHONE_GREETING,
        recording_notice: RECORDING_NOTICE,
        tools: whatsapp ? [...TOOLS, SEND_TOOL] : TOOLS,
        voice: VOICE,
        llm_model: LLM,
        max_call_seconds: 60,
        time_up: TIME_UP,
      });
    }

    if (url.pathname === "/recording" && request.method === "POST") {
      const audio = await request.arrayBuffer();
      await (this.#call() as DurableObjectStub<WhatsAppCall>).recorded(audio); // only WhatsApp calls are recorded
      console.log("recording received", this.ctx.props.callId, audio.byteLength);
      return new Response("ok");
    }

    if (url.pathname === "/log" && request.method === "POST") {
      console.log("container", this.ctx.props.callId, await request.text());
      return new Response("ok");
    }

    if (url.pathname.startsWith("/tool/") && request.method === "POST") {
      const name = url.pathname.slice("/tool/".length);
      const args = await request.text();
      let result: unknown;
      if (name === END_TOOL_NAME) {
        const ns = whatsapp ? this.env.WHATSAPP : this.env.AGENT;
        const call = ns.get(ns.idFromName(this.ctx.props.callId)) as unknown as DurableObjectStub<AgentCall | WhatsAppCall>;
        await call.endAfterGoodbye();
        result = END_RESULT;
      } else if (whatsapp && name === SEND_TOOL_NAME) {
        // The call's own object holds the caller's number; the container never sees it.
        const call = this.env.WHATSAPP.get(this.env.WHATSAPP.idFromName(this.ctx.props.callId)) as unknown as DurableObjectStub<WhatsAppCall>;
        result = await call.sendToCaller(args);
      } else {
        result = await runTool(name, args);
        if (whatsapp) {
          const call = this.env.WHATSAPP.get(this.env.WHATSAPP.idFromName(this.ctx.props.callId)) as unknown as DurableObjectStub<WhatsAppCall>;
          await call.remember(name, args, result);
          result = withOffer(name, result);
        }
      }
      console.log("tool", name, args, JSON.stringify(result));
      if (name !== END_TOOL_NAME) this.#note(toolEntry(name, args, result));
      return Response.json(result);
    }

    if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
      const body = (await request.json()) as { messages: unknown[]; tools?: unknown[]; max_tokens?: number };
      const stream = (await ai.run(LLM, {
        messages: body.messages,
        ...(body.tools?.length ? { tools: body.tools } : {}),
        max_tokens: body.max_tokens ?? 200,
        stream: true,
      })) as ReadableStream<Uint8Array>;
      return new Response(stream.pipeThrough(openAiChunks()), { headers: { "content-type": "text/event-stream" } });
    }

    if (url.pathname === "/v1/speak" && request.method === "POST") {
      const { text } = (await request.json()) as { text: string };
      // Deepgram names voices "aura-2-<voice>-en"; Workers AI takes just the voice.
      const speaker = url.searchParams.get("model")?.match(/^aura-2-(\w+)-en$/)?.[1] ?? VOICE;
      console.log("agent:", text);
      this.#note({ at: Date.now(), kind: "butler", text });
      const res = (await ai.run(
        TTS,
        { text, speaker, encoding: "linear16", container: "none", sample_rate: Number(url.searchParams.get("sample_rate") ?? 48000) },
        { returnRawResponse: true },
      )) as Response;
      return new Response(res.body, { status: res.status, headers: { "content-type": "audio/pcm" } });
    }

    if (url.pathname === "/flux" && upgrade) {
      const options: Record<string, string> = { encoding: "linear16", sample_rate: "16000" };
      for (const key of FLUX_PARAMS) {
        const value = url.searchParams.get(key);
        if (value) options[key] = value;
      }
      return relay((await ai.run(STT, options, { websocket: true })) as { webSocket?: WebSocket }, (text, startedAgo) => this.#note({ at: Date.now() - startedAgo, kind: "caller", text }));
    }

    return new Response("not found", { status: 404 });
  }
}

/** Joins the container's WebSocket to the Flux one. */
function relay(resp: { webSocket?: WebSocket }, heard: (text: string, startedAgoMs: number) => void): Response {
  const upstream = resp.webSocket;
  if (!upstream) return new Response("the model did not return a websocket", { status: 502 });
  upstream.accept();
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (e) => upstream.send(e.data));
  upstream.addEventListener("message", (e) => {
    if (typeof e.data === "string" && e.data.includes("EndOfTurn")) {
      console.log("stt", e.data.slice(0, 300));
      try {
        const turn = JSON.parse(e.data) as { event?: string; transcript?: string; audio_window_end?: number; words?: { start?: number }[] };
        // Flux's word times say how long before now the caller started, which the record needs to follow the audio.
        const ago = ((turn.audio_window_end ?? 0) - (turn.words?.[0]?.start ?? turn.audio_window_end ?? 0)) * 1000;
        if (turn.event === "EndOfTurn" && turn.transcript?.trim()) heard(turn.transcript.trim(), Math.max(0, ago));
      } catch {}
    }
    server.send(e.data);
  });
  server.addEventListener("close", () => upstream.close());
  upstream.addEventListener("close", () => server.close());
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Workers AI streams SSE in either its own shape (`{response}`) or a partial OpenAI one. The OpenAI SDK inside Pipecat
 * wants complete `chat.completion.chunk` objects, so rebuild every chunk.
 */
function openAiChunks(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const base = { id: `chatcmpl-${crypto.randomUUID()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: LLM };
  let buffer = "";
  let calledTools = false;

  const emit = (out: TransformStreamDefaultController<Uint8Array>, delta: unknown, finish: string | null) =>
    out.enqueue(encoder.encode(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`));

  const line = (text: string, out: TransformStreamDefaultController<Uint8Array>) => {
    if (!text.startsWith("data:")) return;
    const payload = text.slice(5).trim();
    if (payload === "[DONE]") return;
    let chunk: any;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    const delta = chunk.choices?.[0]?.delta;
    const content: string = chunk.response ?? delta?.content ?? "";
    const toolCalls = delta?.tool_calls ?? [];
    if (toolCalls.length) calledTools = true;
    // Pipecat reads only the first tool call of a chunk, and drops content that shares a chunk with one.
    if (content) emit(out, { content }, null);
    for (const call of toolCalls) emit(out, { tool_calls: [{ ...call, index: call.index ?? 0 }] }, null);
  };

  return new TransformStream({
    transform(bytes, out) {
      buffer += decoder.decode(bytes, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        line(buffer.slice(0, nl).trim(), out);
        buffer = buffer.slice(nl + 1);
      }
    },
    flush(out) {
      line(buffer.trim(), out);
      emit(out, {}, calledTools ? "tool_calls" : "stop");
      out.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });
}
