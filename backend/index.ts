import { createApp } from "./app";
import { loadConfig } from "./config";

export { createApp } from "./app";
export { loadConfig } from "./config";
export { Store, createStore } from "./store";

if (import.meta.main) {
  try {
    const config = loadConfig();
    const runtime = await createApp(config);
    const server = Bun.serve({
      hostname: config.host,
      port: config.port,
      maxRequestBodySize: config.maxUploadBytes + 64 * 1024,
      idleTimeout: 30,
      fetch: (request, server) =>
        runtime.app.fetch(request, {
          remoteAddress: server.requestIP(request)?.address,
        }),
      error: () => Response.json({ error: "Request failed" }, { status: 500 }),
    });
    console.info(`Omnichat listening on ${config.host}:${config.port}`);
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      runtime.hub.close();
      await server.stop(true);
      runtime.close();
      process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  } catch {
    // Configuration and provider errors can contain credentials: keep startup output generic.
    console.error(
      "Omnichat startup failed. Check configuration, bootstrap credentials, and data directory permissions.",
    );
    process.exitCode = 1;
  }
}
