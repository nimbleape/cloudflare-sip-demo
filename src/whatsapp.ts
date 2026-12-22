/** WhatsApp Business Calling (Cloud API): webhook verification, payload parsing and the Graph API call actions. */

// Graph versions are retired after a couple of years; bump this when Meta announces it.
const GRAPH_VERSION = "v23.0";

export type WhatsAppCallEvent = {
  id: string;
  event: "connect" | "terminate" | string;
  direction?: string;
  from?: string;
  status?: string;
  duration?: number;
  sdp?: string;
  sdpType?: string;
};

/** Meta signs the raw POST body: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 keyed with the app secret>`. */
export async function verifyMetaSignature(rawBody: Uint8Array, header: string | null, appSecret: string): Promise<boolean> {
  const match = header?.match(/^sha256=([0-9a-f]{64})$/i);
  if (!match || !appSecret) return false;
  const hex = match[1];
  const digest = new Uint8Array(32);
  for (let i = 0; i < 32; i++) digest[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, digest, new Uint8Array(rawBody));
}

/** Pull the call events out of a `calls` webhook. Anything else (messages, statuses) is ignored. */
export function parseCallEvents(body: unknown): WhatsAppCallEvent[] {
  const out: WhatsAppCallEvent[] = [];
  const entries = (body as { entry?: any[] })?.entry;
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "calls") continue;
      for (const call of change?.value?.calls ?? []) {
        if (typeof call?.id !== "string" || typeof call?.event !== "string") continue;
        out.push({
          id: call.id,
          event: call.event,
          direction: call.direction,
          from: call.from,
          status: call.status,
          duration: typeof call.duration === "number" ? call.duration : undefined,
          sdp: call.session?.sdp,
          sdpType: call.session?.sdp_type,
        });
      }
    }
  }
  return out;
}

/** The audio m-line's mid in an SDP. WhatsApp offers exactly one audio line. */
export function audioMid(sdp: string): string | null {
  let inAudio = false;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) inAudio = line.startsWith("m=audio");
    else if (inAudio && line.startsWith("a=mid:")) return line.slice(6).trim();
  }
  return null;
}

/** Meta rejects anything but SHA-256 fingerprints (the SFU may advertise several). */
export function keepSha256Fingerprints(sdp: string): string {
  return sdp
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("a=fingerprint:") || line.startsWith("a=fingerprint:sha-256"))
    .join("\r\n");
}

export type InboundMessage = { id: string; from: string; type: string };

/** The messages a user sent to our number. Delivery receipts and messages for other numbers on the same app are ignored. */
export function parseInboundMessages(body: unknown, phoneNumberId: string): InboundMessage[] {
  const out: InboundMessage[] = [];
  const entries = (body as { entry?: any[] })?.entry;
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "messages" || change?.value?.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const message of change?.value?.messages ?? []) {
        if (typeof message?.id !== "string" || typeof message?.from !== "string") continue;
        out.push({ id: message.id, from: message.from, type: String(message.type ?? "") });
      }
    }
  }
  return out;
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`graph ${status} ${detail}`);
  }
}

/** The call actions on `POST /{phone-number-id}/calls`. */
export class WhatsAppCalls {
  constructor(
    private token: string,
    private phoneNumberId: string,
  ) {}

  async #action(body: Record<string, unknown>, path = "calls") {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(this.phoneNumberId)}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let data: { success?: boolean; error?: { code?: number; message?: string } } = {};
    try {
      data = JSON.parse(text);
    } catch {}
    if (!res.ok || data.success === false) {
      console.error("graph error", body.action, res.status, text.slice(0, 300));
      throw new GraphError(res.status, `${data.error?.code ?? ""} ${data.error?.message ?? ""}`.trim());
    }
  }

  /** Optional but recommended: lets media connect before the call is answered, so the first words are not clipped. */
  preAccept(callId: string, sdpAnswer: string) {
    return this.#action({ call_id: callId, action: "pre_accept", session: { sdp_type: "answer", sdp: sdpAnswer } });
  }

  /** The SDP must be identical to the one given to `pre_accept`. */
  accept(callId: string, sdpAnswer: string) {
    return this.#action({ call_id: callId, action: "accept", session: { sdp_type: "answer", sdp: sdpAnswer } });
  }

  reject(callId: string) {
    return this.#action({ call_id: callId, action: "reject" });
  }

  terminate(callId: string) {
    return this.#action({ call_id: callId, action: "terminate" });
  }

  /** Mark the user's message as read and show "typing..." until we reply (or about 25 seconds pass). */
  markReadAndType(messageId: string) {
    return this.#action({ status: "read", message_id: messageId, typing_indicator: { type: "text" } }, "messages");
  }

  /** Reply to a user's message with a "Call on WhatsApp" button. Works inside the 24 hour window their message opened. */
  sendCallButton(to: string, text: string, label: string) {
    return this.#action(
      {
        recipient_type: "individual",
        to,
        type: "interactive",
        interactive: { type: "voice_call", body: { text }, action: { name: "voice_call", parameters: { display_text: label, ttl_minutes: 60 } } },
      },
      "messages",
    );
  }

  /** A message with an optional picture, a footer and a link button. Inside the 24 hour window only. */
  sendCard(to: string, card: { image?: string; body: string; footer: string; button: { label: string; url: string } }) {
    return this.#action(
      {
        recipient_type: "individual",
        to,
        type: "interactive",
        interactive: {
          type: "cta_url",
          ...(card.image ? { header: { type: "image", image: { link: card.image } } } : {}),
          body: { text: card.body },
          footer: { text: card.footer },
          action: { name: "cta_url", parameters: { display_text: card.button.label, url: card.button.url } },
        },
      },
      "messages",
    );
  }

  /** Fallback for WhatsApp versions that can't show the call button. */
  sendText(to: string, text: string) {
    return this.#action({ recipient_type: "individual", to, type: "text", text: { body: text } }, "messages");
  }
}
