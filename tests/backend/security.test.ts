import { describe, expect, test } from "bun:test";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore } from "../../backend/store";
import { loadConfig } from "../../backend/config";
import { decrypt, digest, encrypt, RateLimiter } from "../../backend/security";
import { channel, fixture, login, PASSWORD, request, user } from "./helpers";

describe("configuration and credentials", () => {
  test("production rejects insecure and missing config; development key persists", async () => {
    const f = await fixture();
    try {
      const base = {
        NODE_ENV: "production",
        DATA_DIR: join(f.dir, "production"),
        APP_URL: "https://chat.example.com",
      };
      expect(() => loadConfig(base)).toThrow("APP_SECRET");
      expect(() => loadConfig({ ...base, APP_SECRET: "short" })).toThrow("32");
      expect(() =>
        loadConfig({ ...base, APP_URL: "http://chat.example.com" }),
      ).toThrow("HTTPS");
      expect(() =>
        loadConfig({ ...base, APP_URL: "https://chat.example.com/" }),
      ).toThrow("exact origin");
      expect(() =>
        loadConfig({ ...base, ALLOW_INSECURE_OIDC: "true" }),
      ).toThrow("Insecure OIDC");
      const a = loadConfig({ DATA_DIR: join(f.dir, "dev") });
      const b = loadConfig({ DATA_DIR: join(f.dir, "dev") });
      expect(a.secret.length).toBeGreaterThanOrEqual(32);
      expect(a.secret).toBe(b.secret);
      expect(a.allowInsecureOidc).toBe(false);
      expect(() =>
        loadConfig({
          ...base,
          APP_SECRET: f.config.secret,
          LIVEKIT_URL: "wss://call.example.com",
        }),
      ).toThrow("three LiveKit");
      expect(() =>
        loadConfig({ DATA_DIR: f.dir, MAX_UPLOAD_BYTES: "-1" }),
      ).toThrow("MAX_UPLOAD_BYTES");
    } finally {
      f.cleanup();
    }
  });
  test("bootstrap never resets an existing database and hashes passwords with Argon2id", async () => {
    const f = await fixture();
    try {
      expect(f.admin.password_hash).toStartWith("$argon2id$");
      const other = await createStore({
        ...f.config,
        bootstrap: {
          email: "other@example.com",
          name: "Other",
          password: PASSWORD,
        },
      });
      expect(other.users()).toHaveLength(1);
      expect(other.getUserByEmail("other@example.com")).toBeNull();
      other.close();
      expect(
        readFileSync(join(f.config.dataDir, "omnichat.sqlite")).includes(
          Buffer.from(PASSWORD),
        ),
      ).toBe(false);
      const secret = encrypt(f.config, "oidc-client-secret");
      expect(secret).not.toContain("oidc-client-secret");
      expect(decrypt(f.config, secret)).toBe("oidc-client-secret");
      expect(() =>
        decrypt({ ...f.config, secret: "different-secret" }, secret),
      ).toThrow();
      expect(() => decrypt(f.config, secret.slice(0, -5) + "xxxxx")).toThrow();
    } finally {
      f.cleanup();
    }
  });
});

describe("sessions and administrator safeguards", () => {
  test("all mutations require exact Origin; sessions are opaque, hashed, rotated, and revoked", async () => {
    const f = await fixture();
    try {
      for (const origin of [null, "http://evil.test", f.config.appUrl + "/"]) {
        const result = await request(f.runtime, "/api/auth/login", {
          method: "POST",
          origin,
          body: { email: f.admin.email, password: PASSWORD },
        });
        expect(result.status).toBe(403);
      }
      const result = await request(f.runtime, "/api/auth/login", {
        method: "POST",
        body: { email: f.admin.email, password: PASSWORD },
      });
      expect(result.status).toBe(200);
      const setCookie = result.headers.get("Set-Cookie")!;
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      const cookie = setCookie.split(";")[0]!;
      const raw = cookie.split("=")[1]!;
      const sessions = f.runtime.store.db
        .query<{ token_hash: string }, []>("SELECT token_hash FROM sessions")
        .all();
      expect(sessions[0]!.token_hash).toBe(digest(raw));
      expect(sessions[0]!.token_hash).not.toBe(raw);
      expect((await request(f.runtime, "/api/me")).status).toBe(401);
      expect((await request(f.runtime, "/api/me", { cookie })).status).toBe(
        200,
      );
      const changed = await request(f.runtime, "/api/me/password", {
        method: "POST",
        cookie,
        body: { currentPassword: PASSWORD, password: PASSWORD + "new" },
      });
      expect(changed.status).toBe(200);
      expect((await request(f.runtime, "/api/me", { cookie })).status).toBe(
        401,
      );
      const newCookie = changed.headers.get("Set-Cookie")!.split(";")[0]!;
      expect(newCookie).not.toBe(cookie);
      expect(
        (
          await request(f.runtime, "/api/auth/logout", {
            method: "POST",
            cookie: newCookie,
          })
        ).status,
      ).toBe(200);
      expect(
        (await request(f.runtime, "/api/me", { cookie: newCookie })).status,
      ).toBe(401);
    } finally {
      f.cleanup();
    }
  });
  test("production cookies have Secure and __Host prefix", async () => {
    const f = await fixture({
      production: true,
      appUrl: "https://chat.example.com",
    });
    try {
      const response = await request(f.runtime, "/api/auth/login", {
        method: "POST",
        body: { email: f.admin.email, password: PASSWORD },
      });
      expect(response.headers.get("Set-Cookie")).toContain(
        "__Host-omnichat_session=",
      );
      expect(response.headers.get("Set-Cookie")).toContain("Secure");
      expect(response.headers.get("Strict-Transport-Security")).toContain(
        "max-age",
      );
    } finally {
      f.cleanup();
    }
  });
  test("last enabled administrator survives demotion and disable; resets invalidate sessions", async () => {
    const f = await fixture();
    try {
      const admin = await login(f.runtime);
      for (const body of [{ role: "member" }, { disabled: true }]) {
        expect(
          (
            await request(f.runtime, `/api/admin/users/${f.admin.id}`, {
              method: "PATCH",
              cookie: admin,
              body,
            })
          ).status,
        ).toBe(409);
      }
      const member = await user(f.runtime, admin, "member");
      const cookie = await login(f.runtime, member.email);
      expect(
        (await request(f.runtime, "/api/admin/users", { cookie })).status,
      ).toBe(403);
      const reset = await request(f.runtime, `/api/admin/users/${member.id}`, {
        method: "PATCH",
        cookie: admin,
        body: { password: PASSWORD + "reset" },
      });
      expect(reset.status).toBe(200);
      expect((await request(f.runtime, "/api/me", { cookie })).status).toBe(
        401,
      );
      const resetCookie = await login(
        f.runtime,
        member.email,
        PASSWORD + "reset",
      );
      await request(f.runtime, `/api/admin/users/${member.id}`, {
        method: "PATCH",
        cookie: admin,
        body: { disabled: true },
      });
      expect(
        (await request(f.runtime, "/api/me", { cookie: resetCookie })).status,
      ).toBe(401);
      expect(
        (
          await request(f.runtime, "/api/auth/login", {
            method: "POST",
            body: { email: member.email, password: PASSWORD + "reset" },
          })
        ).status,
      ).toBe(401);
      const directory = await (
        await request(f.runtime, "/api/users", { cookie: admin })
      ).json();
      expect(
        directory.users.some((u: { id: string }) => u.id === member.id),
      ).toBe(false);
      expect(JSON.stringify(directory)).not.toContain("password_hash");
    } finally {
      f.cleanup();
    }
  });
  test("unknown and incorrect credentials share response; per-account limit resists forwarded IP spoofing", async () => {
    const f = await fixture();
    try {
      const known = await request(f.runtime, "/api/auth/login", {
        method: "POST",
        body: { email: f.admin.email, password: "bad" },
      });
      const unknown = await request(f.runtime, "/api/auth/login", {
        method: "POST",
        body: { email: "unknown@example.com", password: "bad" },
      });
      expect(known.status).toBe(401);
      expect(await known.json()).toEqual(await unknown.json());
      let final!: Response;
      for (let n = 0; n < 10; n++)
        final = await request(f.runtime, "/api/auth/login", {
          method: "POST",
          headers: { "X-Forwarded-For": `198.51.100.${n}` },
          body: { email: "unknown@example.com", password: "bad" },
        });
      expect(final.status).toBe(429);
      expect(final.headers.get("Retry-After")).toBeTruthy();
      const limiter = new RateLimiter();
      expect(limiter.take("key", 1, 60_000)).toBe(true);
      expect(limiter.take("key", 1, 60_000)).toBe(false);
    } finally {
      f.cleanup();
    }
  });
});

describe("SPA serving", () => {
  test("SPA fallback never exposes dotfiles, absent API routes or symlinks outside dist", async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.dir, "private.txt"), "secret test data");
      symlinkSync(
        join(f.dir, "private.txt"),
        join(f.config.distDir, "leak.txt"),
      );
      const root = await request(f.runtime, "/nested/route", {
        headers: { accept: "text/html" },
      });
      expect(root.status).toBe(200);
      expect(await root.text()).toContain("Omnichat test SPA");
      expect(root.headers.get("Content-Security-Policy")).toContain(
        "frame-ancestors 'none'",
      );
      for (const path of [
        "/leak.txt",
        "/.env",
        "/%2eenv",
        "/assets/not-there.js",
      ])
        expect((await request(f.runtime, path)).status).toBe(404);
      const api = await request(f.runtime, "/api/unknown", {
        cookie: await login(f.runtime),
        headers: { accept: "text/html" },
      });
      expect(api.status).toBe(404);
      expect(api.headers.get("Content-Type")).toContain("application/json");
      expect((await request(f.runtime, "/api/health")).status).toBe(200);
    } finally {
      f.cleanup();
    }
  });
});
