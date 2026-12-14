/**
 * Idempotency store abstraction + default in-memory implementation.
 *
 * The middleware (see `idempotency.ts`) only talks to this interface, so the
 * storage backend can be swapped out (e.g. for Redis in production) without
 * touching any request-handling logic.
 */

/** Status of an idempotency key's lifecycle. */
export type IdempotencyStatus = "processing" | "completed";

/** What we cache once the original handler has finished. */
export interface CompletedEntry {
  status: "completed";
  statusCode: number;
  /** Raw response body as a string (JSON, text, whatever the handler sent). */
  body: string;
  /** Content-Type the original response was sent with, so replay matches it. */
  contentType: string;
  /** Epoch ms when this entry was written. Useful for debugging/metrics. */
  completedAt: number;
}

/** What we store while the original request is still being handled. */
export interface ProcessingEntry {
  status: "processing";
  startedAt: number;
}

export type IdempotencyEntry = ProcessingEntry | CompletedEntry;

/**
 * Storage contract the idempotency middleware depends on.
 *
 * Every operation is `async` on purpose: a real backend (Redis, a SQL table
 * with a UNIQUE constraint, DynamoDB...) does network I/O, so the interface
 * has to look like that even though the bundled in-memory implementation is
 * synchronous under the hood.
 */
export interface IdempotencyStore {
  /**
   * Atomically reserve `key` for processing, *only if it doesn't already
   * exist*. This is the operation that prevents two concurrent requests with
   * the same key from both running the handler.
   *
   * - Returns `true`  -> caller won the race, must run the handler now.
   * - Returns `false` -> someone else already owns this key (either still
   *   processing, or already completed) — caller must NOT run the handler.
   *
   * In Redis this maps directly to `SET key value NX PX ttlMs`.
   */
  tryReserve(key: string, ttlMs: number): Promise<boolean>;

  /**
   * Read the current entry for `key`, or `undefined` if it doesn't exist
   * (never reserved, or expired/evicted).
   */
  get(key: string): Promise<IdempotencyEntry | undefined>;

  /**
   * Transition a previously-reserved key to `completed`, caching the
   * response so future retries can be answered without re-running the
   * handler. Resets the TTL to `ttlMs` from now.
   */
  complete(key: string, entry: Omit<CompletedEntry, "status">, ttlMs: number): Promise<void>;

  /**
   * Give up a reservation without completing it — used when the handler
   * throws/crashes, so a future retry with the same key is allowed to run
   * again instead of being stuck behind a reservation that will never
   * resolve.
   */
  release(key: string): Promise<void>;
}

interface InternalRecord {
  entry: IdempotencyEntry;
  expiresAt: number;
}

/**
 * Default, zero-dependency store: a `Map` in process memory with lazy +
 * periodic expiration.
 *
 * This is intentionally simple and is what the demo/tests use. It is NOT
 * suitable for a real multi-instance deployment because:
 *   - state is lost on restart/deploy
 *   - state is NOT shared across multiple server processes/instances, so a
 *     retry handled by a different instance would not see the reservation
 *
 * In production you would swap this for something shared, e.g. Redis (see
 * `RedisIdempotencyStoreExample` below) or a relational table with a UNIQUE
 * constraint on the idempotency key.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, InternalRecord>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  /**
   * @param sweepIntervalMs how often to proactively scan for and evict
   * expired entries, so memory doesn't grow unbounded even for keys that are
   * never looked up again. Expired entries are also ignored (and evicted) on
   * access even between sweeps.
   */
  constructor(sweepIntervalMs = 60_000) {
    this.sweepTimer = setInterval(() => this.sweepExpired(), sweepIntervalMs);
    // Don't let this background timer keep the Node process alive.
    this.sweepTimer.unref?.();
  }

  async tryReserve(key: string, ttlMs: number): Promise<boolean> {
    this.evictIfExpired(key);
    if (this.records.has(key)) {
      return false;
    }
    this.records.set(key, {
      entry: { status: "processing", startedAt: Date.now() },
      expiresAt: Date.now() + ttlMs,
    });
    return true;
  }

  async get(key: string): Promise<IdempotencyEntry | undefined> {
    this.evictIfExpired(key);
    return this.records.get(key)?.entry;
  }

  async complete(key: string, entry: Omit<CompletedEntry, "status">, ttlMs: number): Promise<void> {
    this.records.set(key, {
      entry: { status: "completed", ...entry },
      expiresAt: Date.now() + ttlMs,
    });
  }

  async release(key: string): Promise<void> {
    this.records.delete(key);
  }

  /** Number of keys currently tracked (including not-yet-swept expired ones). Mostly for tests. */
  size(): number {
    return this.records.size;
  }

  /** Stops the background sweep interval. Call this in tests/shutdown to avoid leaked timers. */
  destroy(): void {
    clearInterval(this.sweepTimer);
  }

  private evictIfExpired(key: string): void {
    const record = this.records.get(key);
    if (record && record.expiresAt <= Date.now()) {
      this.records.delete(key);
    }
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [key, record] of this.records) {
      if (record.expiresAt <= now) {
        this.records.delete(key);
      }
    }
  }
}

/**
 * NOT a real implementation — a documented stub showing how you'd wire this
 * same `IdempotencyStore` interface to Redis in production. It is not
 * instantiated or exported from the package entrypoint, and `ioredis` is not
 * a dependency of this project; it's here purely as a reference for anyone
 * replacing `InMemoryIdempotencyStore`.
 *
 * Why Redis in production:
 *   - shared across all server instances (unlike the in-memory Map above)
 *   - native TTL (`PX`/`EX`) means expired keys are handled for you
 *   - `SET key value NX` is a single atomic command, so `tryReserve` maps to
 *     it directly with no extra locking needed
 *
 * ```ts
 * import type Redis from "ioredis"; // npm i ioredis
 *
 * export class RedisIdempotencyStoreExample implements IdempotencyStore {
 *   constructor(private readonly redis: Redis, private readonly prefix = "idemp:") {}
 *
 *   private k(key: string) {
 *     return `${this.prefix}${key}`;
 *   }
 *
 *   async tryReserve(key: string, ttlMs: number): Promise<boolean> {
 *     // SET ... NX PX ttlMs is atomic: only the first caller gets "OK".
 *     const result = await this.redis.set(
 *       this.k(key),
 *       JSON.stringify({ status: "processing", startedAt: Date.now() }),
 *       "PX",
 *       ttlMs,
 *       "NX",
 *     );
 *     return result === "OK";
 *   }
 *
 *   async get(key: string): Promise<IdempotencyEntry | undefined> {
 *     const raw = await this.redis.get(this.k(key));
 *     return raw ? JSON.parse(raw) : undefined;
 *   }
 *
 *   async complete(key: string, entry: Omit<CompletedEntry, "status">, ttlMs: number): Promise<void> {
 *     // Plain SET (no NX) overwrites the "processing" placeholder and
 *     // refreshes the TTL in one round trip.
 *     await this.redis.set(
 *       this.k(key),
 *       JSON.stringify({ status: "completed", ...entry }),
 *       "PX",
 *       ttlMs,
 *     );
 *   }
 *
 *   async release(key: string): Promise<void> {
 *     await this.redis.del(this.k(key));
 *   }
 * }
 * ```
 */
export const REDIS_STORE_REFERENCE_NOTE =
  "See the RedisIdempotencyStoreExample documentation block above this constant in src/store.ts.";
