/**
 * Simulates a payment provider retrying the SAME webhook delivery 3 times in
 * a row, because it didn't receive a timely 200 OK (this happens for real:
 * slow downstream processing, a network blip, a load balancer timeout...).
 *
 * Fires the identical event (same `event.id`) at the demo server 3 times and
 * prints each response, then checks `/debug/state` to prove only ONE charge
 * was actually created.
 */
import { randomUUID } from "node:crypto";

const BASE_URL = process.env.DEMO_BASE_URL ?? "http://localhost:3000";

interface DebugState {
  account: { balance: number };
  transactionCount: number;
  transactions: Array<{ chargeId: string; eventId: string; amount: number; payerName: string; processedAt: string }>;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postWebhook(eventId: string, attempt: number) {
  const body = {
    event: {
      id: eventId,
      type: "payment.approved",
      amount: 150.0,
      payerName: "Jane Doe",
    },
  };

  const response = await fetch(`${BASE_URL}/webhooks/payment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const json = await response.json();
  const replayed = response.headers.get("Idempotency-Replayed") === "true";

  console.log(
    `  Attempt #${attempt} -> HTTP ${response.status}${replayed ? " (replayed from cache)" : " (processed fresh)"}`,
  );
  console.log(`    ${JSON.stringify(json)}`);

  return { status: response.status, body: json };
}

async function main() {
  const eventId = `evt_${randomUUID()}`;

  console.log(`Simulating a payment provider retrying webhook event "${eventId}" 3 times (same event, same key).\n`);

  const results = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    results.push(await postWebhook(eventId, attempt));
    // Small delay, like a real provider backing off between retries.
    await sleep(150);
  }

  const [first, second, third] = results;
  const identical =
    JSON.stringify(first?.body) === JSON.stringify(second?.body) &&
    JSON.stringify(second?.body) === JSON.stringify(third?.body);

  console.log(
    `\nAll 3 responses have the same status + body (no reprocessing on retries 2 and 3)? ${identical ? "YES" : "NO"}`,
  );

  const stateResponse = await fetch(`${BASE_URL}/debug/state`);
  const state = (await stateResponse.json()) as DebugState;

  console.log(`\nFinal server state after 3 retried deliveries of the SAME event:`);
  console.log(`  Charges actually created: ${state.transactionCount} (expected: 1)`);
  console.log(`  Account balance: ${state.account.balance} (expected: 10000 - 150 = 9850, debited exactly once)`);

  if (state.transactionCount !== 1) {
    console.error("\nFAILED: expected exactly 1 charge to be created despite 3 retried deliveries.");
    process.exitCode = 1;
  } else {
    console.log("\nSUCCESS: idempotency guard collapsed 3 retried deliveries into exactly 1 processed charge.");
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

export { main as simulateRetries };
