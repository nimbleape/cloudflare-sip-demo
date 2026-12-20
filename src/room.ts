import { DurableObject } from "cloudflare:workers";
import { Sfu, SfuError, type Track } from "./sfu";

type SipEvent = {
  id: string;
  type: "sip.incoming_call" | "sip.call_connected" | "sip.call_ended";
  callId: string;
  destination?: string;
  reason?: string;
};

type Phone = {
  callId: string;
  label: string;
  track: Track;
  installed: string;
  /** How many other participants this caller could hear last time we looked. Undefined until the first mix. */
  others?: number;
  /** A spoken message is being played to this caller right now. */
  announcing?: boolean;
  /** The announcer's track, mixed into this caller's audio only while it speaks. */
  announce?: Track;
};
type Attachment = { id: string; name?: string; track?: Track };


/**
 * One conference. Browsers publish a mic track to the SFU; each phone caller is
 * also an SFU track (`callsIngress`). Every phone hears every browser mic plus
 * every *other* phone, via POST /sip/calls/{id}/mix. Browsers subscribe to all
 * the other tracks themselves.
 */
export class Room extends DurableObject<Env> {
  #queue: Promise<void> = Promise.resolve();
  #sfu = new Sfu(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_BEARER_TOKEN);

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ id: crypto.randomUUID() } satisfies Attachment);
      this.#enqueue(() => this.#broadcast());
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === "/event") {
      // Announcements need our public origin to build the ingest adapter's wss URL.
      const origin = request.headers.get("x-origin");
      if (origin) await this.ctx.storage.put("origin", origin);
      const event = (await request.json()) as SipEvent;
      // Webhook deliveries can be duplicated, so dedupe on the event id.
      const seen = `seen:${event.id}`;
      if (await this.ctx.storage.get(seen)) return new Response(null, { status: 204 });
      await this.ctx.storage.put(seen, Date.now());
      // 204 only acknowledges delivery; accepting the call is a separate API call.
      this.#enqueue(() => this.#onEvent(event));
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  // ---- browser sockets ----

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    let msg: { type?: string; name?: string; track?: Track };
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (msg.type === "join" && msg.track?.sessionId && msg.track.trackName) {
      const current = ws.deserializeAttachment() as Attachment;
      ws.serializeAttachment({
        ...current,
        name: String(msg.name ?? "guest").slice(0, 32),
        track: { sessionId: msg.track.sessionId, trackName: msg.track.trackName },
      } satisfies Attachment);
      this.#enqueue(async () => {
        await this.#broadcast();
        await this.#updateMixes();
      });
    }
  }

  async webSocketClose(ws: WebSocket) {
    ws.close();
    this.#enqueue(async () => {
      await this.#broadcast();
      await this.#updateMixes();
    });
  }

  // ---- state ----

  /** Serialise all state changes so call control never interleaves. */
  #enqueue(job: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue.then(job).catch((error) => console.error("job failed", error));
    this.ctx.waitUntil(this.#queue);
    return this.#queue;
  }

  async #phones(): Promise<Map<string, Phone>> {
    return (await this.ctx.storage.get<Map<string, Phone>>("phones")) ?? new Map();
  }

  #browsers(): { id: string; name: string; track: Track }[] {
    const live = this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
    return live
      .map((ws) => ws.deserializeAttachment() as Attachment)
      .filter((a): a is Required<Attachment> => !!a?.track && !!a.name);
  }

  /** What a given phone should hear: all mics, plus every other phone's caller track. */
  #inputsFor(callId: string | null, phones: Map<string, Phone>): Track[] {
    const inputs = this.#browsers().map((b) => b.track);
    for (const [id, phone] of phones) if (id !== callId) inputs.push(phone.track);
    return inputs;
  }

  async #broadcast() {
    const phones = await this.#phones();
    const participants = [
      ...this.#browsers().map((b) => ({ id: b.id, kind: "browser", label: b.name, track: b.track })),
      ...[...phones.values()].map((p) => ({ id: p.callId, kind: "phone", label: p.label, track: p.track })),
    ];
    const message = JSON.stringify({ type: "state", participants });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {}
    }
  }

  async #updateMixes() {
    const phones = await this.#phones();
    for (const phone of phones.values()) {
      const others = this.#inputsFor(phone.callId, phones);
      this.#maybeAnnounce(phone, others.length);
      // The announcer's track is only ever in the mix of the one caller it is speaking to.
      const inputs = phone.announce ? [...others, phone.announce] : others;
      if (JSON.stringify(inputs) === phone.installed) continue;
      for (let attempt = 1; ; attempt++) {
        try {
          await this.#sfu.setMix(phone.callId, crypto.randomUUID(), inputs);
          phone.installed = JSON.stringify(inputs);
          break;
        } catch (error) {
          const code = error instanceof SfuError ? error.code : String(error);
          // invalid_params: a track was not live yet (seen right after an adapter is created), so retry briefly.
          // 409: call changed under us. 422: a track was unavailable; the previous mix keeps playing.
          if (code === "invalid_params" && attempt < 4) {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          console.error("mix failed", phone.callId, code);
          break;
        }
      }
    }
    await this.ctx.storage.put("phones", phones);
  }

  // ---- spoken announcements, to one caller at a time ----

  /** Decide whether this caller should hear something because the number of other participants changed. */
  #maybeAnnounce(phone: Phone, others: number) {
    const before = phone.others;
    phone.others = others;
    let text: string | undefined;
    if (before === undefined) {
      text =
        others === 0
          ? "You've connected. You're the only one here at the moment."
          : `You've connected to the conference. There ${others === 1 ? "is one other person" : `are ${others} other people`} here.`;
    } else if (others > before) text = "Someone just joined.";
    else if (others < before) text = others === 0 ? "Everyone else has left. You're the only one here now." : "Someone just left.";
    // If a message is already playing, skip this one rather than queue it: it would be stale by the time it played.
    if (text && !phone.announcing) {
      phone.announcing = true;
      this.ctx.waitUntil(this.#announce(phone.callId, text));
    }
  }

  async #announce(callId: string, text: string) {
    const origin = await this.ctx.storage.get<string>("origin");
    const id = `${callId}-${crypto.randomUUID().slice(0, 8)}`;
    const announcer = this.env.ANNOUNCER.get(this.env.ANNOUNCER.idFromName(id));
    try {
      if (!origin) throw new Error("no origin known yet");
      const prepared = await announcer.fetch("https://announcer/prepare", { method: "POST", body: JSON.stringify({ id, origin }) });
      if (!prepared.ok) throw new Error(`prepare ${prepared.status}`);
      const track = (await prepared.json()) as Track;
      await this.#enqueue(() => this.#setAnnounce(callId, track)); // puts the track into this caller's mix
      const played = await announcer.fetch("https://announcer/play", { method: "POST", body: JSON.stringify({ text }) });
      if (!played.ok) throw new Error(`play ${played.status}`);
    } catch (error) {
      console.error("announce failed", callId, error);
    } finally {
      await this.#enqueue(() => this.#setAnnounce(callId, undefined)); // take it back out of the mix
      await announcer.fetch("https://announcer/stop", { method: "POST" }).catch(() => {});
    }
  }

  async #setAnnounce(callId: string, track: Track | undefined) {
    const phones = await this.#phones();
    const phone = phones.get(callId);
    if (!phone) return; // call ended while we were speaking
    phone.announce = track;
    if (!track) phone.announcing = false;
    await this.ctx.storage.put("phones", phones);
    await this.#updateMixes();
  }

  // ---- SIP events ----

  async #onEvent(event: SipEvent) {
    const phones = await this.#phones();

    if (event.type === "sip.incoming_call") {
      // One address can serve several demos. `destination` is untrusted input, so allow-list it.
      if (event.destination && event.destination !== "room") {
        await this.#sfu.rejectCall(event.callId, 404, "Not Found").catch(() => {});
        return;
      }
      try {
        const inputs = this.#inputsFor(null, phones);
        const state = await this.#sfu.acceptCall(event.callId, inputs);
        if (!state.callsIngress) throw new SfuError(200, "no_callsIngress");
        // Webhooks omit the caller's number; fetch call state for it and mask it.
        const from = (await this.#sfu.getCall(event.callId).catch(() => null))?.sipFrom ?? "";
        const digits = from.replace(/\D/g, "");
        phones.set(event.callId, {
          callId: event.callId,
          label: digits ? `Phone ···${digits.slice(-4)}` : "Phone",
          track: state.callsIngress,
          installed: JSON.stringify(inputs),
        });
        await this.ctx.storage.put("phones", phones);
      } catch (error) {
        // The first decision wins; if we lost a race the call is already over.
        console.error("accept failed", event.callId, error instanceof SfuError ? error.code : error);
        return;
      }
    } else if (event.type === "sip.call_ended") {
      if (!phones.delete(event.callId)) return;
      await this.ctx.storage.put("phones", phones);
    } else {
      return; // sip.call_connected carries nothing we need: accept already returned callsIngress.
    }

    await this.#broadcast();
    await this.#updateMixes();
  }
}
