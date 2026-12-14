/**
 * Demo: a (toy) payment webhook receiver protected by `idempotencyGuard`.
 *
 * Simulates what a real payment provider (Stripe, PagSeguro, Mercado Pago...)
 * sends: a webhook POST with an `event.id` that uniquely identifies the
 * event. Providers retry this POST (same event.id) if they don't get a 2xx
 * back in time — this server must not double-charge when that happens.
 */
import express, { type Request } from "express";
import { randomUUID } from "node:crypto";
import { idempotencyGuard, InMemoryIdempotencyStore } from "../src";

export interface PaymentWebhookEvent {
  event: {
    id: string;
    type: "payment.approved";
    amount: number;
    payerName: string;
  };
}

/** A toy "account" being debited, kept in memory for the demo. */
export interface Account {
  balance: number;
}

export interface Transaction {
  chargeId: string;
  eventId: string;
  amount: number;
  payerName: string;
  processedAt: string;
}

export function createApp() {
  const account: Account = { balance: 10_000 };
  const transactions: Transaction[] = [];

  const store = new InMemoryIdempotencyStore();

  const app = express();
  app.use(express.json());

  app.post(
    "/webhooks/payment",
    idempotencyGuard(store, {
      // Payment providers identify the *event*, not the HTTP request, so we
      // key off the body's event.id instead of a header.
      extractKey: (req: Request<unknown, unknown, PaymentWebhookEvent>) => req.body?.event?.id,
      ttlMs: 5 * 60 * 1000, // cache completed webhooks for 5 minutes in this demo
    }),
    (req: Request<unknown, unknown, PaymentWebhookEvent>, res) => {
      const { event } = req.body;

      // Simulate the actual side effects a payment-approved webhook would
      // trigger: debit the account and record the charge. Without the
      // idempotency guard above, 3 retries of the exact same event would run
      // this block 3 times and create 3 charges.
      const chargeId = randomUUID();
      account.balance -= event.amount;
      const transaction: Transaction = {
        chargeId,
        eventId: event.id,
        amount: event.amount,
        payerName: event.payerName,
        processedAt: new Date().toISOString(),
      };
      transactions.push(transaction);

      res.status(201).json({
        received: true,
        chargeId,
        amount: event.amount,
        newBalance: account.balance,
      });
    },
  );

  // Debug/inspection endpoint used by the retry simulator (and handy for
  // manual poking) to show the *actual* side effects that happened, so we
  // can prove retries didn't create duplicate charges.
  app.get("/debug/state", (_req, res) => {
    res.status(200).json({
      account,
      transactionCount: transactions.length,
      transactions,
    });
  });

  app.get("/health", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  return { app, store };
}

if (require.main === module) {
  const { app } = createApp();
  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`Payment webhook demo server listening on http://localhost:${port}`);
  });
}
