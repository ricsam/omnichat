import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { getCookie } from "hono/cookie";
import type { Config } from "./config";
import { createStore, type Store, publicUser } from "./store";
import {
  type AppEnv,
  createSession,
  digest,
  fail,
  passwordHash,
  rateLimit,
  RateLimiter,
  sessionCookieName,
  sessionFromRequest,
  setOpaqueCookie,
} from "./security";
import { emailSchema, json, passwordSchema } from "./validation";
import { registerOidc } from "./oidc";
import { registerAdmin } from "./admin";
import { registerConversations } from "./conversations";
import { RealtimeHub } from "./events";
import { registerInbox } from "./inbox";
import { registerLibrary } from "./library";
import { registerThreads } from "./threads";
import { registerPush, pushCapabilities, stopRings } from "./push";
import { Huddles, registerHuddles } from "./huddles";
import { registerWorkspaces } from "./workspaces";
import { registerChannels } from "./channels";

export async function createApp(config: Config, existingStore?: Store) {
  const store = existingStore ?? (await createStore(config));
  const app = new Hono<AppEnv>();
  const hub = new RealtimeHub(store);
  // Phones stop ringing once someone answers, declines or the huddle ends.
  hub.observe((event) => stopRings(store, event));
  const huddles = new Huddles(config, store, hub);
  const limiter = new RateLimiter();
  // A real Argon2 hash avoids skipping costly verification for unknown accounts.
  const dummyHash = await passwordHash(crypto.randomUUID());
  const maintenance = setInterval(() => store.prune(), 60_000);
  maintenance.unref();

  app.onError((error, c) => {
    if (error instanceof HTTPException)
      return c.json({ error: error.message }, error.status);
    // Deliberately omit thrown provider/SQLite values, request bodies and headers from logs.
    console.error("Request failed", {
      method: c.req.method,
      kind: "internal_error",
    });
    return c.json({ error: "An internal error occurred" }, 500);
  });
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
    c.header(
      "Permissions-Policy",
      "camera=(self), microphone=(self), geolocation=()",
    );
    if (config.production)
      c.header(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains",
      );
  });
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
      c.req.header("Origin") !== config.appUrl
    )
      return fail(403, "Request origin is not allowed");
    if (
      c.req.header("Sec-Fetch-Site") === "cross-site" &&
      !c.req.path.match(/^\/api\/auth\/oidc\/[^/]+\/callback$/)
    )
      return fail(403, "Cross-site request is not allowed");
    const publicPath =
      [
        "/api/health",
        "/api/config",
        "/api/auth/login",
        "/api/auth/oidc/mobile/exchange",
      ].includes(c.req.path) ||
      /^\/api\/auth\/oidc\/[^/]+\/(start|callback)$/.test(c.req.path);
    if (!publicPath) {
      const authenticated = sessionFromRequest(c, config, store);
      if (!authenticated) return fail(401, "Authentication required");
      c.set("user", authenticated.user);
      c.set("session", authenticated.session);
      rateLimit(c, limiter, `api:${authenticated.user.id}`, 600, 60_000);
    }
    await next();
  });
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.get("/api/config", (c) =>
    c.json({
      name: config.name,
      maxUploadBytes: config.maxUploadBytes,
      callsEnabled: Boolean(config.livekit),
      mobileOidc: true,
      push: pushCapabilities(config),
      giphyEnabled: Boolean(config.giphyApiKey),
      providers: store
        .providers()
        .filter((p) => p.enabled && p.test_succeeded)
        .map((p) => ({ id: p.id, label: p.label })),
    }),
  );
  app.get("/api/giphy/config", (c) => {
    if (!config.giphyApiKey) return fail(503, "GIPHY is not configured");
    return c.json({ apiKey: config.giphyApiKey });
  });
  app.post("/api/auth/login", async (c) => {
    rateLimit(
      c,
      limiter,
      `login-ip:${c.env?.remoteAddress ?? "unknown"}`,
      30,
      60_000,
    );
    const input = await json(
      c,
      z
        .object({ email: emailSchema, password: z.string().min(1).max(1024) })
        .strict(),
    );
    rateLimit(c, limiter, `login-email:${digest(input.email)}`, 10, 5 * 60_000);
    const user = store.getUserByEmail(input.email);
    const hash = user?.password_hash ?? dummyHash;
    const valid = await Bun.password.verify(input.password, hash);
    const current = user ? store.getUser(user.id) : null;
    if (
      !valid ||
      !current ||
      current.disabled ||
      !current.password_hash ||
      current.password_hash !== hash
    )
      return fail(401, "Invalid email or password");
    createSession(c, config, store, current.id);
    return c.json({ user: publicUser(current) });
  });
  app.post("/api/auth/logout", (c) => {
    const token = getCookie(c, sessionCookieName(config));
    if (token) {
      store.db
        .query("DELETE FROM sessions WHERE token_hash=?")
        .run(digest(token));
      hub.revokeSession(digest(token));
    }
    setOpaqueCookie(c, config, sessionCookieName(config), "", 0);
    return c.json({ ok: true });
  });
  app.get("/api/me", (c) => c.json({ user: publicUser(c.get("user")) }));
  app.patch("/api/me/portrait", async (c) => {
    rateLimit(c, limiter, `portrait:${c.get("user").id}`, 20, 60_000);
    const { portrait } = await json(
      c,
      z.object({ portrait: z.int().min(1).max(6).nullable() }).strict(),
    );
    const current = sessionFromRequest(c, config, store);
    if (!current) return fail(401, "Authentication required");
    if (current.user.portrait !== portrait) {
      store.db
        .query("UPDATE users SET portrait=? WHERE id=?")
        .run(portrait, current.user.id);
      hub.emitToUsers(store.coworkerIds(current.user.id), {
        type: "conversations.changed",
      });
    }
    return c.json({ user: publicUser({ ...current.user, portrait }) });
  });
  app.post("/api/me/password", async (c) => {
    rateLimit(c, limiter, `password:${c.get("user").id}`, 5, 5 * 60_000);
    const input = await json(
      c,
      z
        .object({
          currentPassword: z.string().min(1).max(1024),
          password: passwordSchema,
        })
        .strict(),
    );
    const user = c.get("user");
    if (
      !user.password_hash ||
      !(await Bun.password.verify(input.currentPassword, user.password_hash))
    )
      return fail(400, "Current password is incorrect");
    const hash = await passwordHash(input.password);
    const current = store.getUser(user.id);
    if (
      !current ||
      current.disabled ||
      current.password_hash !== user.password_hash ||
      !sessionFromRequest(c, config, store)
    )
      return fail(401, "Sign in again before changing your password");
    store.db.transaction(() => {
      store.db
        .query("UPDATE users SET password_hash=? WHERE id=?")
        .run(hash, user.id);
      store.revokeSessions(user.id);
    })();
    hub.revoke(user.id);
    createSession(c, config, store, user.id);
    return c.json({ ok: true });
  });
  registerOidc(app, config, store, limiter);
  registerAdmin(app, config, store, hub, limiter);
  registerWorkspaces(app, store, hub, limiter);
  registerConversations(app, config, store, hub, limiter);
  registerChannels(app, store, hub, limiter);
  registerHuddles(app, config, store, huddles, limiter);
  registerInbox(app, store, hub, limiter);
  registerLibrary(app, store, hub, limiter);
  registerThreads(app, store);
  registerPush(app, config, store, limiter);
  app.get("/api/events", (c) =>
    hub.connect(c.get("session"), c.req.raw.signal),
  );
  app.all("/api/*", (c) => c.json({ error: "API route not found" }, 404));
  app.all("/api", (c) => c.json({ error: "API route not found" }, 404));

  const connectSources = ["'self'"];
  const imageSources = ["'self'", "data:", "blob:"];
  if (config.livekit) {
    const origin = new URL(config.livekit.url).origin;
    connectSources.push(origin, origin.replace(/^ws/, "http"));
  }
  if (config.giphyApiKey) {
    connectSources.push("https://api.giphy.com");
    for (const suffix of ["", "0", "1", "2", "3", "4"])
      imageSources.push(`https://media${suffix}.giphy.com`);
  }
  app.get("*", async (c) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.text("Not found", 404);
    }
    if (
      pathname.includes("\0") ||
      pathname.includes("\\") ||
      pathname.split("/").some((p) => p === ".." || p.startsWith("."))
    )
      return c.text("Not found", 404);
    const root = resolve(config.distDir);
    const requested = resolve(root, `.${pathname}`);
    if (requested !== root && !requested.startsWith(root + sep))
      return c.text("Not found", 404);
    const safeFile = async (
      path: string,
    ): Promise<ReturnType<typeof Bun.file> | null> => {
      try {
        const actualRoot = await realpath(root);
        const actual = await realpath(path);
        if (!actual.startsWith(actualRoot + sep)) return null;
        const file = Bun.file(actual);
        return (await file.exists()) && !(await file.stat()).isDirectory()
          ? file
          : null;
      } catch {
        return null;
      }
    };
    let file = await safeFile(requested);
    if (!file) {
      if (
        pathname.startsWith("/assets/") ||
        !c.req.header("accept")?.includes("text/html")
      )
        return c.text("Not found", 404);
      file = await safeFile(resolve(root, "index.html"));
    }
    if (!file) return c.text("Frontend is not built. Run bun run build.", 404);
    c.header(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src ${imageSources.join(" ")}; media-src 'self' blob:; font-src 'self' data:; connect-src ${connectSources.join(" ")}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    c.header(
      "Cache-Control",
      pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    );
    return c.newResponse(file, { headers: { "Content-Type": file.type } });
  });

  return {
    app,
    store,
    hub,
    huddles,
    config,
    fetch: app.fetch,
    close: () => {
      clearInterval(maintenance);
      huddles.close();
      hub.close();
      if (!existingStore) store.close();
    },
  };
}
