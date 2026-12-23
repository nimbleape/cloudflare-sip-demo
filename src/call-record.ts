import { DurableObject } from "cloudflare:workers";
import { createSigningKey, type Jws, sign, type SigningKey, base64url } from "./sign";
import { buildVcon, type Channel, type LogEntry, redact, SITE, summarise, type Vcon } from "./vcon";

/**
 * Each call's vCon. It is noted while the call runs and written up once, when the call has ended and the audio (if any)
 * has arrived: audio and hash, summary, signature, then vcon.store if there is a key for it. The page lives at
 * `SITE/call/<code>` for a day, and the code in that link is the only thing protecting it. The audio is held by a
 * second object under its own code, so a downloaded vCon can point to it without giving away the page.
 */

const KEEP_MS = 24 * 60 * 60 * 1000;
const WAIT_FOR_AUDIO_MS = 25_000;
const CHUNK = 1024 * 1024; // a SQLite-backed value can be at most 2 MB
const VCON_STORE = "https://api.vcon.store/v1/vcons";
const SUMMARY_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type StoreState = "no key" | "stored" | "refused";
export type Record_ = { vcon: Vcon; jws: Jws; store: StoreState };
export type View = { ready: false } | ({ ready: true; ledger: unknown } & Record_);
type Draft = { vcon: Vcon; audioCode: string; expires: number };
type Audio = { hash: string; size: number };

// Optional, so deliberately not declared in cloudflare.config.ts: a declared secret must exist at deploy time.
const apiKey = (env: Env) => (env as unknown as { VCON_API_KEY?: string }).VCON_API_KEY;

export const records = (env: Env, name: string) => env.RECORD.get(env.RECORD.idFromName(name)) as unknown as DurableObjectStub<CallRecord>;
const audioStore = (env: Env, audioCode: string) => records(env, `audio:${audioCode}`);
const newCode = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The demo's signing key, made the first time it is needed and held by one object of its own. */
export const signingKey = (env: Env) => records(env, "signer").signingKey() as unknown as Promise<SigningKey>;

/** This call's link codes. Call from the call's own Durable Object. */
async function codes(storage: DurableObjectStorage): Promise<{ code: string; audioCode: string }> {
  let found = await storage.get<{ code: string; audioCode: string }>("codes");
  if (!found) await storage.put("codes", (found = { code: newCode(), audioCode: newCode() }));
  return found;
}

/** Note something that happened. Call from the call's own Durable Object. */
export async function note(storage: DurableObjectStorage, entry: LogEntry): Promise<void> {
  if (await storage.get("recorded")) return; // too late, and it would never be cleared away
  const n = ((await storage.get<number>("logged")) ?? 0) + 1;
  await storage.put("logged", n);
  await storage.put(`log:${String(n).padStart(5, "0")}`, entry);
}

/** The container's recording of the call, which arrives after hang-up. */
export async function recordAudio(env: Env, storage: DurableObjectStorage, audio: ArrayBuffer): Promise<void> {
  const { code, audioCode } = await codes(storage);
  await records(env, code).addAudio(audioCode, audio);
}

/** Hand the call over to its record, once. Returns its page, or null if there was nothing to record. */
export async function record(env: Env, storage: DurableObjectStorage, channel: Channel): Promise<{ url: string; callerSpoke: boolean } | null> {
  if (await storage.get("recorded")) return null;
  await storage.put("recorded", true);
  const log = [...(await storage.list<LogEntry>({ prefix: "log:" })).values()].sort((a, b) => a.at - b.at);
  if (!log.length) return null;
  const started = (await storage.get<number>("startedAt")) ?? log[0].at;
  const audioAt = await storage.get<number>("audioAt"); // set only when the call is being recorded
  const vcon = await buildVcon(log, channel, started, Date.now(), audioAt);
  const { code, audioCode } = await codes(storage);
  await records(env, code).save(vcon, audioCode, audioAt !== undefined);
  await storage.delete([...(await storage.list({ prefix: "log:" })).keys()]);
  console.log("vcon drafted", vcon.uuid, channel);
  return { url: `${SITE}/call/${code}`, callerSpoke: log.some((e) => e.kind === "caller") };
}

export class CallRecord extends DurableObject<Env> {
  #finalising: Promise<void> | undefined;

  // ---- as the signer ----

  async signingKey(): Promise<SigningKey> {
    return this.ctx.blockConcurrencyWhile(async () => {
      let key = await this.ctx.storage.get<SigningKey>("key");
      if (!key) await this.ctx.storage.put("key", (key = await createSigningKey(new URL(SITE).hostname)));
      return key;
    });
  }

  // ---- as the audio ----

  async putAudio(audio: ArrayBuffer): Promise<void> {
    const chunks = Math.ceil(audio.byteLength / CHUNK);
    for (let i = 0; i < chunks; i++) await this.ctx.storage.put(`audio:${i}`, audio.slice(i * CHUNK, (i + 1) * CHUNK));
    await this.ctx.storage.put("chunks", chunks);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
  }

  async getAudio(): Promise<ArrayBuffer | null> {
    const chunks = await this.ctx.storage.get<number>("chunks");
    if (!chunks) return null;
    const parts: ArrayBuffer[] = [];
    for (let i = 0; i < chunks; i++) parts.push((await this.ctx.storage.get<ArrayBuffer>(`audio:${i}`))!);
    return new Blob(parts).arrayBuffer();
  }

  async wipe(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ---- as the record ----

  /** The call has ended. Write it up now, or wait a little for its audio. */
  async save(vcon: Vcon, audioCode: string, expectAudio: boolean): Promise<void> {
    const expires = Date.now() + KEEP_MS;
    await this.ctx.storage.put<Draft>("draft", { vcon, audioCode, expires });
    const ready = !expectAudio || (await this.ctx.storage.get<Audio>("audio"));
    await this.ctx.storage.setAlarm(ready ? expires : Date.now() + WAIT_FOR_AUDIO_MS);
    if (ready) this.ctx.waitUntil(this.#finalise());
  }

  /** May come before `save` or after it. Too late, once written up, and it is dropped. */
  async addAudio(audioCode: string, audio: ArrayBuffer): Promise<void> {
    if (await this.ctx.storage.get("record")) return;
    await audioStore(this.env, audioCode).putAudio(audio);
    const hash = `sha512-${base64url(new Uint8Array(await crypto.subtle.digest("SHA-512", audio)))}`;
    await this.ctx.storage.put<Audio>("audio", { hash, size: audio.byteLength });
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (!draft) return;
    await this.ctx.storage.setAlarm(draft.expires);
    this.ctx.waitUntil(this.#finalise());
  }

  #finalise(): Promise<void> {
    this.#finalising ??= this.#writeUp()
      .catch((error) => console.error("finalise failed", error))
      .finally(() => (this.#finalising = undefined));
    return this.#finalising;
  }

  async #writeUp(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (!draft || (await this.ctx.storage.get("record"))) return;
    const vcon = draft.vcon;
    const audio = await this.ctx.storage.get<Audio>("audio");
    if (audio) Object.assign(vcon.dialog[0], { mediatype: "audio/ogg", url: `${SITE}/audio/${draft.audioCode}.ogg`, content_hash: audio.hash });
    vcon.analysis.push(...(await summarise(this.env.AI, SUMMARY_MODEL, vcon)));
    await this.#publish(vcon);
  }

  /** Sign it, keep it, and send it to vcon.store. */
  async #publish(vcon: Vcon): Promise<void> {
    const jws = await sign(vcon, await signingKey(this.env));
    if (!(await this.ctx.storage.get("draft"))) return; // deleted while we were working
    await this.ctx.storage.put<Record_>("record", { vcon, jws, store: "no key" });
    const key = apiKey(this.env);
    if (!key) return;
    let store: StoreState = "refused";
    try {
      const res = await fetch(VCON_STORE, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(jws),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) store = "stored";
      else console.error("vcon.store refused", res.status, (await res.text()).slice(0, 300));
    } catch (error) {
      console.error("vcon.store unreachable", String(error));
    }
    if (await this.ctx.storage.get("draft")) await this.ctx.storage.put<Record_>("record", { vcon, jws, store });
  }

  /** What the page shows, or null if there is nothing here. */
  async read(): Promise<View | null> {
    if (!(await this.ctx.storage.get("draft"))) return null;
    const found = await this.ctx.storage.get<Record_>("record");
    if (!found) return { ready: false };
    let ledger: unknown = null;
    const key = apiKey(this.env);
    if (key && found.store === "stored") {
      const res = await fetch(`${VCON_STORE}/${found.vcon.uuid}/scitt`, { headers: { Authorization: `Bearer ${key}` } }).catch(() => null);
      if (res?.ok) ledger = await res.json();
    }
    return { ready: true, ledger, ...found };
  }

  /**
   * Take some words out: a new, signed version at a new link, and the old one deleted. Returns the new code, or null
   * if that line can't be redacted or the old version would not go.
   */
  async redact(turn: number): Promise<string | null> {
    const found = await this.ctx.storage.get<Record_>("record");
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (!found || !draft) return null;
    const vcon = await redact(found.vcon, turn);
    if (!vcon) return null;
    vcon.analysis.push(...(await summarise(this.env.AI, SUMMARY_MODEL, vcon)));
    const code = newCode();
    await records(this.env, code).adopt(vcon, draft.audioCode, draft.expires);
    return (await this.remove()) ? code : null;
  }

  /** A redacted version of another record. It keeps that one's expiry, and has no audio. */
  async adopt(vcon: Vcon, audioCode: string, expires: number): Promise<void> {
    await this.ctx.storage.put<Draft>("draft", { vcon, audioCode, expires });
    await this.ctx.storage.setAlarm(expires);
    await this.#publish(vcon);
  }

  /** Delete it here and at vcon.store. False if vcon.store would not, in which case we keep it so they can retry. */
  async remove(): Promise<boolean> {
    const found = await this.ctx.storage.get<Record_>("record");
    const draft = await this.ctx.storage.get<Draft>("draft");
    const key = apiKey(this.env);
    if (key && found?.store === "stored") {
      const res = await fetch(`${VCON_STORE}/${found.vcon.uuid}`, { method: "DELETE", headers: { Authorization: `Bearer ${key}` } }).catch(() => null);
      if (!res || (!res.ok && res.status !== 404)) return false;
    }
    if (draft) await audioStore(this.env, draft.audioCode).wipe();
    await this.wipe();
    return true;
  }

  /** Either we have waited long enough for the audio, or the day is up. */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft && Date.now() < draft.expires) {
      await this.ctx.storage.setAlarm(draft.expires);
      await this.#finalise();
    } else if (!(await this.remove())) await this.ctx.storage.setAlarm(Date.now() + 60 * 60 * 1000);
  }
}
