import type { FastifyReply, FastifyRequest } from 'fastify';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimitRule {
  bucket: string;
  limit: number;
  windowMs: number;
}

export const RATE_LIMIT_RULES = {
  AUTH_SESSION: { bucket: 'auth_session', limit: 20, windowMs: 15 * 60 * 1000 },
  PROJECTS_CREATE: { bucket: 'projects_create', limit: 30, windowMs: 15 * 60 * 1000 },
  PROJECTS_JOIN: { bucket: 'projects_join', limit: 15, windowMs: 15 * 60 * 1000 },
  PROJECTS_IMPORT_ZIP: { bucket: 'projects_import_zip', limit: 10, windowMs: 15 * 60 * 1000 },
  EXPORT_ZIP: { bucket: 'export_zip', limit: 30, windowMs: 15 * 60 * 1000 },
  BLOBS_UPLOAD: { bucket: 'blobs_upload', limit: 60, windowMs: 5 * 60 * 1000 },
  COMPILE: { bucket: 'compile', limit: 30, windowMs: 5 * 60 * 1000 },
  GIT_HTTP: { bucket: 'git_http', limit: 60, windowMs: 5 * 60 * 1000 },
  MCP: { bucket: 'mcp', limit: 240, windowMs: 60 * 1000 },
} as const satisfies Record<string, RateLimitRule>;

const MAX_RATE_LIMIT_BUCKETS = 10_000;

interface BucketEntry {
  timestamps: number[];
  windowMs: number;
}

/**
 * Zero-dependency in-process sliding-window rate limiter.
 * Periodically prunes expired entries via an unref'd timer so it never blocks shutdown.
 */
export class RateLimiter {
  readonly enabled: boolean;
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly cleanupTimer: NodeJS.Timeout | null;

  constructor(opts?: { enabled?: boolean; cleanupIntervalMs?: number }) {
    this.enabled = opts?.enabled !== false;
    if (this.enabled) {
      const interval = Math.max(10_000, opts?.cleanupIntervalMs ?? 60_000);
      this.cleanupTimer = setInterval(() => this.pruneExpired(), interval);
      this.cleanupTimer.unref?.();
    } else {
      this.cleanupTimer = null;
    }
  }

  check(bucket: string, subjectKey: string, limit: number, windowMs: number): RateLimitResult {
    if (!this.enabled) {
      return { allowed: true, limit, remaining: limit, retryAfterSeconds: 0 };
    }

    const now = Date.now();
    const cutoff = now - windowMs;
    const mapKey = `${bucket}:${subjectKey}`;
    let entry = this.buckets.get(mapKey);
    if (!entry) {
      if (this.buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        this.pruneExpired();
        if (this.buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey) this.buckets.delete(oldestKey);
        }
      }
      entry = { timestamps: [], windowMs };
      this.buckets.set(mapKey, entry);
    } else {
      entry.windowMs = windowMs;
      // Drop timestamps older than the sliding window
      let dropIdx = 0;
      while (dropIdx < entry.timestamps.length && entry.timestamps[dropIdx] <= cutoff) {
        dropIdx += 1;
      }
      if (dropIdx > 0) {
        entry.timestamps.splice(0, dropIdx);
      }
    }

    if (entry.timestamps.length >= limit) {
      const oldest = entry.timestamps[0] ?? now;
      const retryMs = Math.max(1_000, oldest + windowMs - now);
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryMs / 1000),
      };
    }

    entry.timestamps.push(now);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - entry.timestamps.length),
      retryAfterSeconds: 0,
    };
  }

  enforce(
    req: FastifyRequest,
    reply: FastifyReply,
    rule: RateLimitRule,
    subjectOverride?: string,
  ): boolean {
    const subject = subjectOverride || req.ip || 'unknown';
    const result = this.check(rule.bucket, subject, rule.limit, rule.windowMs);
    if (!result.allowed) {
      reply
        .code(429)
        .header('Retry-After', String(result.retryAfterSeconds))
        .send({
          error: {
            code: 'rate_limited',
            message: `Too many requests; please retry in ${result.retryAfterSeconds}s`,
          },
        });
      return false;
    }
    return true;
  }

  pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.buckets.entries()) {
      const cutoff = now - entry.windowMs;
      let dropIdx = 0;
      while (dropIdx < entry.timestamps.length && entry.timestamps[dropIdx] <= cutoff) {
        dropIdx += 1;
      }
      if (dropIdx >= entry.timestamps.length) {
        this.buckets.delete(key);
      } else if (dropIdx > 0) {
        entry.timestamps.splice(0, dropIdx);
      }
    }
  }

  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    this.buckets.clear();
  }
}
