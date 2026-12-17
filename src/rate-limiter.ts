import { DurableObject } from "cloudflare:workers";

const dayMs = 86_400_000;

type Quota = { lastLookup: number; utcDay: number; count: number };

export class LookupRateLimiter extends DurableObject {
  take(publicService = false): number {
    const requestsPerDay = publicService ? 10 : 100;
    const minimumIntervalMs = publicService ? 15_000 : 1_000;
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const now = Date.now();
      const utcDay = Math.floor(now / dayMs);
      const quota = storage.kv.get<Quota>("quota");
      const count = quota?.utcDay === utcDay ? quota.count : 0;
      if (count >= requestsPerDay) {
        const midnightUtc = (utcDay + 1) * dayMs;
        return Math.ceil((midnightUtc - now) / 1000);
      }
      const waitMs = quota ? quota.lastLookup + minimumIntervalMs - now : 0;
      if (waitMs > 0) return Math.ceil(waitMs / 1000);
      storage.kv.put("quota", { lastLookup: now, utcDay, count: count + 1 });
      return 0;
    });
  }
}
