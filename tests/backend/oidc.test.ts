import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  fixture,
  login,
  PASSWORD,
  request,
  user,
  type Runtime,
} from "./helpers";

function mockIssuer() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "test-key",
    alg: "RS256",
    use: "sig",
  };
  let issuer = "";
  let metadataIssuer: string | undefined;
  let nonce = "";
  let challenge = "";
  let code = "";
  let claims: Record<string, unknown> = {};
  let omitIdToken = false;
  let corruptSignature = false;
  let tokenRequests = 0;
  let verifiedPkce = false;
  let verifiedClient = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/.well-known/openid-configuration")
        return Response.json({
          issuer: metadataIssuer ?? issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      if (path === "/jwks") return Response.json({ keys: [jwk] });
      if (path === "/token") {
        tokenRequests++;
        const params = new URLSearchParams(await request.text());
        verifiedPkce =
          createHash("sha256")
            .update(params.get("code_verifier") ?? "")
            .digest("base64url") === challenge;
        const authorization = request.headers.get("authorization") ?? "";
        verifiedClient =
          authorization.startsWith("Basic ") &&
          decodeURIComponent(
            Buffer.from(authorization.slice(6), "base64").toString(),
          ) === "test-client:test-secret";
        if (
          !verifiedPkce ||
          !verifiedClient ||
          params.get("code") !== code ||
          params.get("grant_type") !== "authorization_code"
        )
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        const header = Buffer.from(
          JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }),
        ).toString("base64url");
        const payload = Buffer.from(
          JSON.stringify({
            iss: issuer,
            aud: "test-client",
            sub: "subject-alice",
            iat: now,
            exp: now + 300,
            nonce,
            email: "oidc-alice@example.com",
            email_verified: true,
            name: "OIDC Alice",
            ...claims,
          }),
        ).toString("base64url");
        const signingInput = `${header}.${payload}`;
        const signature = corruptSignature
          ? Buffer.alloc(256).toString("base64url")
          : sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString(
              "base64url",
            );
        return Response.json({
          access_token: "test-access-token",
          token_type: "Bearer",
          expires_in: 300,
          ...(!omitIdToken ? { id_token: `${signingInput}.${signature}` } : {}),
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  issuer = `http://127.0.0.1:${server.port}`;
  return {
    issuer,
    get tokenRequests() {
      return tokenRequests;
    },
    get verifiedPkce() {
      return verifiedPkce;
    },
    get verifiedClient() {
      return verifiedClient;
    },
    setMetadataIssuer(value?: string) {
      metadataIssuer = value;
    },
    issue(
      url: URL,
      overrides: Record<string, unknown> = {},
      options: { omitIdToken?: boolean; corruptSignature?: boolean } = {},
    ) {
      nonce = url.searchParams.get("nonce")!;
      challenge = url.searchParams.get("code_challenge")!;
      code = crypto.randomUUID();
      claims = overrides;
      omitIdToken = options.omitIdToken ?? false;
      corruptSignature = options.corruptSignature ?? false;
      return code;
    },
    close() {
      server.stop(true);
    },
  };
}
async function provider(runtime: Runtime, admin: string, issuer: string) {
  const response = await request(runtime, "/api/admin/oidc", {
    method: "POST",
    cookie: admin,
    body: {
      label: "Test OIDC",
      issuer,
      clientId: "test-client",
      clientSecret: "test-secret",
      autoProvision: true,
    },
  });
  expect(response.status).toBe(201);
  return (await response.json()).provider as {
    id: string;
    enabled: boolean;
    secretConfigured: boolean;
    testSucceeded: boolean;
  };
}
async function enable(runtime: Runtime, admin: string, id: string) {
  const testResult = await request(runtime, `/api/admin/oidc/${id}/test`, {
    method: "POST",
    cookie: admin,
  });
  expect(await testResult.json()).toMatchObject({ ok: true });
  const enabled = await request(runtime, `/api/admin/oidc/${id}`, {
    method: "PATCH",
    cookie: admin,
    body: { enabled: true },
  });
  expect(enabled.status).toBe(200);
}
async function start(runtime: Runtime, id: string) {
  const response = await request(runtime, `/api/auth/oidc/${id}/start`);
  expect(response.status).toBe(302);
  const url = new URL(response.headers.get("Location")!);
  const cookie = response.headers.get("Set-Cookie")!.split(";")[0]!;
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("nonce")).toBeTruthy();
  expect(url.searchParams.get("state")).toBeTruthy();
  return {
    url,
    cookie,
    callback: (code: string) =>
      `/api/auth/oidc/${id}/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(url.searchParams.get("state")!)}`,
  };
}

test("providers are encrypted, disabled on create/config edits, tested before enable, and issuer-checked", async () => {
  const mock = mockIssuer();
  const f = await fixture({ allowInsecureOidc: true });
  try {
    const admin = await login(f.runtime);
    const p = await provider(f.runtime, admin, mock.issuer);
    expect(p.enabled).toBe(false);
    expect(p.secretConfigured).toBe(true);
    expect(JSON.stringify(p)).not.toContain("test-secret");
    expect(f.runtime.store.getProvider(p.id)!.client_secret).not.toContain(
      "test-secret",
    );
    expect(
      (await request(f.runtime, `/api/auth/oidc/${p.id}/start`)).status,
    ).toBe(404);
    expect(
      (
        await request(f.runtime, `/api/admin/oidc/${p.id}`, {
          method: "PATCH",
          cookie: admin,
          body: { enabled: true },
        })
      ).status,
    ).toBe(409);
    mock.setMetadataIssuer(mock.issuer + "/wrong");
    const bad = await request(f.runtime, `/api/admin/oidc/${p.id}/test`, {
      method: "POST",
      cookie: admin,
    });
    expect((await bad.json()).ok).toBe(false);
    mock.setMetadataIssuer();
    await enable(f.runtime, admin, p.id);
    expect(
      (await (await request(f.runtime, "/api/config")).json()).providers,
    ).toHaveLength(1);
    const started = await start(f.runtime, p.id);
    const edit = await request(f.runtime, `/api/admin/oidc/${p.id}`, {
      method: "PATCH",
      cookie: admin,
      body: { clientId: "changed" },
    });
    expect((await edit.json()).provider).toMatchObject({
      enabled: false,
      testSucceeded: false,
      testedAt: null,
    });
    expect(
      (
        await request(f.runtime, started.callback("nope"), {
          cookie: started.cookie,
        })
      ).status,
    ).toBe(400);
    expect(
      (await (await request(f.runtime, "/api/config")).json()).providers,
    ).toHaveLength(0);
    const listing = await (
      await request(f.runtime, "/api/admin/oidc", { cookie: admin })
    ).text();
    expect(listing).not.toContain("test-secret");
    expect(
      (
        await request(f.runtime, `/api/admin/oidc/${p.id}`, {
          method: "DELETE",
          cookie: admin,
        })
      ).status,
    ).toBe(200);
  } finally {
    f.cleanup();
    mock.close();
  }
});

test("OIDC code flow uses PKCE/state/nonce, library signature checks, and stable subject identity without email linking", async () => {
  const mock = mockIssuer();
  const f = await fixture({ allowInsecureOidc: true });
  try {
    const admin = await login(f.runtime);
    const p = await provider(f.runtime, admin, mock.issuer);
    await enable(f.runtime, admin, p.id);
    const flow = await start(f.runtime, p.id);
    const code = mock.issue(flow.url);
    expect((await request(f.runtime, flow.callback(code))).status).toBe(400);
    const wrongBrowser = `${flow.cookie.split("=")[0]}=${"x".repeat(43)}`;
    expect(
      (await request(f.runtime, flow.callback(code), { cookie: wrongBrowser }))
        .status,
    ).toBe(400);
    expect(mock.tokenRequests).toBe(0);
    const callback = await request(f.runtime, flow.callback(code), {
      cookie: flow.cookie,
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/");
    expect(mock.verifiedClient).toBe(true);
    expect(mock.verifiedPkce).toBe(true);
    const newUser = f.runtime.store.getUserByEmail("oidc-alice@example.com")!;
    expect(newUser).toBeTruthy();
    expect(newUser.role).toBe("member");
    expect(newUser.password_hash).toBeNull();
    expect(
      (await request(f.runtime, flow.callback(code), { cookie: flow.cookie }))
        .status,
    ).toBe(400);
    expect(mock.tokenRequests).toBe(1);
    const repeated = await start(f.runtime, p.id);
    const repeatCallback = await request(
      f.runtime,
      repeated.callback(
        mock.issue(repeated.url, { email: "changed@example.com" }),
      ),
      { cookie: repeated.cookie },
    );
    expect(repeatCallback.status).toBe(302);
    expect(f.runtime.store.users()).toHaveLength(2);
    const collision = await start(f.runtime, p.id);
    const collisionResponse = await request(
      f.runtime,
      collision.callback(
        mock.issue(collision.url, {
          sub: "attacker",
          email: "admin@example.com",
        }),
      ),
      { cookie: collision.cookie },
    );
    expect(collisionResponse.status).toBe(403);
    expect(f.runtime.store.users()).toHaveLength(2);
    const unverified = await start(f.runtime, p.id);
    expect(
      (
        await request(
          f.runtime,
          unverified.callback(
            mock.issue(unverified.url, {
              sub: "unverified",
              email: "new@example.com",
              email_verified: false,
            }),
          ),
          { cookie: unverified.cookie },
        )
      ).status,
    ).toBe(403);
    await request(f.runtime, `/api/admin/users/${newUser.id}`, {
      method: "PATCH",
      cookie: admin,
      body: { disabled: true },
    });
    const disabled = await start(f.runtime, p.id);
    expect(
      (
        await request(f.runtime, disabled.callback(mock.issue(disabled.url)), {
          cookie: disabled.cookie,
        })
      ).status,
    ).toBe(403);
    // Local login remains usable independently of providers.
    expect(
      (
        await request(f.runtime, "/api/auth/login", {
          method: "POST",
          body: { email: "admin@example.com", password: PASSWORD },
        })
      ).status,
    ).toBe(200);
  } finally {
    f.cleanup();
    mock.close();
  }
});

test("OIDC rejects invalid issuer, audience, nonce, expiry, signature and missing ID token", async () => {
  const mock = mockIssuer();
  const f = await fixture({ allowInsecureOidc: true });
  try {
    const admin = await login(f.runtime);
    const p = await provider(f.runtime, admin, mock.issuer);
    await enable(f.runtime, admin, p.id);
    const cases = [
      { claims: { iss: "https://wrong.example.com" } },
      { claims: { aud: "other-client" } },
      { claims: { nonce: "wrong-nonce" } },
      { claims: { exp: 1 } },
      { options: { corruptSignature: true } },
      { options: { omitIdToken: true } },
    ];
    for (const item of cases) {
      const flow = await start(f.runtime, p.id);
      const response = await request(
        f.runtime,
        flow.callback(mock.issue(flow.url, item.claims, item.options)),
        { cookie: flow.cookie },
      );
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("test-secret");
    }
    expect(f.runtime.store.users()).toHaveLength(1);
    const flow = await start(f.runtime, p.id);
    const response = await request(
      f.runtime,
      flow.callback("code").replace(/state=[^&]+/, "state=wrong"),
      { cookie: flow.cookie },
    );
    expect(response.status).toBe(400);
    const expired = await start(f.runtime, p.id);
    f.runtime.store.db.query("UPDATE oidc_transactions SET expires_at=1").run();
    expect(
      (
        await request(f.runtime, expired.callback("code"), {
          cookie: expired.cookie,
        })
      ).status,
    ).toBe(400);
  } finally {
    f.cleanup();
    mock.close();
  }
});

test("HTTP OIDC requires explicit development opt-in; no auto provisioning when disabled", async () => {
  const mock = mockIssuer();
  const f = await fixture();
  try {
    const admin = await login(f.runtime);
    expect(
      (
        await request(f.runtime, "/api/admin/oidc", {
          method: "POST",
          cookie: admin,
          body: {
            label: "unsafe",
            issuer: mock.issuer,
            clientId: "test-client",
            clientSecret: "test-secret",
            autoProvision: false,
          },
        })
      ).status,
    ).toBe(400);
    f.config.allowInsecureOidc = true;
    const p = await provider(f.runtime, admin, mock.issuer);
    await request(f.runtime, `/api/admin/oidc/${p.id}`, {
      method: "PATCH",
      cookie: admin,
      body: { autoProvision: false },
    });
    await enable(f.runtime, admin, p.id);
    const flow = await start(f.runtime, p.id);
    expect(
      (
        await request(f.runtime, flow.callback(mock.issue(flow.url)), {
          cookie: flow.cookie,
        })
      ).status,
    ).toBe(403);
    expect(f.runtime.store.users()).toHaveLength(1);
  } finally {
    f.cleanup();
    mock.close();
  }
});
