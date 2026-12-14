import { expect, test } from "bun:test";
import { loadConfig } from "../../backend/config";
import { fixture, login, request, user } from "./helpers";

const apiKey = "test-only-giphy-key";

test("GIPHY is opt-in and does not widen the default CSP", async () => {
  const f = await fixture();
  try {
    const env = { DATA_DIR: f.dir, APP_SECRET: f.config.secret };
    expect(f.config.giphyApiKey).toBeUndefined();
    expect(
      loadConfig({ ...env, GIPHY_API_KEY: "  " }).giphyApiKey,
    ).toBeUndefined();
    expect(
      loadConfig({ ...env, GIPHY_API_KEY: ` ${apiKey}\n` }).giphyApiKey,
    ).toBe(apiKey);
    const config = await request(f.runtime, "/api/config");
    expect((await config.json()).giphyEnabled).toBe(false);
    const page = await request(f.runtime, "/index.html");
    expect(page.headers.get("Content-Security-Policy")).not.toContain(
      "giphy.com",
    );
    const disabled = await request(f.runtime, "/api/giphy/config", {
      cookie: await login(f.runtime),
    });
    expect(disabled.status).toBe(503);
  } finally {
    f.cleanup();
  }
});

test("only signed-in users can read the GIPHY browser key", async () => {
  const f = await fixture({ giphyApiKey: apiKey });
  try {
    const config = await (await request(f.runtime, "/api/config")).json();
    expect(config.giphyEnabled).toBe(true);
    expect(JSON.stringify(config)).not.toContain(apiKey);
    const path = "/api/giphy/config";
    expect((await request(f.runtime, path)).status).toBe(401);
    const member = await user(f.runtime, await login(f.runtime), "viewer");
    const cookie = await login(f.runtime, member.email);
    const result = await request(f.runtime, path, { cookie });
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({ apiKey });
    const crossSite = await request(f.runtime, path, {
      cookie,
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
  } finally {
    f.cleanup();
  }
});

test("GIPHY adds only its API and exact image hosts alongside LiveKit", async () => {
  const f = await fixture({
    giphyApiKey: apiKey,
    livekit: {
      url: "wss://calls.example.test",
      apiKey: "test",
      apiSecret: "test",
    },
  });
  try {
    const page = await request(f.runtime, "/index.html");
    const csp = page.headers.get("Content-Security-Policy")!;
    expect(
      csp.split("; ").filter((rule) => rule.includes("giphy.com")),
    ).toEqual([
      "img-src 'self' data: blob: https://media.giphy.com https://media0.giphy.com https://media1.giphy.com https://media2.giphy.com https://media3.giphy.com https://media4.giphy.com",
      "connect-src 'self' wss://calls.example.test https://calls.example.test https://api.giphy.com",
    ]);
    expect(csp).not.toContain(apiKey);
  } finally {
    f.cleanup();
  }
});
