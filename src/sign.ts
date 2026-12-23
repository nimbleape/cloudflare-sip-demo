/**
 * Signed vCons (draft section 6.2): General JWS JSON, RS256, with the certificate in `x5c`. The key is made by the demo
 * on first use and the certificate is self-signed, so a signature shows a record is unchanged since this demo signed
 * it. It does not vouch for who runs the demo.
 */

export type SigningKey = { privateJwk: JsonWebKey; publicJwk: JsonWebKey; cert: string };
export type Jws = { payload: string; signatures: { protected: string; header: { x5c: string[]; uuid: string }; signature: string }[] };

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

export const base64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
export const base64url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const text = (s: string) => new TextEncoder().encode(s);

// ---- just enough DER to write a certificate ----

function der(tag: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const length = parts.reduce((n, p) => n + p.length, 0);
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  const out = new Uint8Array(1 + size.length + length);
  out.set([tag, ...size]);
  let at = 1 + size.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const SEQUENCE = 0x30;
const bytes = (...b: number[]) => new Uint8Array(b);
const SHA256_RSA = der(SEQUENCE, bytes(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b), bytes(0x05, 0x00));
const commonName = (cn: string) => der(SEQUENCE, der(0x31, der(SEQUENCE, bytes(0x06, 0x03, 0x55, 0x04, 0x03), der(0x0c, text(cn)))));
const utcTime = (d: Date) => der(0x17, text(`${d.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));

export async function createSigningKey(name: string, now = new Date()): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: bytes(1, 0, 1) }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  const serial = crypto.getRandomValues(new Uint8Array(8));
  serial[0] = (serial[0] & 0x7f) | 0x01; // a positive integer with no leading zero
  const until = new Date(now);
  until.setUTCFullYear(until.getUTCFullYear() + 2);
  const tbs = der(
    SEQUENCE,
    der(0xa0, bytes(0x02, 0x01, 0x02)), // v3
    der(0x02, serial),
    SHA256_RSA,
    commonName(name),
    der(SEQUENCE, utcTime(now), utcTime(until)),
    commonName(name),
    spki,
  );
  const signature = new Uint8Array(await crypto.subtle.sign(RSA.name, pair.privateKey, tbs));
  const cert = der(SEQUENCE, tbs, SHA256_RSA, der(0x03, bytes(0), signature));
  return {
    privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey,
    publicJwk: (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey,
    cert: base64(cert),
  };
}

export async function sign(vcon: { uuid: string }, key: SigningKey): Promise<Jws> {
  const privateKey = await crypto.subtle.importKey("jwk", key.privateJwk, RSA, false, ["sign"]);
  const payload = base64url(text(JSON.stringify(vcon)));
  const header = base64url(text(JSON.stringify({ alg: "RS256" })));
  const signature = new Uint8Array(await crypto.subtle.sign(RSA.name, privateKey, text(`${header}.${payload}`)));
  return { payload, signatures: [{ protected: header, header: { x5c: [key.cert], uuid: vcon.uuid }, signature: base64url(signature) }] };
}
