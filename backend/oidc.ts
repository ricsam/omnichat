import * as oidc from "openid-client";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Hono } from "hono";
import type { Config } from "./config";
import {
  type Store,
  type ProviderRow,
  type OidcTransactionRow,
  publicUser,
} from "./store";
import { json } from "./validation";
import {
  type AppEnv,
  createSession,
  decrypt,
  digest,
  encrypt,
  fail,
  oidcCookieName,
  opaque,
  rateLimit,
  RateLimiter,
  setOpaqueCookie,
} from "./security";

export function validateIssuer(issuer: string, config: Config): URL {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return fail(400, "Issuer must be a valid URL");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname.includes("/.well-known/") ||
    !["http:", "https:"].includes(url.protocol) ||
    (url.protocol !== "https:" && !config.allowInsecureOidc)
  ) {
    fail(
      400,
      "Issuer must be an HTTPS issuer URL, not a discovery document URL",
    );
  }
  return url;
}

export async function discoverProvider(
  provider: ProviderRow,
  config: Config,
): Promise<oidc.Configuration> {
  const issuer = validateIssuer(provider.issuer, config);
  const secret = decrypt(config, provider.client_secret);
  const discovered = await oidc.discovery(
    issuer,
    provider.client_id,
    { client_secret: secret },
    oidc.ClientSecretPost(secret),
    {
      timeout: 10,
      execute: [
        oidc.enableNonRepudiationChecks,
        ...(config.allowInsecureOidc ? [oidc.allowInsecureRequests] : []),
      ],
      // Do not follow discovery/token redirects, especially with client credentials.
      [oidc.customFetch]: async (input, init) => {
        const url = new URL(String(input));
        if (
          url.username ||
          url.password ||
          !["http:", "https:"].includes(url.protocol) ||
          (url.protocol !== "https:" && !config.allowInsecureOidc)
        )
          throw new Error("Unsafe OIDC endpoint");
        const response = await fetch(input, {
          ...init,
          body:
            init.body instanceof Uint8Array
              ? new Uint8Array(init.body)
              : init.body,
          redirect: "error",
        });
        if (
          Number(response.headers.get("content-length") ?? 0) >
          2 * 1024 * 1024
        )
          throw new Error("OIDC response too large");
        const reader = response.body?.getReader();
        if (!reader) return response;
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 2 * 1024 * 1024) {
              await reader.cancel();
              throw new Error("OIDC response too large");
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        return new Response(Buffer.concat(chunks, size), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      },
    },
  );
  const metadata = discovered.serverMetadata();
  if (metadata.issuer !== provider.issuer)
    throw new Error("OIDC issuer mismatch");
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.jwks_uri,
  ]) {
    if (typeof endpoint !== "string") throw new Error("Missing OIDC endpoint");
    const url = new URL(endpoint);
    if (
      url.username ||
      url.password ||
      url.hash ||
      !["https:", "http:"].includes(url.protocol) ||
      (url.protocol !== "https:" && !config.allowInsecureOidc)
    )
      throw new Error("Unsafe OIDC endpoint");
  }
  if (!metadata.response_types_supported?.includes("code"))
    throw new Error("Authorization code flow unsupported");
  if (
    metadata.code_challenge_methods_supported &&
    !metadata.code_challenge_methods_supported.includes("S256")
  )
    throw new Error("S256 PKCE unsupported");
  const methods = metadata.token_endpoint_auth_methods_supported;
  if (!methods || methods.includes("client_secret_basic")) {
    // OIDC defaults to HTTP Basic if methods are omitted.
    const basic = new oidc.Configuration(
      metadata,
      provider.client_id,
      { client_secret: secret },
      oidc.ClientSecretBasic(secret),
    );
    basic[oidc.customFetch] = discovered[oidc.customFetch]!;
    basic.timeout = 10;
    oidc.enableNonRepudiationChecks(basic);
    if (config.allowInsecureOidc) oidc.allowInsecureRequests(basic);
    return basic;
  }
  if (!methods.includes("client_secret_post"))
    throw new Error("Unsupported client authentication method");
  return discovered;
}

// Native apps prove possession independently of the server-to-IdP PKCE
// exchange. No caller-supplied redirect URI is ever accepted.
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const mobileStart = z
  .object({
    mobile: z.literal("1"),
    app_state: token,
    code_challenge: token,
    code_challenge_method: z.literal("S256"),
  })
  .strict();
const exchange = z
  .object({ code: token, verifier: token, state: token })
  .strict();

export function registerOidc(
  app: Hono<AppEnv>,
  config: Config,
  store: Store,
  limiter: RateLimiter,
) {
  app.get("/api/auth/oidc/:id/start", async (c) => {
    rateLimit(
      c,
      limiter,
      `oidc:${c.env?.remoteAddress ?? "unknown"}`,
      30,
      60_000,
    );
    const query = new URL(c.req.url).searchParams;
    const mobile = query.size
      ? mobileStart.safeParse(Object.fromEntries(query))
      : undefined;
    if (mobile && (!mobile.success || query.size !== 4))
      return fail(400, "Invalid mobile sign-in request");
    const provider = store.getProvider(c.req.param("id"));
    if (!provider?.enabled || !provider.test_succeeded)
      return fail(404, "Provider is unavailable");
    let client: oidc.Configuration;
    try {
      client = await discoverProvider(provider, config);
    } catch {
      return fail(
        503,
        "Provider is unavailable; use local login or contact an administrator",
      );
    }
    const current = store.getProvider(provider.id);
    if (!current?.enabled || current.revision !== provider.revision)
      return fail(503, "Provider configuration changed; try again");
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const browser = opaque();
    const redirectUri = `${config.appUrl}/api/auth/oidc/${provider.id}/callback`;
    const url = oidc.buildAuthorizationUrl(client, {
      redirect_uri: redirectUri,
      scope: "openid email profile",
      response_type: "code",
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    const oldBrowser = getCookie(c, oidcCookieName(config));
    if (oldBrowser)
      store.db
        .query("DELETE FROM oidc_transactions WHERE browser_hash=?")
        .run(digest(oldBrowser));
    store.prune();
    store.db
      .query(
        "INSERT INTO oidc_transactions(state_hash,browser_hash,provider_id,revision,encrypted,expires_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        digest(state),
        digest(browser),
        provider.id,
        provider.revision,
        encrypt(
          config,
          JSON.stringify({ state, nonce, verifier, mobile: mobile?.data }),
        ),
        Date.now() + 10 * 60_000,
      );
    setOpaqueCookie(c, config, oidcCookieName(config), browser, 600);
    return c.redirect(url.toString(), 302);
  });

  app.get("/api/auth/oidc/:id/callback", async (c) => {
    rateLimit(
      c,
      limiter,
      `oidc-callback:${c.env?.remoteAddress ?? "unknown"}`,
      30,
      60_000,
    );
    const state = c.req.query("state");
    const browser = getCookie(c, oidcCookieName(config));
    if (!state || state.length > 256 || !browser)
      return fail(400, "Invalid or expired sign-in request");
    const tx = store.db
      .query<OidcTransactionRow, [string]>(
        "SELECT * FROM oidc_transactions WHERE state_hash=?",
      )
      .get(digest(state));
    if (
      !tx ||
      tx.expires_at <= Date.now() ||
      tx.browser_hash !== digest(browser) ||
      tx.provider_id !== c.req.param("id")
    )
      return fail(400, "Invalid or expired sign-in request");
    // One use only, including failed token exchanges; clear browser state before the await.
    store.db
      .query("DELETE FROM oidc_transactions WHERE state_hash=?")
      .run(tx.state_hash);
    setOpaqueCookie(c, config, oidcCookieName(config), "", 0);
    const provider = store.getProvider(tx.provider_id);
    if (
      !provider?.enabled ||
      !provider.test_succeeded ||
      provider.revision !== tx.revision
    )
      return fail(400, "Provider configuration changed; sign in again");
    try {
      const {
        state: expectedState,
        nonce,
        verifier,
        mobile,
      } = JSON.parse(decrypt(config, tx.encrypted));
      const client = await discoverProvider(provider, config);
      // Trusted configured origin, never Host/X-Forwarded-Host from the request.
      const callback = new URL(
        `${config.appUrl}/api/auth/oidc/${provider.id}/callback`,
      );
      callback.search = new URL(c.req.url).search;
      const tokens = await oidc.authorizationCodeGrant(client, callback, {
        expectedState,
        expectedNonce: nonce,
        pkceCodeVerifier: verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (
        !claims ||
        typeof claims.sub !== "string" ||
        !claims.sub ||
        claims.sub.length > 1024 ||
        claims.iss !== provider.issuer
      )
        return fail(400, "Invalid identity response");
      const current = store.getProvider(provider.id);
      if (!current?.enabled || current.revision !== provider.revision)
        return fail(400, "Provider configuration changed; sign in again");
      const user = store.db.transaction(() => {
        const identity = store.db
          .query<{ user_id: string }, [string, string, string]>(
            "SELECT user_id FROM identities WHERE provider_id=? AND issuer=? AND subject=?",
          )
          .get(provider.id, claims.iss, claims.sub);
        if (identity) return store.getUser(identity.user_id);
        if (!provider.auto_provision)
          return fail(403, "This identity has not been provisioned");
        const email = z.string().email().max(254).safeParse(claims.email);
        if (!email.success || claims.email_verified !== true)
          return fail(403, "A verified email is required for provisioning");
        // Never link a provider identity to an existing account on matching email.
        if (store.getUserByEmail(email.data))
          return fail(
            403,
            "An account with this email exists; use its existing sign-in method",
          );
        const name =
          typeof claims.name === "string" && claims.name.trim()
            ? claims.name.trim().slice(0, 100)
            : email.data.split("@")[0]!;
        const created = store.createUser(email.data.toLowerCase(), name, null);
        // New accounts join the workspaces marked for them, as members.
        store.joinDefaultWorkspaces(created.id);
        store.db
          .query(
            "INSERT INTO identities(provider_id,issuer,subject,user_id) VALUES(?,?,?,?)",
          )
          .run(provider.id, claims.iss, claims.sub, created.id);
        return created;
      })();
      if (!user || user.disabled) return fail(403, "Account is disabled");
      if (mobile) {
        // Do not establish or rotate a browser session during native sign-in.
        // Only a short-lived, proof-bound code crosses the OS callback URL.
        const code = opaque();
        store.db
          .query(
            `INSERT INTO mobile_login_codes
          (code_hash,challenge,state_hash,user_id,provider_id,revision,expires_at)
          VALUES (?,?,?,?,?,?,?)`,
          )
          .run(
            digest(code),
            mobile.code_challenge,
            digest(mobile.app_state),
            user.id,
            provider.id,
            provider.revision,
            Math.min(tx.expires_at, Date.now() + 120_000),
          );
        const url = new URL("io.github.ricsam.omnichat://oauth/callback");
        url.searchParams.set("state", mobile.app_state);
        url.searchParams.set("code", code);
        url.searchParams.set("server", config.appUrl);
        return c.redirect(url.href, 302);
      }
      createSession(c, config, store, user.id);
      return c.redirect("/", 302);
    } catch (error) {
      // Neither provider error responses nor token/secret values may reach clients or logs.
      if (error instanceof HTTPException) throw error;
      return fail(
        400,
        "Sign-in failed; restart sign-in or contact an administrator",
      );
    }
  });

  app.post("/api/auth/oidc/mobile/exchange", async (c) => {
    rateLimit(
      c,
      limiter,
      `mobile-exchange:${c.env?.remoteAddress ?? "unknown"}`,
      60,
      60_000,
    );
    const { code, verifier, state } = await json(c, exchange);
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    // The conditional delete is the single-use boundary, even for concurrent
    // exchanges. An intercepted code alone cannot consume the legitimate grant.
    const grant = store.db
      .query<
        { user_id: string; provider_id: string; revision: number },
        [string, string, string, number]
      >(
        `
      DELETE FROM mobile_login_codes
      WHERE code_hash=? AND state_hash=? AND challenge=? AND expires_at>?
      RETURNING user_id,provider_id,revision
    `,
      )
      .get(digest(code), digest(state), challenge, Date.now());
    const provider = grant && store.getProvider(grant.provider_id);
    const user = grant && store.getUser(grant.user_id);
    if (
      !grant ||
      !provider?.enabled ||
      !provider.test_succeeded ||
      provider.revision !== grant.revision ||
      !user ||
      user.disabled
    )
      return fail(400, "Invalid or expired mobile sign-in");
    createSession(c, config, store, user.id);
    return c.json({ user: publicUser(user) });
  });
}
