# Architecture

Omnichat is a same-origin collaboration application: a React/Vite SPA and a Bun HTTP backend share one public origin. The backend serves the built `dist/` directory, JSON API, authenticated downloads, and a session-authenticated SSE event stream. The TypeScript wire contract is in [`shared/types.ts`](../shared/types.ts), with routes/runtime configuration in [`docs/api.md`](api.md).

```text
Browser ── HTTPS ── ingress / reverse proxy ── Bun :3000
   │                                             │
   │                                  SQLite + uploads (/data)
   │                                             │
   │                                 external OIDC providers
   │
   └── WSS signaling + WebRTC media ── self-hosted LiveKit SFU
                                      └── TURN relay when needed
```

## Application state and access

SQLite and local upload files form one persistence boundary. Run exactly one application process/replica with exclusive write ownership. The Helm chart uses a retained PVC and `Recreate`, not rolling overlap or autoscaling. The Docker image runs as non-root UID/GID 1000. `/tmp` is ephemeral; `/data` must persist. Horizontal scaling would require deliberate changes to database, file storage, and realtime event distribution, not just changing replica count.

Session cookies are HttpOnly and SameSite=Lax. Mutations require the exact configured origin; deploy the UI and API together and set `APP_URL` to the public HTTPS origin. There is no public registration. An environment-provisioned bootstrap administrator initializes an empty database; administrators manage users afterward. Local login remains the recovery path when OIDC is broken.

OIDC configurations are administrator-managed; client secrets are encrypted at rest using persistent `APP_SECRET`, never returned by the API. Configuration changes require discovery retesting before activation; discovery success is not an end-to-end credential/login test. OIDC identity linking must be explicit rather than inferred from matching email addresses. Production requires secure OIDC issuers.

Channels and DMs share conversation/message primitives. Membership gates history, posting, uploads/downloads, realtime events, and call tokens. Public channels are discoverable/joinable; private channels and DMs are member-scoped. SSE is notification transport, not a durable event log: clients refresh conversation/message state on reconnect. Replies reference a parent message, not a copy of the text. SQLite clears the parent reference on deletion. Updated previews and grouped reactions follow live changes even for replies to earlier history. Incoming sounds use only live message creation events, never history, edits, or reactions. Long-lived SSE requires proxy buffering disabled and suitable timeouts.

## Browser and attachment design

Appearance (Light, Dark or System) is a per-browser preference, not part of the server identity. Settings is the only theme control. UI tokens, artwork, Lucide icons, DM Sans and IBM Plex Mono are shipped with the app. A user can select a built-in portrait or leave initials enabled. The server stores only the portrait index. Clients refresh the user directory on the existing change event.

Conversation details show up to six files from the current loaded messages, not a workspace-wide file index. Originals always download. Eligible new uploads get separately encoded WebP previews under the same authorization boundary. Unsupported or old files fall back to download cards. Back up the entire uploads directory, including previews. External Markdown images are not fetched. Optional GIPHY messages are separate: only an ID is stored, and signed-in browsers resolve it directly with GIPHY if the operator enabled that integration.

## Huddles and media boundary

The backend authorizes conversation membership and issues short-lived, room-scoped LiveKit access tokens. A configured browser-reachable `LIVEKIT_URL` is returned with the token; absent configuration leaves calls disabled. `LIVEKIT_INTERNAL_URL`, when used, is server-only control-plane configuration. LiveKit API keys/secrets remain on the backend, not in the Vite bundle. On connection the browser asks Bun to verify the room and active participant through RoomService. The persisted LiveKit room SID prevents duplicate chat notices when others join or a participant reconnects.

LiveKit is a **separate, self-hosted SFU**. Browsers publish and subscribe to audio/video/screen tracks through LiveKit; Omnichat's Bun process and ingress do not relay RTP media. WSS signaling may traverse HTTPS ingress, but media requires explicitly reachable UDP/TCP addresses and TURN for restricted networks. This design is not end-to-end encrypted merely because transport encryption is used: treat the SFU as trusted infrastructure. The chart integrates credentials and URLs; operators deploy the official LiveKit server chart separately. See [deployment networking requirements](deployment.md#self-hosted-livekit-separate-official-chart-recommended).

## Operational limits

The initial system intentionally prioritizes a small, self-hosted deployment over high availability. SQLite/local uploads and in-process realtime delivery impose a single app replica; upgrades and offline consistent backups incur downtime. A retained PVC does not replace off-site backups. Back up application data and its encryption secret together, protect registry/cluster credentials, and validate restore procedures. `/api/health` probes application availability, not SFU media health, external OIDC authentication, or backup integrity.
