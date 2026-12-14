import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { IdempotencyStore } from "./store";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24h, matching Stripe's own idempotency key retention window.
const DEFAULT_HEADER = "Idempotency-Key";
const REPLAY_HEADER = "Idempotency-Replayed";

export interface IdempotencyGuardOptions {
  /**
   * Header to read the idempotency key from. Ignored if `extractKey` is
   * provided. Defaults to `Idempotency-Key`.
   */
  headerName?: string;

  /**
   * Custom extractor, for webhooks that carry their own event id in the body
   * instead of (or in addition to) a header — e.g. Stripe's `event.id`,
   * Mercado Pago's `data.id`, PagSeguro's `notificationCode`.
   *
   * Return `undefined`/falsy if no key can be found on this request; the
   * middleware then falls back to `onMissingKey`.
   */
  extractKey?: (req: Request) => string | undefined;

  /** How long a completed response stays cached for replay. Default 24h. */
  ttlMs?: number;

  /**
   * What to do when no idempotency key can be found on the request.
   *   - "reject" (default): respond 400, refuse to process. Safer default —
   *     a webhook endpoint that is supposed to be idempotent but silently
   *     processes un-keyed requests gives no real protection.
   *   - "passthrough": let the request through to the handler unprotected.
   *     Useful for endpoints where the key is optional.
   */
  onMissingKey?: "reject" | "passthrough";
}

/**
 * Express middleware that makes the wrapped route idempotent: no matter how
 * many times a request with the same idempotency key arrives, the handler
 * downstream runs at most once, and every caller — the original and every
 * retry — gets back the exact same status code + body.
 *
 * ## Concurrency strategy: reject with 409, don't block/queue
 *
 * If a second request for the same key arrives *while the first one is still
 * being processed* (a genuinely concurrent retry, not a later one), this
 * middleware replies `409 Processing` immediately instead of making the
 * second request wait for the first to finish.
 *
 * We chose "reject fast" over "block until the first finishes" deliberately:
 *   - Blocking requires holding the HTTP connection + a pending promise per
 *     waiter, which doesn't scale past a single process (and this toolkit's
 *     default store is per-process anyway) and risks pile-ups if the handler
 *     is slow.
 *   - Webhook providers (Stripe, Mercado Pago, PagSeguro...) already treat a
 *     non-2xx response as "retry me later with backoff" — that's the exact
 *     behavior we want here. Returning 409 immediately is a legitimate
 *     signal to "come back shortly", and it composes correctly with however
 *     the provider already does retries, instead of inventing a second,
 *     bespoke waiting mechanism on top.
 *   - It keeps the implementation correct with a dumb in-memory store and
 *     with a distributed store (Redis) alike — there's no in-process
 *     "waiter list" to keep consistent across instances.
 */
export function idempotencyGuard(store: IdempotencyStore, options: IdempotencyGuardOptions = {}): RequestHandler {
  const headerName = options.headerName ?? DEFAULT_HEADER;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const onMissingKey = options.onMissingKey ?? "reject";
  const extractKey = options.extractKey ?? ((req: Request) => req.header(headerName) ?? undefined);

  return async function idempotencyMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    let key: string | undefined;
    try {
      key = extractKey(req);
    } catch (err) {
      next(err);
      return;
    }

    if (!key) {
      if (onMissingKey === "passthrough") {
        next();
        return;
      }
      res.status(400).json({
        error: "missing_idempotency_key",
        message: `No idempotency key found. Provide it via the "${headerName}" header (or whatever custom extractor is configured).`,
      });
      return;
    }

    let reserved: boolean;
    try {
      reserved = await store.tryReserve(key, ttlMs);
    } catch (err) {
      next(err);
      return;
    }

    if (!reserved) {
      let existing;
      try {
        existing = await store.get(key);
      } catch (err) {
        next(err);
        return;
      }

      if (existing?.status === "completed") {
        res.setHeader(REPLAY_HEADER, "true");
        res.status(existing.statusCode).type(existing.contentType).send(existing.body);
        return;
      }

      // Either still processing, or it expired/was released between our
      // failed tryReserve and this get() — either way it's not safe for us
      // to run the handler right now, so tell the caller to retry shortly.
      res.status(409).json({
        error: "processing",
        message: "A request with this idempotency key is already being processed. Retry shortly.",
      });
      return;
    }

    // We won the reservation: run the real handler, capturing whatever it
    // sends so we can cache it, then let it continue out to the client
    // exactly as if this middleware wasn't here.
    let finished = false;
    const chunks: Buffer[] = [];
    const originalEnd = res.end.bind(res);

    // `res.end` is the one method every response-sending path (res.send,
    // res.json, and raw res.end) funnels through in Express, so overriding
    // only this one captures the final body regardless of which helper the
    // handler used.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (res.end as any) = function patchedEnd(this: Response, ...args: any[]) {
      const [chunk, encodingOrCb] = args;
      if (chunk !== undefined && chunk !== null) {
        const encoding = typeof encodingOrCb === "string" ? (encodingOrCb as BufferEncoding) : undefined;
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
      return originalEnd(...(args as Parameters<typeof originalEnd>));
    };

    res.on("finish", () => {
      finished = true;
      const body = Buffer.concat(chunks).toString("utf8");
      const contentType = res.getHeader("Content-Type")?.toString() ?? "application/json";
      // Fire-and-forget: we don't block the already-finished response on
      // this, but we do want to surface a caching failure somewhere instead
      // of swallowing it silently.
      store
        .complete(
          key as string,
          {
            statusCode: res.statusCode,
            body,
            contentType,
            completedAt: Date.now(),
          },
          ttlMs,
        )
        .catch((err) => {
          // eslint-disable-next-line no-console
          console.error(`[idempotencyGuard] failed to cache response for key "${key}":`, err);
        });
    });

    res.on("close", () => {
      if (!finished) {
        // Client disconnected / connection dropped before the handler sent
        // a response (e.g. it crashed, or the request was aborted). Release
        // the reservation so a future retry with the same key can actually
        // run instead of being stuck behind a reservation that will never
        // complete.
        store.release(key as string).catch((err) => {
          // eslint-disable-next-line no-console
          console.error(`[idempotencyGuard] failed to release key "${key}" after aborted request:`, err);
        });
      }
    });

    try {
      next();
    } catch (err) {
      // Synchronous throw from `next()`/the handler chain. Release so the
      // key isn't stuck as "processing" forever, then re-throw via next().
      await store.release(key).catch(() => undefined);
      next(err as Error);
    }
  };
}

export { DEFAULT_HEADER as IDEMPOTENCY_DEFAULT_HEADER, REPLAY_HEADER as IDEMPOTENCY_REPLAY_HEADER };
