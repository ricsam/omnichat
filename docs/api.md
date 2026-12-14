# Initial API contract

Same-origin JSON API. Errors: `{error: string}` with appropriate HTTP status. Objects defined in `shared/types.ts`. Dates are ISO strings. All endpoints except health/config/login/OIDC require a session cookie. Mutating requests require an exact `Origin: APP_URL` (browser fetch supplies this). No public registration. No implicit email linking for OIDC.

- `GET /api/health` → `{ok:true}`
- `GET /api/config` → PublicConfig, including `giphyEnabled` (not the key)
- `GET /api/giphy/config` → `{apiKey:string}` for the signed-in browser; 503 if disabled. Use a dedicated **web** key, not a server secret.
- `POST /api/auth/login` `{email,password}` → `{user:User}`; HttpOnly SameSite=Lax session cookie
- `POST /api/auth/logout` → `{ok:true}`
- `GET /api/me` → `{user:User}` (401 when logged out). Every `User`, including a message author, has `portrait`: `null` for initials (the default) or a built-in portrait ID (integer 1–6).
- `PATCH /api/me/portrait` `{portrait:number|null}` → `{user:User}`; changes only the signed-in user's portrait. A change emits `conversations.changed` to refresh the directory.
- `POST /api/me/password` `{currentPassword,password}` → `{ok:true}`
- `GET /api/auth/oidc/:id/start` → redirect; callback `/api/auth/oidc/:id/callback`, successful login redirects to `/`
- `GET /api/users` → `{users:User[]}` enabled directory, no password data
- `GET /api/conversations` → `{conversations:Conversation[]}` public channels plus member private channels/DMs
- `POST /api/conversations` `{name,description?,private?:boolean,memberIds?:string[]}` → `{conversation}` (channel creator joins; private invited member IDs)
- `POST /api/dms` `{userIds:string[]}` → `{conversation}`; reuse exact membership; includes actor automatically; group DMs supported
- `POST /api/conversations/:id/join` → `{conversation}` public only
- `GET /api/conversations/:id/messages?before=<messageId>&limit=50` → `{messages:Message[],hasMore:boolean}` chronological page; member only
- `POST /api/conversations/:id/messages` `{markdown:string,attachmentIds?:string[],replyToId?:string,giphyId?:string}` → `{message}`. Supply text, an attachment, or one GIPHY ID (1–64 ASCII alphanumerics, only if configured). The reply target must exist in the same conversation. `Message.replyTo` is absent for ordinary messages, a current `{id,authorName,excerpt}` preview for replies, or `null` when the parent was deleted. Replies remain in chronological history.
- `PUT` / `DELETE /api/messages/:id/reactions` `{emoji:string}` → `{reactions:Reaction[]}`. Idempotently add/remove one Unicode emoji as the signed-in member. Up to 20 different reactions per user per message. Each group in `Message.reactions` is `{emoji,userIds}`. Changes emit `message.reactions` with `conversationId`, `messageId` and the current groups.
- `PATCH /api/messages/:id` `{markdown:string}` → `{message}` author only, except huddle notices. Does not change the GIF, attachments or reply target.
- `DELETE /api/messages/:id` → `{ok:true}` author or admin who is a member
- `POST /api/conversations/:id/uploads` multipart `file` → `{attachment:Attachment}`; member only
- `GET /api/files/:id` (`Attachment.url`) → original file download; always attachment disposition + nosniff
- `GET /api/files/:id/preview` (`Attachment.previewUrl`, optional) → inline `image/webp` or 404 if unavailable. Both file endpoints require authenticated membership. Until the attachment is posted, only its uploader can access it.
- `POST /api/conversations/:id/call` → `{token:string,url:string,room:string}`; member only. 503 if LiveKit not configured. Short-lived room-specific LiveKit token. Issuing a token does not post a message.
- `POST /api/conversations/:id/call/connected` → `{ok:true}` after the browser connects. Requires membership and an active participant matching the current user, verified through LiveKit RoomService. 409 while not active, 503 if unavailable. Posts one `message.created` with `huddle:true` per LiveKit room SID. Later joins and reconnects do not recreate the notice, even after deletion.
- `GET /api/events` SSE `data: <RealtimeEvent JSON>`; session-authenticated and membership-filtered; `ready` on connect; reconnect client must refresh messages/conversations
- `GET /api/admin/users` → `{users:User[]}`
- `POST /api/admin/users` `{email,name,password,role:'admin'|'member'}` → `{user}`
- `PATCH /api/admin/users/:id` `{name?,role?,disabled?,password?}` → `{user}`; protect last enabled admin, invalidate sessions on disable/password reset
- `GET /api/admin/oidc` → `{providers:OidcProvider[]}` never return client secrets
- `POST /api/admin/oidc` `{label,issuer,clientId,clientSecret,autoProvision:boolean}` → `{provider}` always disabled initially
- `PATCH /api/admin/oidc/:id` `{label?,issuer?,clientId?,clientSecret?,autoProvision?,enabled?}` → `{provider}`; configuration changes disable provider and invalidate successful test; enabling requires successful discovery test
- `POST /api/admin/oidc/:id/test` → `{ok:boolean,message:string}`; validate discovery + issuer, not end-to-end client credential authentication
- `DELETE /api/admin/oidc/:id` → `{ok:true}`

## Image previews

Use `Attachment.previewUrl` only when present, never infer eligibility from a name or `type`. `previewWidth` and `previewHeight` are the preview dimensions in pixels. Uploads that decode as PNG, JPEG or WebP, with no conflicting file type, may get a static WebP preview (up to 768 px per side and 512 KiB). Inputs are limited to 8 MiB, 8,192 px per side and 12,582,912 pixels for preview generation. The original upload limit still applies. Older uploads, unsupported or malformed inputs, and uploads when both decoder slots are busy remain download-only.

## Runtime contract

Bun serves API and `dist/` SPA on `PORT=3000` / `HOST=0.0.0.0`. `APP_URL` is the exact public origin (default localhost:3000 for development). Single-process Bun SQLite on `DATA_DIR=/data` in container, default `./.data`. SQLite plus local uploads share one PVC; single replica / Recreate required. Bootstrap on empty DB only from `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, optional `BOOTSTRAP_ADMIN_NAME`. `APP_SECRET` (minimum 32 characters) encrypts OIDC credentials at rest and must persist. Never generate a predictable production secret. `WORKSPACE_NAME` defaults Omnichat. `MAX_UPLOAD_BYTES` defaults 26214400. Calls are enabled only with `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` (`LIVEKIT_INTERNAL_URL` for server control-plane access if the public host isn't reachable from Bun). Set `GIPHY_API_KEY` to opt in to third-party GIFs. The browser requests G-rated results and re-resolves IDs directly with GIPHY when GIFs are visible. Omnichat stores IDs, not third-party URLs or GIF bytes.

Frontend Vite dev server proxies `/api` to `localhost:3000`; browser tests should use the built same-origin app. Bootstrap secrets are not a web setup API; local admin login remains available when OIDC is misconfigured. Production APP_URL and OIDC issuers require HTTPS. Development HTTP OIDC is allowed only by explicit `ALLOW_INSECURE_OIDC=true` outside production.
