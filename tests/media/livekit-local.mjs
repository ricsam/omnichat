// Run after `bun run build`: node tests/media/livekit-local.mjs
// Requires Docker, Bun and Playwright Chromium. Everything binds to loopback.
import { chromium, expect } from "@playwright/test";
import { RoomServiceClient } from "livekit-server-sdk";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { createSocket } from "node:dgram";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const root = resolve(import.meta.dirname, "../..");
const directory = await mkdtemp(join(tmpdir(), "omnichat-media-"));
const name = `omnichat-media-${randomBytes(6).toString("hex")}`;
const manifest = {
  directory,
  name,
  pid: process.pid,
  ports: {},
  resources: ["livekit.yaml", "data", "manifest.json"],
  started: new Date().toISOString(),
};
const held = [];
async function tcp() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  held.push(s);
  return s.address().port;
}
async function udp() {
  const s = createSocket("udp4");
  await new Promise((r) => s.bind(0, "127.0.0.1", r));
  held.push(s);
  return s.address().port;
}
const ports = (manifest.ports = {
  app: await tcp(),
  signal: await tcp(),
  rtc: await tcp(),
  udp: await udp(),
});
await writeFile(
  join(directory, "manifest.json"),
  JSON.stringify(manifest, null, 2),
);
console.log(`Owned resource manifest: ${directory}/manifest.json`);
const origin = `http://127.0.0.1:${ports.app}`;
const key = "local-media-test";
const secret = randomBytes(32).toString("hex");
const password = randomBytes(18).toString("hex");
let backend,
  browser,
  containerStarted = false,
  cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await browser?.close().catch(() => {});
  if (backend && backend.exitCode === null) {
    backend.kill("SIGTERM");
    await new Promise((r) => backend.once("exit", r));
  }
  if (containerStarted)
    execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  for (const s of held) {
    try {
      s.close();
    } catch {}
  }
  await rm(directory, { recursive: true });
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void cleanup().then(() => process.exit(1)));
try {
  await writeFile(
    join(directory, "livekit.yaml"),
    `port: ${ports.signal}\nbind_addresses: [127.0.0.1]\nrtc:\n  tcp_port: ${ports.rtc}\n  udp_port: ${ports.udp}\n  node_ip: 127.0.0.1\n  use_external_ip: false\n  enable_loopback_candidate: true\nkeys:\n  ${key}: ${secret}\n`,
    { mode: 0o600 },
  );
  // Ports were reserved together; release immediately before binding. Fail on collision, never kill other owners.
  for (const s of held) await new Promise((r) => s.close(r));
  held.length = 0;
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      name,
      "--network",
      "host",
      "-v",
      `${directory}/livekit.yaml:/etc/livekit.yaml:ro`,
      "livekit/livekit-server:v1.9.9",
      "--config",
      "/etc/livekit.yaml",
    ],
    { stdio: "pipe" },
  );
  containerStarted = true;
  const ready = async (url) => {
    for (let n = 0; n < 100; n++) {
      try {
        if ((await fetch(url)).ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Server not ready: ${url}`);
  };
  await ready(`http://127.0.0.1:${ports.signal}`);
  backend = spawn("bun", ["backend/index.ts"], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: String(ports.app),
      APP_URL: origin,
      DATA_DIR: join(directory, "data"),
      APP_SECRET: randomBytes(32).toString("hex"),
      BOOTSTRAP_ADMIN_EMAIL: "alice@example.test",
      BOOTSTRAP_ADMIN_PASSWORD: password,
      BOOTSTRAP_ADMIN_NAME: "Alice Media",
      LIVEKIT_URL: `ws://127.0.0.1:${ports.signal}`,
      LIVEKIT_INTERNAL_URL: `http://127.0.0.1:${ports.signal}`,
      LIVEKIT_API_KEY: key,
      LIVEKIT_API_SECRET: secret,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  backend.stdout.on("data", (d) => logs.push(d.toString()));
  backend.stderr.on("data", (d) => logs.push(d.toString()));
  await ready(`${origin}/api/health`);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
      : {}),
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--auto-select-desktop-capture-source=Entire screen",
      "--enable-usermedia-screen-capturing",
    ],
  });
  const contexts = [];
  const pages = [];
  const errors = [];
  for (let index = 0; index < 3; index++) {
    const context = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    contexts.push(context);
    await context.addInitScript(() => {
      window.__mediaConnections = [];
      window.__tones = [];
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (time) {
        window.__tones.push(this.frequency.value);
        start.call(this, time);
      };
      const Original = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Original {
        constructor(...args) {
          super(...args);
          window.__mediaConnections.push(this);
        }
      };
    });
  }
  async function api(context, path, data) {
    const result = await context.request.post(origin + path, {
      data,
      headers: { Origin: origin },
    });
    if (!result.ok())
      throw new Error(`API ${path}: ${result.status()} ${await result.text()}`);
    return result.json();
  }
  await api(contexts[0], "/api/auth/login", {
    email: "alice@example.test",
    password,
  });
  for (const [index, name] of [
    [1, "Bob"],
    [2, "Carol"],
  ]) {
    await api(contexts[0], "/api/admin/users", {
      email: `${name.toLowerCase()}@example.test`,
      name: `${name} Media`,
      password,
      role: "member",
    });
    await api(contexts[index], "/api/auth/login", {
      email: `${name.toLowerCase()}@example.test`,
      password,
    });
  }
  const { conversation } = await api(contexts[0], "/api/conversations", {
    name: "media-lab",
  });
  for (const c of contexts.slice(1))
    await api(c, `/api/conversations/${conversation.id}/join`, {});
  const { room } = await api(
    contexts[0],
    `/api/conversations/${conversation.id}/call`,
    {},
  );
  const history = async () =>
    (
      await (
        await contexts[0].request.get(
          `${origin}/api/conversations/${conversation.id}/messages`,
        )
      ).json()
    ).messages;
  expect(await history()).toEqual([]); // a token request alone is not a huddle
  const service = new RoomServiceClient(
    `http://127.0.0.1:${ports.signal}`,
    key,
    secret,
  );
  for (const context of contexts) {
    const page = await context.newPage();
    pages.push(page);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(origin);
    await page.getByText("Connected", { exact: true }).waitFor();
    await page.getByRole("textbox", { name: "Message", exact: true }).click();
  }
  for (const page of pages) {
    if (page !== pages[0]) {
      await expect(page.locator(".huddle-notice")).toBeVisible();
      expect(await page.evaluate(() => window.__tones)).toEqual([
        523, 659, 784, 1047,
      ]);
    }
    await page
      .getByRole("button", {
        name: page === pages[0] ? "Huddle" : "Open huddle",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("button", { name: "Microphone off", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByRole("button", { name: "Camera off", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await page
      .getByRole("button", { name: "Microphone off", exact: true })
      .click();
    await page.getByRole("button", { name: "Camera off", exact: true }).click();
    await page
      .getByRole("button", { name: "Join huddle", exact: true })
      .click();
    await expect(page.locator(".lk-control-bar")).toBeVisible({
      timeout: 30000,
    });
    await expect(page.locator(".huddle-notice")).toHaveCount(1, {
      timeout: 10000,
    });
  }
  await expect
    .poll(
      async () =>
        (await service.listParticipants(room)).filter(
          (p) => p.tracks.length >= 2,
        ).length,
      { timeout: 30000 },
    )
    .toBe(3);
  const notices = await history();
  expect(notices).toHaveLength(1);
  expect(notices[0].huddle).toBe(true);
  expect(notices[0].author.email).toBe("alice@example.test");
  console.log(
    "One huddle notice after three real LiveKit joins, with a single chime for each recipient.",
  );
  async function stats(page) {
    return page.evaluate(async () => {
      const result = [];
      for (const pc of window.__mediaConnections) {
        const values = await pc.getStats();
        values.forEach((s) => {
          if (s.type === "inbound-rtp" || s.type === "outbound-rtp")
            result.push({
              type: s.type,
              kind: s.kind,
              bytes: s.bytesReceived ?? s.bytesSent ?? 0,
              frames: s.framesDecoded ?? s.framesEncoded ?? 0,
            });
        });
      }
      return result;
    });
  }
  for (const page of pages)
    await expect
      .poll(
        async () => {
          const s = await stats(page);
          return ["audio", "video"].every(
            (kind) =>
              s.filter(
                (t) =>
                  t.type === "inbound-rtp" &&
                  t.kind === kind &&
                  t.bytes > 0 &&
                  (kind !== "video" || t.frames > 0),
              ).length >= 2 &&
              s.some(
                (t) =>
                  t.type === "outbound-rtp" && t.kind === kind && t.bytes > 0,
              ),
          );
        },
        { timeout: 30000 },
      )
      .toBe(true);
  // Exercise actual in-call mute/unmute controls, verified at the SFU rather than button state.
  const mic = pages[0].getByRole("button", { name: "Microphone", exact: true });
  const cam = pages[0].getByRole("button", { name: "Camera", exact: true });
  for (const [button, source] of [
    [mic, 2],
    [cam, 1],
  ]) {
    await button.click();
    await expect
      .poll(
        async () =>
          (await service.listParticipants(room))
            .find((p) => p.name === "Alice Media")
            ?.tracks.find((t) => t.source === source)?.muted,
        { timeout: 10000 },
      )
      .toBe(true);
    await button.click();
    await expect
      .poll(
        async () =>
          (await service.listParticipants(room))
            .find((p) => p.name === "Alice Media")
            ?.tracks.find((t) => t.source === source)?.muted,
        { timeout: 10000 },
      )
      .toBe(false);
  }
  const evidence = {
    muteUnmute: "microphone and camera verified at SFU",
    participants: (await service.listParticipants(room)).map((p) => ({
      name: p.name,
      tracks: p.tracks.map((t) => ({
        type: t.type,
        source: t.source,
        muted: t.muted,
      })),
    })),
    stats: await Promise.all(pages.map(stats)),
    screenShare: "not attempted",
    errors,
  };
  console.log("THREE-USER AUDIO/VIDEO:", JSON.stringify(evidence));
  const screenButton = pages[0].getByRole("button", { name: /share screen/i });
  console.log(
    "CALL CONTROLS:",
    await pages[0].locator(".lk-control-bar button").allTextContents(),
  );
  await expect(screenButton).toHaveCount(1);
  {
    await screenButton.click();
    await expect
      .poll(
        async () =>
          (await service.listParticipants(room)).some((p) =>
            p.tracks.some((t) => t.source === 3),
          ),
        { timeout: 20000 },
      )
      .toBe(true);
    evidence.screenShare = "published";
    await expect
      .poll(
        async () =>
          (await stats(pages[1])).filter(
            (t) =>
              t.type === "inbound-rtp" && t.kind === "video" && t.frames > 0,
          ).length,
        { timeout: 20000 },
      )
      .toBeGreaterThanOrEqual(3);
    evidence.screenShare = "published and remote decoded";
  }
  await pages[2]
    .getByRole("button", { name: "Leave huddle", exact: true })
    .click();
  await expect
    .poll(async () => (await service.listParticipants(room)).length, {
      timeout: 15000,
    })
    .toBe(2);
  if (errors.length) throw new Error(`Browser errors: ${errors.join("; ")}`);
  console.log(
    "PASS:",
    JSON.stringify({
      ...evidence,
      stats: await Promise.all(pages.slice(0, 2).map(stats)),
      leaveReducedParticipantsTo: 2,
    }),
  );
  await pages[1].getByRole("button", { name: "Leave", exact: true }).click();
  await expect
    .poll(async () => (await service.listParticipants(room)).length, {
      timeout: 15000,
    })
    .toBe(1);
  await expect(
    pages[1].getByRole("button", { name: "Join huddle", exact: true }),
  ).toBeVisible();
  console.log(
    "LiveKit built-in Leave disconnected and restored prejoin screen.",
  );
} catch (error) {
  if (containerStarted)
    console.error(
      execFileSync("docker", ["logs", "--tail", "30", name], {
        encoding: "utf8",
      }),
    );
  throw error;
} finally {
  await cleanup();
}
