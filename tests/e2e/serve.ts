// Each invocation owns exactly this directory and child process. Never reuse a developer DB.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
mkdirSync(".test-data", { recursive: true });
const directory = mkdtempSync(resolve(".test-data", "e2e-"));
const port = process.env.E2E_PORT || "31847";
writeFileSync(
  `${directory}/manifest.json`,
  JSON.stringify({
    pid: process.pid,
    sessionId: process.env.R5D_SESSION_ID ?? "local",
    createdAt: new Date().toISOString(),
    directory,
    port,
    purpose: "Playwright isolated test server",
  }),
);
const child = Bun.spawn(["bun", "backend/index.ts"], {
  env: {
    ...process.env,
    NODE_ENV: "test",
    DATA_DIR: directory,
    HOST: "127.0.0.1",
    PORT: port,
    APP_URL: `http://127.0.0.1:${port}`,
    APP_SECRET: "test-only-secret-never-use-in-production-omnichat",
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
    BOOTSTRAP_ADMIN_PASSWORD: "test-admin-password-omnichat",
    BOOTSTRAP_ADMIN_NAME: "Alex Morgan",
    WORKSPACE_NAME: "The Common Room",
    GIPHY_API_KEY: "test-only-giphy-key",
    LIVEKIT_URL: process.env.E2E_LIVEKIT_URL || "",
    LIVEKIT_API_KEY: process.env.E2E_LIVEKIT_API_KEY || "",
    LIVEKIT_API_SECRET: process.env.E2E_LIVEKIT_API_SECRET || "",
  },
  stdout: "inherit",
  stderr: "inherit",
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  child.kill();
  await child.exited;
  rmSync(directory, { recursive: true, force: true });
  process.exit();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
const code = await child.exited;
rmSync(directory, { recursive: true, force: true });
process.exit(code);
