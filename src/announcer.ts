import { DurableObject } from "cloudflare:workers";
import { adapterToken } from "./agent";
import { encodePacket, monoToStereo } from "./packet";
import { Sfu, type Track } from "./sfu";
import { FRAME_MONO_BYTES, FRAME_MS, FRAME_SAMPLES, RATE, TTS, VOICE } from "./voice";

/**
 * Plays one spoken message into a call's mix: text -> Aura 2 -> ingest WS adapter -> SFU track.
 * One instance per announcement. The caller of this object (the Room) owns the mix:
 *   /prepare  create the ingest adapter, wait for its socket, return the track to put in the mix
 *   /play     speak the text, return when the audio has been sent
 *   /stop     tear everything down
 */
export class Announcer extends DurableObject<Env> {
  #sfu = new Sfu(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_BEARER_TOKEN);
  #markConnected!: () => void;
  #connected = new Promise<void>((resolve) => (this.#markConnected = resolve));
  #ws: WebSocket | null = null;
  #adapterId: string | undefined;
  #pacer: ReturnType<typeof setInterval> | null = null;
  #pcm = new Uint8Array(0);
  #seq = 0;
  #ts = 0;
  #start = 0;
  #sent = 0;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      pair[1].accept();
      this.#ws = pair[1];
      this.#start = Date.now();
      // Keep the track alive with silence between words: the SFU drops a track with no packets for 30 s.
      this.#pacer = setInterval(() => this.#pace(pair[1]), FRAME_MS / 2);
      pair[1].addEventListener("close", () => this.#stop());
      this.#markConnected();
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === "/prepare") {
      const { id, origin } = (await request.json()) as { id: string; origin: string };
      const token = await adapterToken(this.env.SIP_SIGNING_SECRET, id);
      const endpoint = `${origin.replace(/^http/, "ws")}/adapter/announce/${id}?token=${token}`;
      const adapter = await this.#sfu.createIngestAdapter(endpoint, "announce");
      this.#adapterId = adapter.raw.tracks?.[0]?.adapterId;
      await Promise.race([this.#connected, new Promise((_, reject) => setTimeout(() => reject(new Error("ingest socket never connected")), 8000))]);
      return Response.json({ sessionId: adapter.sessionId, trackName: "announce" } satisfies Track);
    }

    if (url.pathname === "/play") {
      const { text } = (await request.json()) as { text: string };
      await this.#speak(text);
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/stop") {
      await this.#stop();
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  async #speak(text: string) {
    console.log("announce:", text);
    const res = (await (this.env.AI as any).run(
      TTS,
      { text, speaker: VOICE, encoding: "linear16", container: "none", sample_rate: RATE },
      { returnRawResponse: true },
    )) as Response;
    if (!res.ok || !res.body) throw new Error(`tts ${res.status}`);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const joined = new Uint8Array(this.#pcm.length + value.length);
      joined.set(this.#pcm);
      joined.set(value, this.#pcm.length);
      this.#pcm = joined;
    }
    // Wait for the pacer to play it all out (bounded), then leave a short tail so the last word isn't clipped.
    for (let waited = 0; this.#pcm.length > 0 && waited < 30_000; waited += 40) await new Promise((r) => setTimeout(r, 40));
    await new Promise((r) => setTimeout(r, 300));
  }

  #pace(ws: WebSocket) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const due = Math.floor((Date.now() - this.#start) / FRAME_MS) - this.#sent;
    for (let i = 0; i < Math.min(due, 5); i++) {
      const mono = new Uint8Array(FRAME_MONO_BYTES); // silence unless there is speech queued
      const take = Math.min(this.#pcm.length, FRAME_MONO_BYTES);
      mono.set(this.#pcm.subarray(0, take));
      this.#pcm = this.#pcm.subarray(take);
      ws.send(encodePacket(this.#seq++, this.#ts, monoToStereo(mono)));
      this.#ts += FRAME_SAMPLES;
      this.#sent++;
    }
  }

  async #stop() {
    if (this.#pacer) clearInterval(this.#pacer);
    this.#pacer = null;
    try {
      this.#ws?.close(1000, "done");
    } catch {}
    this.#ws = null;
    if (this.#adapterId) {
      const id = this.#adapterId;
      this.#adapterId = undefined;
      await this.#sfu.closeAdapter(id).catch(() => {});
    }
  }
}
