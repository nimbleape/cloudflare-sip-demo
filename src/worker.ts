import { AgentCall, adapterToken } from "./agent";
import { Announcer } from "./announcer";
import { CallLimiter } from "./limiter";
import { getOrder } from "./orders";
import { Room } from "./room";
import { Sfu, SfuError } from "./sfu";
import { verifySipEvent } from "./verify";

export { AgentCall, Announcer, CallLimiter, Room };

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

    // The same data the agent's tools read, so the "back end" is visible in a browser.
    const order = url.pathname.match(/^\/api\/orders\/(\d+)$/);
    if (order && request.method === "GET") {
      const found = getOrder(Number(order[1]));
      return found ? json(found) : json({ error: "no such order" }, 404);
    }

    if (url.pathname === "/ws") {
      if (!allowed(request, env)) return new Response("passcode required", { status: 401 });
      return room.fetch(request);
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
