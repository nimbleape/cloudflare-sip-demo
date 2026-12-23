/** The demo's web pages: a front page, and one call's record. Everything from a call is escaped: it is untrusted. */

import { records, signingKey, type View } from "./call-record";
import { REDACTED, turnsOf, type Vcon } from "./vcon";

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" };

/** The page's only script: follow the audio, and check the signature. It reads nothing but this record and our key. */
const SCRIPT = `
const audio = document.querySelector("audio");
if (audio) {
  const lines = [...document.querySelectorAll("[data-t]")];
  audio.addEventListener("timeupdate", () => {
    let now = null;
    for (const line of lines) if (Number(line.dataset.t) <= audio.currentTime - 0.8) now = line; // the words reach the recording about a second after they are noted
    for (const line of lines) line.classList.toggle("now", line === now && !audio.paused);
  });
  for (const line of lines) line.querySelector("b").addEventListener("click", () => { audio.currentTime = Math.max(0, Number(line.dataset.t)); audio.play(); });
}
const check = document.getElementById("check");
if (check) check.addEventListener("click", async () => {
  const out = document.getElementById("checked");
  out.textContent = "Checking...";
  try {
    const jws = await (await fetch(check.dataset.jws)).json();
    const jwk = await (await fetch("/signing-key.jwk")).json();
    const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, rsa, false, ["verify"]);
    const decode = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const encode = (b) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join("")).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
    const sig = jws.signatures[0];
    if (JSON.parse(new TextDecoder().decode(decode(sig.protected))).alg !== "RS256") throw new Error("unexpected algorithm");
    const good = (payload) => crypto.subtle.verify(rsa, key, decode(sig.signature), new TextEncoder().encode(sig.protected + "." + payload));
    const vcon = JSON.parse(new TextDecoder().decode(decode(jws.payload)));
    const real = await good(jws.payload);
    const forged = structuredClone(vcon);
    forged.subject = forged.subject + "!";
    const fake = await good(encode(new TextEncoder().encode(JSON.stringify(forged))));
    out.textContent = (real ? "\\u2705 Your record: the signature matches." : "\\u274c Your record: the signature does NOT match.") +
      "\\n" + (fake ? "\\u2705 A copy with one character added: matches (that should not happen)." : "\\u2705 A copy with one character added to the subject: rejected, as it should be.");
  } catch (error) {
    out.textContent = "Could not check: " + error.message;
  }
});
`;

function page(title: string, body: string, status = 200, refresh = false): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${refresh ? '<meta http-equiv="refresh" content="3">' : ""}<title>${esc(title)}</title><style>
body{margin:0;background:#14182b;color:#e8e9f3;font:16px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:1.5rem}h2{font-size:1rem;margin:32px 0 8px;color:#ffd23f}
a{color:#8ec5ff}.muted{color:#a4a8c4;font-size:.875rem}
audio{width:100%;position:sticky;top:8px}
.turn,.msg{margin:8px 0;padding:10px 14px;border-radius:14px;background:#232949;white-space:pre-wrap;overflow-wrap:anywhere;border:2px solid transparent}
.turn b{cursor:pointer}.caller{margin-left:40px;background:#1f5c45}.butler{margin-right:40px}.msg{border-color:#2fb366}
.now{border-color:#ffd23f}.gone{font-style:italic;color:#a4a8c4}
.summary{padding:14px;border-radius:14px;background:#2d2458}.tag{display:inline-block;background:#232949;border-radius:99px;padding:2px 10px;margin:4px 4px 0 0;font-size:.8rem}
pre{background:#0d1020;padding:12px;border-radius:10px;overflow:auto;font-size:.75rem;white-space:pre-wrap;overflow-wrap:anywhere}
button{background:#3a56d4;color:#fff;border:0;border-radius:10px;padding:10px 16px;font:inherit;cursor:pointer}
button.danger{background:#b5302a}button.small{background:none;color:#a4a8c4;padding:0;font-size:.75rem;text-decoration:underline;float:right}
</style></head><body><main>${body}</main><script src="/call.js"></script></body></html>`,
    {
      status,
      headers: {
        ...PRIVATE,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; media-src 'self'; form-action 'self'; base-uri 'none'",
      },
    },
  );
}

const home = () =>
  page(
    "Talk to the butler",
    `<h1>Talk to the butler</h1><p>An AI voice agent on Cloudflare. Calls last a minute.</p>
<p>UK <a href="tel:+441304796732">+44 1304 796732</a><br>US <a href="tel:+19174569642">+1 917 456 9642</a><br>
<a href="https://wa.me/441304796732">WhatsApp</a></p>
<p class="muted">Each call is written up as a signed vCon and kept for 24 hours. WhatsApp calls are also recorded, and the caller is sent a link to listen, redact or delete.</p>
<p><a href="https://nimblea.pe/blog/pipecat-in-a-cloudflare-container">How it works</a> • <a href="https://github.com/nimbleape/cloudflare-sip-demo">Code</a></p>`,
  );

const gone = () => page("Not here", "<h1>Nothing here</h1><p>This call record has expired, been deleted or been replaced.</p>", 404);

const seconds = (vcon: Vcon, at: string) => Math.max(0, (Date.parse(at) - Date.parse(vcon.dialog[0].start)) / 1000);

function call(vcon: Vcon, store: string, ledger: unknown, code: string): string {
  const analysis = (type: string) => vcon.analysis.find((a) => a.type === type)?.body;
  const gone = '<span class="gone">Redacted</span>';
  const words = (s: string) => (REDACTED.test(s) ? gone : esc(s).replace(/\*([^*\n]+)\*/g, "<b>$1</b>"));
  const timeline = [
    ...turnsOf(vcon).map((t, i) => {
      const at = seconds(vcon, t.start);
      const redact = REDACTED.test(t.text)
        ? ""
        : `<form method="post" action="/call/${code}/redact"><input type="hidden" name="turn" value="${i}"><button class="small">redact</button></form>`;
      return {
        at: t.start,
        html: `<div class="turn ${t.party ? "butler" : "caller"}" data-t="${at.toFixed(1)}">${redact}<b>${t.party ? "Butler" : "You"}</b> <span class="muted">${Math.round(at)}s</span><br>${words(t.text)}</div>`,
      };
    }),
    ...vcon.dialog
      .filter((d) => d.type === "text")
      .map((m) => ({ at: m.start as string, html: `<div class="msg"><b>Sent to your WhatsApp</b><br>${words(m.body)}</div>` })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  const summary = analysis("summary") as string | undefined;
  const feel = analysis("sentiment") as { mood: string; topics: string[] } | undefined;
  const tools = ((analysis("report") ?? []) as any[])
    .map((t) => `<details><summary>${esc(t.name)} ${esc(JSON.stringify(t.arguments))}</summary><pre>${esc(JSON.stringify(t.result, null, 2))}</pre></details>`)
    .join("");
  const consent = (vcon.attachments?.find((a) => a.purpose === "lawful_basis") as any)?.body;
  const allowed = (granted: boolean) => consent.purpose_grants.filter((g: any) => g.granted === granted).map((g: any) => g.purpose).join(", ");
  const audio = vcon.dialog[0].url ? new URL(vcon.dialog[0].url).pathname : "";

  return `<h1>Your call, as a vCon</h1>
<p class="muted">${esc(vcon.subject)}<br>${esc(new Date(vcon.sessions[0].start).toUTCString())} • ${esc(vcon.sessions[0].duration)} seconds</p>
${vcon.redacted_from ? `<p class="summary">This is a redacted version of ${esc(vcon.redacted_from.uuid)}, which has been deleted. The audio, lookups and sent messages went with it, as they could repeat what you removed.</p>` : ""}
${summary ? `<div class="summary">${esc(summary)}<br>${[feel?.mood, ...(feel?.topics ?? [])].filter(Boolean).map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
<h2>${audio ? "Listen back" : "Conversation"}</h2>
${audio ? `<audio controls preload="metadata" src="${esc(audio)}"></audio><p class="muted">You are on the left channel, the butler on the right. Tap a name to jump there.</p>` : ""}
${timeline.map((t) => t.html).join("") || "<p>Nothing was said.</p>"}
<p class="muted">Redacting a line makes a new signed record at a new link, without the audio. This link then stops working.</p>
${tools ? `<h2>What the butler looked up</h2>${tools}` : ""}
${consent ? `<h2>What it may be used for</h2><p>Allowed: ${esc(allowed(true))}.<br>Not allowed: ${esc(allowed(false))}.</p><p class="muted">Recorded in the vCon as consent: you were told and carried on. Until ${esc(new Date(consent.expiration).toUTCString())}.</p>` : ""}
<h2>Has anyone changed it?</h2>
<p class="muted">This demo signed your record with its own certificate. That shows it is unchanged since, not who runs the demo.</p>
<p><button id="check" data-jws="/call/${code}.signed.vcon">Check the signature</button></p><pre id="checked">Not checked yet.</pre>
<h2>Take it with you</h2>
<p><a href="/call/${code}.vcon">Download the vCon</a><br><a href="/call/${code}.signed.vcon">Download it signed</a><br><a href="/signing-cert.pem">The signing certificate</a></p>
<p class="muted">UUID ${esc(vcon.uuid)}<br>${store === "stored" ? "Stored in vcon.store, which logs it in a SCITT transparency ledger." : "Held by this demo only. It is not in vcon.store."}<br>Your number is not in it.</p>
${ledger ? `<details><summary>SCITT ledger</summary><pre>${esc(JSON.stringify(ledger, null, 2))}</pre></details>` : ""}
<details><summary>Raw vCon (draft-ietf-vcon-vcon-core-05)</summary><pre>${esc(JSON.stringify(vcon, null, 2))}</pre></details>
<h2>Delete it</h2><p class="muted">It goes by itself after 24 hours.</p>
<form method="post" action="/call/${code}/delete"><button class="danger">Delete my call</button></form>`;
}

/** The recording, with byte ranges, which some players insist on. */
async function audio(request: Request, env: Env, audioCode: string): Promise<Response> {
  const data = await records(env, `audio:${audioCode}`).getAudio();
  if (!data) return new Response("not found", { status: 404 });
  const headers = { ...PRIVATE, "content-type": "audio/ogg", "accept-ranges": "bytes" };
  const range = request.headers.get("Range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (!range || (!range[1] && !range[2])) return new Response(data, { headers });
  const last = data.byteLength - 1;
  const from = range[1] ? Number(range[1]) : Math.max(0, data.byteLength - Number(range[2]));
  const to = range[1] && range[2] ? Math.min(Number(range[2]), last) : last;
  if (from > to) return new Response(null, { status: 416, headers: { "content-range": `bytes */${data.byteLength}` } });
  return new Response(data.slice(from, to + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to}/${data.byteLength}` } });
}

const attachment = (name: string) => ({ ...PRIVATE, "content-type": "application/vcon", "content-disposition": `attachment; filename="${name}.vcon"` });

/** The front page, call pages and what they load, or null if the request is for none of them. */
export async function pages(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const get = request.method === "GET" || request.method === "HEAD";

  if (get && pathname === "/") return home();
  if (get && pathname === "/call.js") return new Response(SCRIPT, { headers: { "content-type": "text/javascript; charset=utf-8" } });
  if (get && pathname === "/signing-key.jwk") return Response.json((await signingKey(env)).publicJwk);
  if (get && pathname === "/signing-cert.pem") {
    const { cert } = await signingKey(env);
    return new Response(`-----BEGIN CERTIFICATE-----\n${cert.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`, {
      headers: { "content-type": "application/x-pem-file" },
    });
  }
  const sound = pathname.match(/^\/audio\/([0-9a-f]{32})\.ogg$/);
  if (get && sound) return audio(request, env, sound[1]);

  const match = pathname.match(/^\/call\/([0-9a-f]{32})(\.vcon|\.signed\.vcon|\/delete|\/redact)?$/);
  if (!match) return null;
  const [, code, action] = match;

  // Changing anything is a POST only: link previewers fetch URLs, and must not be able to delete anything.
  if (action === "/delete" || action === "/redact") {
    if (request.method !== "POST") return page("Not allowed", "<h1>Not allowed</h1>", 405);
    if (action === "/delete") {
      return (await records(env, code).remove())
        ? page("Deleted", "<h1>Deleted</h1><p>Your call record and its audio have gone.</p>")
        : page("Not deleted", "<h1>Not deleted</h1><p>vcon.store did not answer. Please try again.</p>", 502);
    }
    const turn = Number((await request.formData()).get("turn") ?? -1);
    const next = await records(env, code).redact(turn);
    return next
      ? new Response(null, { status: 303, headers: { ...PRIVATE, location: `/call/${next}` } })
      : page("Not redacted", "<h1>Not redacted</h1><p>That line could not be removed. Please go back and try again.</p>", 409);
  }

  if (!get) return null;
  // The RPC types give up on `unknown` inside the record, so say what comes back.
  const found = (await records(env, code).read()) as View | null;
  if (!found) return gone();
  if (!found.ready) {
    return action ? new Response("not ready", { status: 425 }) : page("Writing up your call", "<h1>Writing up your call…</h1><p>This takes a few seconds.</p>", 200, true);
  }
  if (action === ".vcon") return new Response(JSON.stringify(found.vcon), { headers: attachment(found.vcon.uuid) });
  if (action === ".signed.vcon") return new Response(JSON.stringify(found.jws), { headers: attachment(`${found.vcon.uuid}.signed`) });
  return page("Your call, as a vCon", call(found.vcon, found.store, found.ledger, code));
}
