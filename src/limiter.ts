import { DurableObject } from "cloudflare:workers";
import { reserve, type Active } from "./slots";

/**
 * One instance (named "agent") counts the calls in progress, so the public line can only ever run so many
 * at once. Slots expire after `ttlMs`, so a missed hang-up event can't hold one forever.
 */
export class CallLimiter extends DurableObject<Env> {
  async acquire(callId: string, max: number, ttlMs: number): Promise<boolean> {
    const active = (await this.ctx.storage.get<Active>("active")) ?? {};
    const ok = reserve(active, callId, Date.now(), max, ttlMs);
    await this.ctx.storage.put("active", active);
    return ok;
  }

  async release(callId: string): Promise<void> {
    const active = (await this.ctx.storage.get<Active>("active")) ?? {};
    if (delete active[callId]) await this.ctx.storage.put("active", active);
  }
}
