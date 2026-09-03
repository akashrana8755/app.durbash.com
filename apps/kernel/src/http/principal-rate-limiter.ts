import { applicationFailure, type ActorContext } from "@durbash/shared";

interface RateBucket {
  count: number;
  windowStartedAt: number;
}

interface PrincipalBuckets {
  readonly read: RateBucket;
  readonly write: RateBucket;
}

export interface PrincipalRateLimiterOptions {
  readonly windowMs: number;
  readonly readLimit: number;
  readonly writeLimit: number;
  readonly maxPrincipals: number;
  readonly now?: () => number;
}

/**
 * A bounded, process-local safety limiter for authenticated kernel traffic.
 * It is intentionally not presented as a distributed quota system; a trusted
 * ingress remains responsible for fleet-wide abuse controls.
 */
export class PrincipalRateLimiter {
  private readonly entries = new Map<string, PrincipalBuckets>();
  private readonly now: () => number;

  constructor(private readonly options: PrincipalRateLimiterOptions) {
    this.now = options.now ?? Date.now;
  }

  consume(actor: ActorContext, method: string): void {
    const now = this.now();
    const key = `${actor.workspaceId}:${actor.principalId}`;
    let entry = this.entries.get(key);
    if (entry === undefined) {
      if (this.entries.size >= this.options.maxPrincipals) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      entry = {
        read: { count: 0, windowStartedAt: now },
        write: { count: 0, windowStartedAt: now },
      };
    } else {
      // Reinsert to retain bounded least-recently-used eviction order.
      this.entries.delete(key);
    }
    this.entries.set(key, entry);

    const read = isReadMethod(method);
    const bucket = read ? entry.read : entry.write;
    const limit = read ? this.options.readLimit : this.options.writeLimit;
    if (now - bucket.windowStartedAt >= this.options.windowMs) {
      bucket.count = 0;
      bucket.windowStartedAt = now;
    }
    if (bucket.count >= limit) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil(
          (this.options.windowMs - (now - bucket.windowStartedAt)) / 1000,
        ),
      );
      throw applicationFailure({
        code: "RATE_LIMIT_EXCEEDED",
        category: "RATE_LIMIT",
        retryable: true,
        safeMessage: "The request rate limit was exceeded",
        details: { retryAfterSeconds },
      });
    }
    bucket.count += 1;
  }

  size(): number {
    return this.entries.size;
  }
}

function isReadMethod(method: string): boolean {
  return ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}
