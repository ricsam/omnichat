import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../../backend/config";
import { createApp } from "../../backend/app";

export const PASSWORD = "test-only-password-1234";
export type Runtime = Awaited<ReturnType<typeof createApp>>;
export async function fixture(overrides: Partial<Config> = {}) {
  // Each test owns one exact mkdtemp directory. The manifest records its identity;
  // cleanup never scans prefixes, touches other tests or removes shared resources.
  const dir = mkdtempSync(join(tmpdir(), "omnichat-backend-test-"));
  const owned = { run: crypto.randomUUID(), paths: [dir] };
  writeFileSync(join(dir, "owned-resources.json"), JSON.stringify(owned));
  const dist = join(dir, "dist");
  mkdirSync(dist);
  writeFileSync(
    join(dist, "index.html"),
    "<!doctype html><title>Omnichat test SPA</title>",
  );
  writeFileSync(join(dist, "asset.js"), "console.log('test');");
  const config = {
    ...loadConfig({
      NODE_ENV: "test",
      APP_URL: "http://localhost:3000",
      DATA_DIR: join(dir, "data"),
      DIST_DIR: dist,
      APP_SECRET: "test-only-secret-012345678901234567890",
      BOOTSTRAP_ADMIN_EMAIL: "admin@example.com",
      BOOTSTRAP_ADMIN_PASSWORD: PASSWORD,
    }),
    ...overrides,
  };
  let runtime: Runtime;
  try {
    runtime = await createApp(config);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const cleanup = () => {
    runtime.close();
    for (const path of owned.paths)
      rmSync(path, { recursive: true, force: true });
  };
  const admin = runtime.store.getUserByEmail("admin@example.com")!;
  return {
    runtime,
    config,
    dir,
    cleanup,
    admin,
    // The first workspace, which the bootstrap administrator owns and every
    // account the fixtures create joins.
    workspace: runtime.store.getWorkspace(
      runtime.store.workspaceMemberships(admin.id)[0]!.workspace_id,
    )!,
  };
}
export async function request(
  runtime: Runtime,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    origin?: string | null;
    headers?: Record<string, string>;
    remoteAddress?: string;
  } = {},
) {
  const method = options.method ?? "GET";
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set("Cookie", options.cookie);
  if (options.origin !== null)
    headers.set("Origin", options.origin ?? runtime.config.appUrl);
  let body: BodyInit | undefined;
  if (options.body instanceof FormData || typeof options.body === "string")
    body = options.body;
  else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers.set("Content-Type", "application/json");
  }
  return runtime.app.fetch(
    new Request(`${runtime.config.appUrl}${path}`, { method, headers, body }),
    { remoteAddress: options.remoteAddress ?? "127.0.0.1" },
  );
}
export async function login(
  runtime: Runtime,
  email = "admin@example.com",
  password = PASSWORD,
) {
  const response = await request(runtime, "/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  if (response.status !== 200)
    throw new Error(
      `Fixture login failed (${response.status}): ${await response.text()}`,
    );
  return response.headers.get("Set-Cookie")!.split(";")[0]!;
}
export async function user(
  runtime: Runtime,
  cookie: string,
  name: string,
  role: "member" | "admin" = "member",
) {
  const response = await request(runtime, "/api/admin/users", {
    method: "POST",
    cookie,
    body: { email: `${name}@example.com`, name, password: PASSWORD, role },
  });
  if (response.status !== 201)
    throw new Error(`Fixture create user failed: ${await response.text()}`);
  return (await response.json()).user as {
    id: string;
    email: string;
    name: string;
  };
}
// Channel names are unique in a workspace.
let channels = 0;
export async function channel(
  runtime: Runtime,
  cookie: string,
  options: {
    private?: boolean;
    memberIds?: string[];
    name?: string;
    workspaceId?: string;
  } = {},
) {
  const response = await request(runtime, "/api/conversations", {
    method: "POST",
    cookie,
    body: { name: `test-channel-${++channels}`, ...options },
  });
  if (response.status !== 201)
    throw new Error(`Fixture channel failed: ${await response.text()}`);
  return (await response.json()).conversation as {
    id: string;
    workspaceId: string;
    memberIds: string[];
    managerIds: string[];
    private: boolean;
  };
}
