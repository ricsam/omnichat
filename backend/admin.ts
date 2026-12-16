import { z } from "zod";
import type { Hono } from "hono";
import type { User } from "../shared/types";
import type { Config } from "./config";
import {
  type Store,
  type UserRow,
  id,
  nowIso,
  publicProvider,
  publicUser,
} from "./store";
import {
  type AppEnv,
  encrypt,
  fail,
  passwordHash,
  rateLimit,
  RateLimiter,
} from "./security";
import {
  emailSchema,
  idSchema,
  json,
  nameSchema,
  passwordSchema,
  roleSchema,
} from "./validation";
import { discoverProvider, validateIssuer } from "./oidc";
import type { RealtimeHub } from "./events";

const providerSchema = z
  .object({
    label: nameSchema,
    issuer: z.string().min(1).max(2048),
    clientId: z.string().trim().min(1).max(1024),
    clientSecret: z.string().min(1).max(8192),
    autoProvision: z.boolean(),
  })
  .strict();
const providerPatchSchema = providerSchema
  .partial()
  .extend({ enabled: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0);

export function registerAdmin(
  app: Hono<AppEnv>,
  config: Config,
  store: Store,
  hub: RealtimeHub,
  limiter: RateLimiter,
) {
  app.use("/api/admin/*", async (c, next) => {
    if (c.get("user").role !== "admin")
      return fail(403, "Administrator access required");
    rateLimit(c, limiter, `admin:${c.get("user").id}`, 120, 60_000);
    await next();
  });
  const requireStillAdmin = (userId: string) => {
    const u = store.getUser(userId);
    if (!u || u.disabled || u.role !== "admin")
      return fail(403, "Administrator access required");
  };
  // Every account with all its workspace roles.
  const account = (user: UserRow): User => ({
    ...publicUser(user),
    workspaces: Object.fromEntries(
      store.workspaceMemberships(user.id).map((m) => [m.workspace_id, m.role]),
    ),
  });
  app.get("/api/admin/users", (c) =>
    c.json({ users: store.users().map(account) }),
  );
  app.post("/api/admin/users", async (c) => {
    const input = await json(
      c,
      z
        .object({
          email: emailSchema,
          name: nameSchema,
          password: passwordSchema,
          role: roleSchema,
          // Without workspaces, the account joins the default ones.
          workspaceIds: z.array(idSchema).max(100).optional(),
        })
        .strict(),
    );
    if (store.getUserByEmail(input.email))
      return fail(409, "Email already exists");
    const hash = await passwordHash(input.password);
    const user = store.db.transaction(() => {
      requireStillAdmin(c.get("user").id);
      if (store.getUserByEmail(input.email))
        return fail(409, "Email already exists");
      const workspaceIds = [...new Set(input.workspaceIds ?? [])];
      if (workspaceIds.some((id) => !store.getWorkspace(id)))
        return fail(400, "One or more workspaces are unavailable");
      const created = store.createUser(
        input.email,
        input.name,
        hash,
        input.role,
      );
      if (input.workspaceIds === undefined)
        store.joinDefaultWorkspaces(created.id);
      else
        for (const workspaceId of workspaceIds)
          store.addWorkspaceMember(workspaceId, created.id, "member");
      return created;
    })();
    hub.emitToUsers(store.coworkerIds(user.id), {
      type: "conversations.changed",
    });
    return c.json({ user: account(user) }, 201);
  });
  app.patch("/api/admin/users/:id", async (c) => {
    const input = await json(
      c,
      z
        .object({
          name: nameSchema.optional(),
          role: roleSchema.optional(),
          disabled: z.boolean().optional(),
          password: passwordSchema.optional(),
        })
        .strict()
        .refine((v) => Object.keys(v).length > 0),
    );
    const userId = c.req.param("id");
    if (!store.getUser(userId)) return fail(404, "User not found");
    const hash = input.password
      ? await passwordHash(input.password)
      : undefined;
    const updated = store.db.transaction(() => {
      requireStillAdmin(c.get("user").id);
      const user = store.getUser(userId)!;
      const role = input.role ?? user.role;
      const disabled =
        input.disabled === undefined ? user.disabled : Number(input.disabled);
      if (
        user.role === "admin" &&
        !user.disabled &&
        (role !== "admin" || disabled)
      ) {
        const count = store.db
          .query<{ n: number }, []>(
            "SELECT COUNT(*) AS n FROM users WHERE role='admin' AND disabled=0",
          )
          .get()!.n;
        if (count <= 1)
          return fail(
            409,
            "Cannot disable or demote the last enabled administrator",
          );
      }
      store.db
        .query(
          "UPDATE users SET name=?,role=?,disabled=?,password_hash=? WHERE id=?",
        )
        .run(
          input.name ?? user.name,
          role,
          disabled,
          hash ?? user.password_hash,
          userId,
        );
      if (input.disabled === true || hash !== undefined)
        store.revokeSessions(userId);
      return store.getUser(userId)!;
    })();
    if (input.disabled === true || hash !== undefined) hub.revoke(userId);
    // Names and suspensions change everyone's directory.
    hub.emitToUsers(store.coworkerIds(userId), {
      type: "conversations.changed",
    });
    return c.json({ user: account(updated) });
  });
  app.get("/api/admin/oidc", (c) =>
    c.json({ providers: store.providers().map(publicProvider) }),
  );
  app.post("/api/admin/oidc", async (c) => {
    const input = await json(c, providerSchema);
    validateIssuer(input.issuer, config);
    const providerId = id();
    store.db
      .query(
        "INSERT INTO providers(id,label,issuer,client_id,client_secret,auto_provision) VALUES(?,?,?,?,?,?)",
      )
      .run(
        providerId,
        input.label,
        input.issuer,
        input.clientId,
        encrypt(config, input.clientSecret),
        Number(input.autoProvision),
      );
    return c.json(
      { provider: publicProvider(store.getProvider(providerId)!) },
      201,
    );
  });
  app.patch("/api/admin/oidc/:id", async (c) => {
    const input = await json(c, providerPatchSchema);
    const provider = store.getProvider(c.req.param("id"));
    if (!provider) return fail(404, "Provider not found");
    if (input.issuer) validateIssuer(input.issuer, config);
    const configChanged =
      input.issuer !== undefined ||
      input.clientId !== undefined ||
      input.clientSecret !== undefined ||
      input.autoProvision !== undefined;
    if (input.enabled === true && (configChanged || !provider.test_succeeded))
      return fail(
        409,
        "Save configuration, test discovery successfully, then enable",
      );
    const enabled = configChanged
      ? 0
      : input.enabled === undefined
        ? provider.enabled
        : Number(input.enabled);
    // Disabling invalidates pending login transactions too; labels alone do not alter identity settings.
    const revisionChanged = configChanged || enabled !== provider.enabled;
    store.db.transaction(() => {
      store.db
        .query(
          "UPDATE providers SET label=?,issuer=?,client_id=?,client_secret=?,auto_provision=?,enabled=?,tested_at=?,test_succeeded=?,revision=? WHERE id=?",
        )
        .run(
          input.label ?? provider.label,
          input.issuer ?? provider.issuer,
          input.clientId ?? provider.client_id,
          input.clientSecret
            ? encrypt(config, input.clientSecret)
            : provider.client_secret,
          input.autoProvision === undefined
            ? provider.auto_provision
            : Number(input.autoProvision),
          enabled,
          configChanged ? null : provider.tested_at,
          configChanged ? 0 : provider.test_succeeded,
          provider.revision + Number(revisionChanged),
          provider.id,
        );
      if (revisionChanged)
        store.db
          .query("DELETE FROM oidc_transactions WHERE provider_id=?")
          .run(provider.id);
    })();
    return c.json({
      provider: publicProvider(store.getProvider(provider.id)!),
    });
  });
  app.post("/api/admin/oidc/:id/test", async (c) => {
    rateLimit(c, limiter, `oidc-test:${c.get("user").id}`, 10, 60_000);
    const provider = store.getProvider(c.req.param("id"));
    if (!provider) return fail(404, "Provider not found");
    let ok = false;
    try {
      await discoverProvider(provider, config);
      ok = true;
    } catch {
      /* never expose provider diagnostics that may contain secrets */
    }
    requireStillAdmin(c.get("user").id);
    const current = store.getProvider(provider.id);
    if (!current || current.revision !== provider.revision)
      return fail(
        409,
        "Provider changed during test; test the saved configuration again",
      );
    store.db
      .query(
        "UPDATE providers SET tested_at=?,test_succeeded=?,enabled=? WHERE id=?",
      )
      .run(nowIso(), Number(ok), ok ? current.enabled : 0, provider.id);
    if (!ok)
      store.db
        .query("DELETE FROM oidc_transactions WHERE provider_id=?")
        .run(provider.id);
    return c.json({
      ok,
      message: ok
        ? "Discovery, issuer, endpoints and authorization-code support verified. Client credentials have not been authenticated."
        : "Discovery test failed. Check issuer, HTTPS, network access and authorization-code support.",
    });
  });
  app.delete("/api/admin/oidc/:id", (c) => {
    if (!store.getProvider(c.req.param("id")))
      return fail(404, "Provider not found");
    store.db.query("DELETE FROM providers WHERE id=?").run(c.req.param("id"));
    return c.json({ ok: true });
  });
}
