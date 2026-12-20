/** Concurrent-call bookkeeping, kept free of Cloudflare imports so it can be unit-tested in Node. */

export type Active = Record<string, number>; // callId -> when its slot was taken (ms)

/** Drop expired slots, then take one for `callId` unless `max` are already in use. Mutates `active`. */
export function reserve(active: Active, callId: string, now: number, max: number, ttlMs: number): boolean {
  for (const [id, took] of Object.entries(active)) if (now - took > ttlMs) delete active[id];
  if (callId in active) return true; // the same call asking again (a retried webhook)
  if (Object.keys(active).length >= max) return false;
  active[callId] = now;
  return true;
}
