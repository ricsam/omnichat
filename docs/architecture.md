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

Channels and DMs share conversation/message primitives. Membership gates history, posting, uploads/downloads, realtime events, and call tokens. Public channels are discoverable/joinable; private channels and DMs are member-scoped. SSE is notification transport, not a durable event log: clients refresh conversation/message state on reconnect. Replies reference a parent message, not a copy of the text. SQLite clears the parent reference on deletion. A reply posted in a thread is thread-only unless its sender also sends it to the conversation. It stays out of the history, unread and mention counts, typing indicator and room-wide alerts; only the thread's participants and the members it mentions are alerted. Clients reply in threads only, with no per-message quoting; a reply also sent to the conversation (or posted without `threadOnly`, as older clients do) appears in the history with its parent's preview and joins the thread of that parent. Updated previews and grouped reactions follow live changes even for replies to earlier history. Incoming sounds use only live message creation events, never history, edits, or reactions. Long-lived SSE requires proxy buffering disabled and suitable timeouts.

## Browser routes

React Router is the source of selection. `/` replaces itself with the first joined room (or a public preview); `/channels/:id` and `/dm/:id` select the exact conversation. Child paths are `/messages/:id`, `/threads/:id`, `/members`, `/details`, `/pins` and `/huddle`. Opening a huddle link only opens its device preview. Global routes are `/search?q=…&in=<optional room ID>`, `/saved`, `/settings`, `/settings/keyboard`, `/new/channel`, `/new/dm`, `/admin/people` and `/admin/authentication`. History state remembers the room behind a dialog, not authorization. A pasted or refreshed URL is always checked against the signed-in directory. Unavailable links are not silently replaced by another conversation. The requested view survives local login; for OIDC a short-lived tab-local return path is used if session storage is permitted.

## History, notifications and mobile clients

SQLite schema version 3 backfills the FTS5 index and thread roots in the startup transaction. Preserve space for the index and take a backup before upgrading. Version 4 adds the thread-only flag to replies; every reply posted before it stays in the history. Version 5 tracks huddles. Version 6 records which push registrations ring for huddles and their iOS VoIP tokens; existing registrations don't ring until the app registers again. Existing members start caught up; new memberships start at the current end. Read cursors are per membership and only advance. A historical window loaded around a search hit or unread marker does not append live creations across missing pages. The web client marks through the newest loaded message after reaching the end of the visible conversation. Saves and mute state belong to the account, while pins and thread counts are shared. Web text drafts stay on the device under separate account, conversation and thread keys.

Presence is ephemeral and tracks active event streams rather than recent message timestamps. The last stream closing marks a user offline. A typing event contains the account and conversation ID, never the draft. The receiver expires it in six seconds even if the sender disconnects. The membership check also applies to every FTS result, pin and saved message.

The native clients choose an HTTPS origin before signing in. The selected origin is the credential boundary; it is not supplied by a message, notification or redirect. The clients send the same cookie and exact `Origin` used by the browser API. They poll the history instead of using the event stream, show huddle notices with their live or ended state, and open threads in their own view, where replies stay in the thread unless the sender also sends them to the conversation. When enabled, the server sends generic alerts directly to the configured APNs/FCM project for that build. Token registration belongs to the current session, and session revocation removes it. No provider credential or central discovery service is needed to chat. See [mobile push](push.md).

## Browser and attachment design

Appearance (Light, Dark or System) is a per-browser preference, not part of the server identity. Settings is the only theme control. UI tokens, artwork, Lucide icons, DM Sans and IBM Plex Mono are shipped with the app. A user can select a built-in portrait or leave initials enabled. The server stores only the portrait index. Clients refresh the user directory on the existing change event.

Conversation details show up to six files from the current loaded messages, not a workspace-wide file index. Originals always download. Eligible new uploads get separately encoded WebP previews under the same authorization boundary. Unsupported or old files fall back to download cards. Back up the entire uploads directory, including previews. External Markdown images are not fetched. Optional GIPHY messages are separate: only an ID is stored, and signed-in browsers resolve it directly with GIPHY if the operator enabled that integration.

## Huddles and media boundary

The backend authorizes conversation membership and issues short-lived, room-scoped LiveKit access tokens. A configured `LIVEKIT_URL`, reachable from browsers and phones, is returned with the token; absent configuration leaves calls disabled. `LIVEKIT_INTERNAL_URL`, when used, is server-only control-plane configuration. LiveKit API keys/secrets remain on the backend, not in the Vite bundle or the apps. On connection the client asks Bun to verify the room and active participant through RoomService. That first verified connection starts a huddle and posts its notice; later joins and reconnects belong to the same live huddle, so they never duplicate it. The iOS and Android apps join with audio only, through CallKit on iOS and a foreground call service on Android; video and screen sharing stay in the browser. LiveKit identifies participants by account, so a person is in a huddle on one device at a time: joining on another device moves them there.

LiveKit is the source of truth for who is in a huddle. Bun asks RoomService again when a browser connects or reports leaving, and sweeps live huddles every 15 seconds, recording who joined, who is connected and who declined. A huddle ends when its room has stayed empty for a few seconds (so a reconnect doesn't split it) or LiveKit has closed the room, and the notice then shows how long it lasted and who took part. No LiveKit webhook is needed; without RoomService access, notices aren't posted and huddles aren't closed. A huddle's chat is the thread of its notice, sent as thread-only replies, so it is authorized and stored like any other message and stays readable after the huddle. LiveKit's data channel isn't used. A new huddle in a direct message rings the other members' open tabs and their phones that registered for rings until they join, decline, the huddle ends or 30 seconds pass; Join connects at once with devices off in a browser, and with the microphone on in the apps, like answering a phone call. The server remembers for 45 seconds whose phones each huddle rang, and sends them a stop push once they join or decline anywhere, or the huddle ends. This is in memory only: after a restart, phones ring until their 30 seconds are up.

LiveKit is a **separate, self-hosted SFU**. Browsers publish and subscribe to audio/video/screen tracks through LiveKit; Omnichat's Bun process and ingress do not relay RTP media. WSS signaling may traverse HTTPS ingress, but media requires explicitly reachable UDP/TCP addresses and TURN for restricted networks. This design is not end-to-end encrypted merely because transport encryption is used: treat the SFU as trusted infrastructure. The chart integrates credentials and URLs; operators deploy the official LiveKit server chart separately. See [deployment networking requirements](deployment.md#self-hosted-livekit-separate-official-chart-recommended).

## Operational limits

The initial system intentionally prioritizes a small, self-hosted deployment over high availability. SQLite/local uploads and in-process realtime delivery impose a single app replica; upgrades and offline consistent backups incur downtime. A retained PVC does not replace off-site backups. Back up application data and its encryption secret together, protect registry/cluster credentials, and validate restore procedures. `/api/health` probes application availability, not SFU media health, external OIDC authentication, or backup integrity.
