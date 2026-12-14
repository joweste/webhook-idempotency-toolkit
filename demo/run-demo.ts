/**
 * Orchestrates the full demo with a single command (`npm run demo`):
 *   1. Starts the payment webhook server as a child process.
 *   2. Waits for it to be healthy.
 *   3. Runs the retry simulator against it.
 *   4. Shuts the server down and exits with the simulator's exit code.
 */
import { spawn } from "node:child_process";
import path from "node:path";

const PORT = 3000;
const BASE_URL = `http://localhost:${PORT}`;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      // server not up yet, keep polling
    }
    await sleep(150);
  }
  throw new Error("Demo server did not become healthy in time");
}

async function main() {
  const serverEntry = path.join(__dirname, "payment-webhook-server.ts");
  const tsNodeBin = path.join(__dirname, "..", "node_modules", ".bin", "ts-node");

  console.log("Starting demo payment webhook server...\n");
  const server = spawn(tsNodeBin, [serverEntry], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: "inherit",
  });

  let serverExitedEarly = false;
  server.on("exit", (code) => {
    if (code !== null && code !== 0 && !exiting) {
      serverExitedEarly = true;
    }
  });

  let exiting = false;

  try {
    await waitForHealth();
    if (serverExitedEarly) {
      throw new Error("Demo server exited before becoming healthy");
    }

    console.log("\nServer is up. Running retry simulation...\n");
    const { simulateRetries } = await import("./simulate-retries");
    await simulateRetries();
  } finally {
    exiting = true;
    server.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
