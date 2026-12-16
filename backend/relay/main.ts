// Runs the push relay: bun backend/relay/main.ts (deploy/relay/README.md).
import { createRelay, relayOptions } from "./relay";

const options = relayOptions(process.env);
const relay = createRelay(options);
const port = Number(process.env.PORT ?? 3000);
const server = Bun.serve({
  hostname: process.env.HOST ?? "0.0.0.0",
  port,
  fetch: (request) => relay.fetch(request),
});
console.info(
  JSON.stringify({
    relay: "started",
    port: server.port,
    keys: options.keys.map((key) => key.id),
    ios: options.apns && {
      app: options.apns.topic,
      environment: options.apns.environment,
    },
    android: options.fcm && { app: options.fcm.packageName },
  }),
);
// Outcome counts only: never tokens, registrations or payloads.
setInterval(() => {
  if (Object.keys(relay.counts).length) {
    console.info(JSON.stringify({ relay: "outcomes", ...relay.counts }));
    for (const key of Object.keys(relay.counts)) delete relay.counts[key];
  }
}, 600_000).unref();
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    void server.stop().then(() => process.exit(0));
  });
