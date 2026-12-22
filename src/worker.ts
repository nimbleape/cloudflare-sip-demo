import { AgentCall, adapterToken } from "./agent";
import { Announcer } from "./announcer";
import { CallLimiter } from "./limiter";
import { getOrder } from "./orders";
import { AiProxy, PipecatBox } from "./pipecat";
import { Room } from "./room";
import { Sfu, SfuError } from "./sfu";
import { verifySipEvent } from "./verify";
import { CARD_IMAGES } from "./card-images";
import { WEATHER_IMAGES } from "./weather-images";
import { parseCallEvents, parseInboundMessages, verifyMetaSignature } from "./whatsapp";
import { WhatsAppCall } from "./whatsapp-call";

export { AgentCall, AiProxy, Announcer, CallLimiter, PipecatBox, Room, WhatsAppCall };

const json = (body: unknown, status = 200) => Response.json(body, { status });

function allowed(request: Request, env: Env): boolean {
  const url = new URL(request.url);
  const given = request.headers.get("x-passcode") ?? url.searchParams.get("passcode") ?? "";
  return !!env.ROOM_PASSCODE && given === env.ROOM_PASSCODE;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const room = env.ROOM.get(env.ROOM.idFromName("main"));

    // Cloudflare -> us: signed SIP events. Not behind the passcode.
    if (url.pathname === "/webhooks/sip" && request.method === "POST") {
      const raw = new Uint8Array(await request.arrayBuffer());
      if (!(await verifySipEvent(request.headers, raw, env.SIP_SIGNING_SECRET))) {
        return new Response("bad signature", { status: 401 });
      }
      let event: { id?: string; appId?: string; sipConfigId?: string; callId?: string; destination?: string };
      try {
        event = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return new Response("bad json", { status: 400 });
      }
      if (
        event.id !== request.headers.get("Webhook-Id") ||
        event.appId !== env.REALTIME_SFU_APP_ID ||
        (env.SIP_CONFIG_ID && event.sipConfigId !== env.SIP_CONFIG_ID)
      ) {
        return new Response("unknown app or config", { status: 400 });
      }
      // One SIP address, several demos: `;destination=agent` goes to a per-call AI agent,
      // anything else goes to the conference room (which rejects destinations it doesn't know).
      // The DOs dedupe by event id, ack immediately and do call control in the background.
      if (event.destination === "agent" && event.callId) {
        const agent = env.AGENT.get(env.AGENT.idFromName(event.callId));
        return agent.fetch("https://agent/event", {
          method: "POST",
          body: JSON.stringify({ event, origin: url.origin }),
        });
      }
      return room.fetch("https://room/event", { method: "POST", body: raw, headers: { "x-origin": url.origin } });
    }

    // Meta -> us: WhatsApp calling webhooks. GET is the one-off subscription handshake, POST carries signed call events.
    if (url.pathname === "/webhooks/whatsapp") {
      if (request.method === "GET") {
        const ok = url.searchParams.get("hub.mode") === "subscribe" && !!env.WHATSAPP_VERIFY_TOKEN && url.searchParams.get("hub.verify_token") === env.WHATSAPP_VERIFY_TOKEN;
        return ok ? new Response(url.searchParams.get("hub.challenge") ?? "") : new Response("forbidden", { status: 403 });
      }
      if (request.method === "POST") {
        const raw = new Uint8Array(await request.arrayBuffer());
        if (!(await verifyMetaSignature(raw, request.headers.get("X-Hub-Signature-256"), env.WHATSAPP_APP_SECRET))) {
          return new Response("bad signature", { status: 401 });
        }
        let body: unknown;
        try {
          body = JSON.parse(new TextDecoder().decode(raw));
        } catch {
          return new Response("bad json", { status: 400 });
        }
        // Acknowledge fast; each call's Durable Object dedupes (Meta retries) and does the work in the background.
        await Promise.all(
          parseCallEvents(body).map((event) =>
            env.WHATSAPP.get(env.WHATSAPP.idFromName(event.id)).fetch("https://whatsapp/event", {
              method: "POST",
              body: JSON.stringify({ event, origin: url.origin }),
            }),
          ),
        );
        // Messages from users get one reply with a call button. Each sender has their own Durable Object, for dedupe and rate limiting.
        await Promise.all(
          parseInboundMessages(body, env.WHATSAPP_PHONE_NUMBER_ID)
            .filter((m) => m.type !== "reaction")
            .map((m) =>
              env.WHATSAPP.get(env.WHATSAPP.idFromName(`msg:${m.from}`)).fetch("https://whatsapp/message", {
                method: "POST",
                body: JSON.stringify({ id: m.id, from: m.from }),
              }),
            ),
        );
        return new Response(null, { status: 200 });
      }
    }

    // Cloudflare's media adapters connect OUT to these wss endpoints. They can't present our
    // passcode, so each URL carries an HMAC of the call id instead.
    const adapter = url.pathname.match(/^\/adapter\/(ingest|egress|announce)\/([^/]+)$/);
    if (adapter && request.headers.get("Upgrade") === "websocket") {
      const [, kind, id] = adapter;
      const expected = await adapterToken(env.SIP_SIGNING_SECRET, id);
      if (url.searchParams.get("token") !== expected) return new Response("forbidden", { status: 403 });
      const ns = kind === "announce" ? env.ANNOUNCER : env.AGENT;
      return ns.get(ns.idFromName(id)).fetch(request);
    }

    const waAdapter = url.pathname.match(/^\/adapter\/wa\/(ingest|egress)\/([^/]+)$/);
    if (waAdapter && request.headers.get("Upgrade") === "websocket") {
      const id = decodeURIComponent(waAdapter[2]);
      if (url.searchParams.get("token") !== (await adapterToken(env.SIP_SIGNING_SECRET, id))) return new Response("forbidden", { status: 403 });
      return env.WHATSAPP.get(env.WHATSAPP.idFromName(id)).fetch(request);
    }

    const picture = url.pathname.match(/^\/img\/(weather|card)\/([a-z-]+)\.jpg$/);
    const pictures = picture?.[1] === "card" ? CARD_IMAGES : WEATHER_IMAGES;
    if (picture && request.method === "GET" && Object.hasOwn(pictures, picture[2])) {
      return new Response(pictures[picture[2]], { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" } });
    }

    // The same data the agent's tools read, so the "back end" is visible in a browser.
    const order = url.pathname.match(/^\/api\/orders\/(\d+)$/);
    if (order && request.method === "GET") {
      const found = getOrder(Number(order[1]));
      return found ? json(found) : json({ error: "no such order" }, 404);
    }

    // A Pipecat call's recording, if recording is switched on. Kept for a day.
    const recording = url.pathname.match(/^\/api\/recording\/([^/]+)$/);
    if (recording && request.method === "GET") {
      if (!allowed(request, env)) return json({ error: "passcode required" }, 401);
      return env.PIPECAT.get(env.PIPECAT.idFromName(decodeURIComponent(recording[1]))).fetch("https://box/recording");
    }

    if (url.pathname === "/ws") {
      if (!allowed(request, env)) return new Response("passcode required", { status: 401 });
      return room.fetch(request);
    }

    // Test the WhatsApp media path without WhatsApp: post an SDP offer, get the SFU's answer, and the agent talks to that peer.
    if (url.pathname === "/api/whatsapp/simulate" && request.method === "POST") {
      if (!allowed(request, env)) return json({ error: "passcode required" }, 401);
      const { sdp, pipecat } = (await request.json().catch(() => ({}))) as { sdp?: string; pipecat?: boolean };
      if (!sdp) return json({ error: "sdp required" }, 400);
      const callId = `sim-${crypto.randomUUID()}`;
      return env.WHATSAPP.get(env.WHATSAPP.idFromName(callId)).fetch("https://whatsapp/simulate", {
        method: "POST",
        body: JSON.stringify({ sdp, callId, pipecat, origin: url.origin }),
      });
    }

    if (url.pathname.startsWith("/api/") && request.method === "POST") {
      if (!allowed(request, env)) return json({ error: "passcode required" }, 401);
      const sfu = new Sfu(env.REALTIME_SFU_APP_ID, env.REALTIME_SFU_BEARER_TOKEN);
      try {
        const body = (await request.json()) as Record<string, string>;
        switch (url.pathname) {
          case "/api/publish": {
            const sessionId = await sfu.newSession();
            const sdp = await sfu.publish(sessionId, body.sdp, body.mid, "mic");
            return json({ sessionId, trackName: "mic", sdp });
          }
          case "/api/subscribe":
            return json(await sfu.subscribe({ sessionId: body.sessionId, trackName: body.trackName }));
          case "/api/answer":
            await sfu.answer(body.sessionId, body.sdp);
            return json({ ok: true });
          case "/api/close":
            await sfu.closeTrack(body.sessionId, body.mid);
            return json({ ok: true });
        }
      } catch (error) {
        if (error instanceof SfuError) return json({ error: error.code }, 502);
        return json({ error: "bad request" }, 400);
      }
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
