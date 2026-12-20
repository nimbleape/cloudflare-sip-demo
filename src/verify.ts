/**
 * Verify a Realtime SFU SIP webhook (Cloudflare's published scheme):
 * HMAC-SHA256 over `<Webhook-Id>.<Webhook-Timestamp>.<raw body>`, keyed with the
 * UTF-8 text of the 64-char hex signing secret (the key is NOT hex-decoded).
 */
export async function verifySipEvent(
  headers: Headers,
  rawBody: Uint8Array,
  signingSecret: string,
): Promise<boolean> {
  const id = headers.get("Webhook-Id");
  const timestamp = headers.get("Webhook-Timestamp") ?? "";
  const signature = headers.get("Webhook-Signature") ?? "";
  const seconds = Number(timestamp);
  if (
    !id ||
    !/^\d+$/.test(timestamp) ||
    !Number.isSafeInteger(seconds) ||
    Math.abs(Math.floor(Date.now() / 1000) - seconds) > 300 ||
    !/^v1=[0-9a-f]{64}$/.test(signature) ||
    !/^[0-9a-f]{64}$/.test(signingSecret)
  ) {
    return false;
  }

  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const payload = new Uint8Array(prefix.length + rawBody.length);
  payload.set(prefix);
  payload.set(rawBody, prefix.length);

  const hex = signature.slice(3);
  const digest = new Uint8Array(32);
  for (let i = 0; i < 32; i++) digest[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, digest, payload);
}
