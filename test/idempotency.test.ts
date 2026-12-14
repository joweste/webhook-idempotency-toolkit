import express, { type Express } from "express";
import request from "supertest";
import type { AddressInfo } from "node:net";
import { idempotencyGuard, InMemoryIdempotencyStore } from "../src";

function buildApp(store: InMemoryIdempotencyStore, handlerSpy: jest.Mock, ttlMs = 60_000) {
  const app: Express = express();
  app.use(express.json());

  app.post(
    "/charge",
    idempotencyGuard(store, { ttlMs }),
    (req, res) => {
      const result = handlerSpy(req.body);
      res.status(201).json({ chargeId: result.chargeId, amount: req.body.amount });
    },
  );

  return app;
}

describe("idempotencyGuard", () => {
  let store: InMemoryIdempotencyStore;

  afterEach(() => {
    store.destroy();
  });

  it("runs the handler only once for two requests with the same idempotency key", async () => {
    store = new InMemoryIdempotencyStore();
    let counter = 0;
    const handlerSpy = jest.fn(() => ({ chargeId: `charge_${++counter}` }));
    const app = buildApp(store, handlerSpy);

    const key = "evt_same_key_1";

    const first = await request(app)
      .post("/charge")
      .set("Idempotency-Key", key)
      .send({ amount: 100 });

    const second = await request(app)
      .post("/charge")
      .set("Idempotency-Key", key)
      .send({ amount: 100 });

    expect(handlerSpy).toHaveBeenCalledTimes(1);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
  });

  it("returns exactly the same response (status + body) on replay", async () => {
    store = new InMemoryIdempotencyStore();
    let counter = 0;
    const handlerSpy = jest.fn(() => ({ chargeId: `charge_${++counter}` }));
    const app = buildApp(store, handlerSpy);

    const key = "evt_same_key_2";

    const first = await request(app)
      .post("/charge")
      .set("Idempotency-Key", key)
      .send({ amount: 250 });

    const second = await request(app)
      .post("/charge")
      .set("Idempotency-Key", key)
      .send({ amount: 250 });

    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    // chargeId must be the FIRST one, proving the handler wasn't re-run with
    // a new counter value.
    expect(second.body.chargeId).toBe("charge_1");
    expect(second.headers["idempotency-replayed"]).toBe("true");
    expect(first.headers["idempotency-replayed"]).toBeUndefined();
  });

  it("processes requests with different idempotency keys independently", async () => {
    store = new InMemoryIdempotencyStore();
    let counter = 0;
    const handlerSpy = jest.fn(() => ({ chargeId: `charge_${++counter}` }));
    const app = buildApp(store, handlerSpy);

    const first = await request(app)
      .post("/charge")
      .set("Idempotency-Key", "evt_key_a")
      .send({ amount: 10 });

    const second = await request(app)
      .post("/charge")
      .set("Idempotency-Key", "evt_key_b")
      .send({ amount: 20 });

    expect(handlerSpy).toHaveBeenCalledTimes(2);
    expect(first.body.chargeId).toBe("charge_1");
    expect(second.body.chargeId).toBe("charge_2");
    expect(first.body).not.toEqual(second.body);
  });

  it("rejects a concurrent request for the same key still being processed with 409", async () => {
    // This test needs the first request to genuinely still be "in flight"
    // (not just scheduled) when the second one fires, and supertest's
    // `request(app)` requests are lazy (they don't actually dispatch until
    // awaited/`.then()`-ed), which makes that ordering non-deterministic. So
    // this one test uses a real listening server + `fetch`, which dispatches
    // eagerly, plus an explicit "handler started" signal instead of a tick.
    store = new InMemoryIdempotencyStore();

    let releaseHandler: (() => void) | undefined;
    const slowHandlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let signalHandlerStarted: () => void = () => undefined;
    const handlerStarted = new Promise<void>((resolve) => {
      signalHandlerStarted = resolve;
    });

    const app: Express = express();
    app.use(express.json());
    app.post(
      "/charge",
      idempotencyGuard(store, { ttlMs: 60_000 }),
      async (_req, res) => {
        signalHandlerStarted();
        await slowHandlerGate;
        res.status(201).json({ ok: true });
      },
    );

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const key = "evt_concurrent";

    try {
      const firstRequestPromise = fetch(`${baseUrl}/charge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ amount: 1 }),
      });

      // Wait until the handler has actually started (i.e. it won the
      // reservation and is now blocked on the gate) before firing the
      // "concurrent" second request.
      await handlerStarted;

      const secondResponse = await fetch(`${baseUrl}/charge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ amount: 1 }),
      });
      const secondBody = (await secondResponse.json()) as { error: string };

      expect(secondResponse.status).toBe(409);
      expect(secondBody.error).toBe("processing");

      releaseHandler?.();
      const firstResponse = await firstRequestPromise;
      expect(firstResponse.status).toBe(201);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });

  it("rejects requests with no idempotency key by default", async () => {
    store = new InMemoryIdempotencyStore();
    const handlerSpy = jest.fn(() => ({ chargeId: "should_not_run" }));
    const app = buildApp(store, handlerSpy);

    const res = await request(app).post("/charge").send({ amount: 1 });

    expect(res.status).toBe(400);
    expect(handlerSpy).not.toHaveBeenCalled();
  });

  it("reprocesses a key after it expires (TTL)", async () => {
    store = new InMemoryIdempotencyStore();
    let counter = 0;
    const handlerSpy = jest.fn(() => ({ chargeId: `charge_${++counter}` }));
    const ttlMs = 50;
    const app = buildApp(store, handlerSpy, ttlMs);

    const key = "evt_ttl";

    const first = await request(app).post("/charge").set("Idempotency-Key", key).send({ amount: 5 });
    expect(first.body.chargeId).toBe("charge_1");

    // Still within TTL: replayed, handler not called again.
    const second = await request(app).post("/charge").set("Idempotency-Key", key).send({ amount: 5 });
    expect(second.body.chargeId).toBe("charge_1");
    expect(handlerSpy).toHaveBeenCalledTimes(1);

    // Wait past the TTL.
    await new Promise((resolve) => setTimeout(resolve, ttlMs + 75));

    const third = await request(app).post("/charge").set("Idempotency-Key", key).send({ amount: 5 });
    expect(third.body.chargeId).toBe("charge_2");
    expect(handlerSpy).toHaveBeenCalledTimes(2);
  });

  it("supports a custom key extractor (e.g. reading event.id from the body)", async () => {
    store = new InMemoryIdempotencyStore();
    let counter = 0;
    const handlerSpy = jest.fn((_body: unknown) => ({ chargeId: `charge_${++counter}` }));

    const app: Express = express();
    app.use(express.json());
    app.post(
      "/webhook",
      idempotencyGuard(store, {
        extractKey: (req) => req.body?.event?.id,
        ttlMs: 60_000,
      }),
      (req, res) => {
        const result = handlerSpy(req.body);
        res.status(201).json({ chargeId: result.chargeId });
      },
    );

    const payload = { event: { id: "evt_from_body_123", amount: 99 } };

    const first = await request(app).post("/webhook").send(payload);
    const second = await request(app).post("/webhook").send(payload);

    expect(handlerSpy).toHaveBeenCalledTimes(1);
    expect(second.body).toEqual(first.body);
  });

  it("releases the key when the client disconnects before the handler responds, so a retry can reprocess", async () => {
    store = new InMemoryIdempotencyStore();
    let attempts = 0;
    let signalFirstAttemptStarted: () => void = () => undefined;
    const firstAttemptStarted = new Promise<void>((resolve) => {
      signalFirstAttemptStarted = resolve;
    });

    const app: Express = express();
    app.use(express.json());
    app.post(
      "/charge",
      idempotencyGuard(store, { ttlMs: 60_000 }),
      async (_req, res) => {
        attempts += 1;
        if (attempts === 1) {
          signalFirstAttemptStarted();
          // Simulate a handler that crashed / never returned (e.g. an
          // upstream call that hung): it never calls res.send/json, so
          // "finish" never fires. The client below aborts instead of
          // waiting forever, which must release the reservation via the
          // "close" event so the retry below is allowed to run.
          await new Promise(() => undefined);
          return;
        }
        res.status(201).json({ ok: true, attempts });
      },
    );

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const key = "evt_crash";

    try {
      const controller = new AbortController();
      const firstRequest = fetch(`${baseUrl}/charge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ amount: 1 }),
        signal: controller.signal,
      }).catch(() => undefined);

      await firstAttemptStarted;
      controller.abort();
      await firstRequest;

      // Give the server's "close" event a tick to fire and release the key.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const retryResponse = await fetch(`${baseUrl}/charge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ amount: 1 }),
      });
      const retryBody = (await retryResponse.json()) as { ok: boolean; attempts: number };

      expect(retryResponse.status).toBe(201);
      expect(retryBody.attempts).toBe(2);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});
