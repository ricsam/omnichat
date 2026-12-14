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
- `GET /api/conversations` → `{conversations:Conversation[]}` public channels plus member private channels/DMs. Joined rows include account-specific `unreadCount`, `mentionCount`, `firstUnreadId?` and `muted`. Unjoined previews have no activity information.
- `PUT /api/conversations/:id/read` `{messageId}` → `{ok:true}`. Advance the account's read cursor through an existing message in this conversation. Older cursors never rewind it. Only incoming messages count. Joining and upgrading start at the existing end of history.
- `PUT /api/conversations/:id/mute` `{muted:boolean}` → `{ok:true}`. `GET /api/me/notifications` → `{dndUntil:string|null}`; `PUT /api/me/notifications` accepts and returns that shape. Use an ISO datetime with timezone, or `null` to resume. Muting and Do Not Disturb suppress sounds and remote alerts, not unread markers or history.
- `GET /api/presence` → `{userIds:string[]}` users with live event streams. `PUT /api/conversations/:id/typing` `{typing:boolean}` → `{ok:true}`, members only. Send while editing at most every 3 seconds, send `false` on stop and expire stale signals after 6 seconds. No draft text is transmitted.
- `PUT` / `DELETE /api/push/device` `{platform:'ios'|'android',token:string}` → `{ok:true}`. `GET /api/config` advertises `push:{ios:boolean,android:boolean}`. Use only after opt-in. See [push delivery](push.md).
- `POST /api/conversations` `{name,description?,private?:boolean,memberIds?:string[]}` → `{conversation}` (channel creator joins; private invited member IDs)
- `POST /api/dms` `{userIds:string[]}` → `{conversation}`; reuse exact membership; includes actor automatically; group DMs supported
- `POST /api/conversations/:id/join` → `{conversation}` public only
- `GET /api/conversations/:id/messages?before=<messageId>&limit=50` → `{messages:Message[],hasMore:boolean,hasNewer:boolean}` chronological page; member only. Mutually exclusive cursors: `before` (earlier), `after` (later), `around` (include target in context). `hasMore` means there is earlier history; `hasNewer` means there are later messages. Limits are 1–100.
- `GET /api/messages/:id/thread?after=<replyId>&limit=50` → `{root:Message,messages:Message[],hasMore:boolean}`. The requested ID may be a root or a nested reply. `messages` contains chronological replies only. A reply’s `threadRootId` points at the root; the root's `replyCount` includes nested replies. Deleting a root promotes its earliest surviving reply.
- `GET /api/search?q=<words>&conversationId=<optional>` → `{messages:Message[],hasMore:boolean}`. Prefix-match all 1–16 words (max 200 characters) in joined conversations only. `GET /api/saved` and `GET /api/conversations/:id/pins` have the same response. All three are newest first with optional `before=<lastMessageId>&limit=25` (1–100).
- `PUT` / `DELETE /api/messages/:id/pin` → `{ok:true}`. Any member can pin/unpin shared `Message.pinned`. `PUT` / `DELETE /api/messages/:id/save` → `{ok:true}` for the current member only. `GET /api/saved/ids` → `{ids:string[]}`; saved state never appears in shared message data.
- `POST /api/conversations/:id/messages` `{markdown:string,attachmentIds?:string[],replyToId?:string,giphyId?:string}` → `{message}`. Supply text, an attachment, or one GIPHY ID (1–64 ASCII alphanumerics, only if configured). The reply target must exist in the same conversation. `Message.replyTo` is absent for ordinary messages, a current `{id,authorName,excerpt}` preview for replies, or `null` when the parent was deleted. Replies remain in chronological history. Encode mentions as `@[Display Name](mention:UUID)` in Markdown. The UUID must be a current member. `Message.mentionIds` is deduplicated and excludes examples in code. The web client displays the authoritative directory name.
- `PUT` / `DELETE /api/messages/:id/reactions` `{emoji:string}` → `{reactions:Reaction[]}`. Idempotently add/remove one Unicode emoji as the signed-in member. Up to 20 different reactions per user per message. Each group in `Message.reactions` is `{emoji,userIds}`. Changes emit `message.reactions` with `conversationId`, `messageId` and the current groups.
- `PATCH /api/messages/:id` `{markdown:string}` → `{message}` author only, except huddle notices. Does not change the GIF, attachments or reply target.
- `DELETE /api/messages/:id` → `{ok:true}` author or admin who is a member
- `POST /api/conversations/:id/uploads` multipart `file` → `{attachment:Attachment}`; member only
- `GET /api/files/:id` (`Attachment.url`) → original file download; always attachment disposition + nosniff
- `GET /api/files/:id/preview` (`Attachment.previewUrl`, optional) → inline `image/webp` or 404 if unavailable. Both file endpoints require authenticated membership. Until the attachment is posted, only its uploader can access it.
- `POST /api/conversations/:id/call` → `{token:string,url:string,room:string}`; member only. 503 if LiveKit not configured. Short-lived room-specific LiveKit token. Issuing a token does not post a message.
- `POST /api/conversations/:id/call/connected` → `{ok:true}` after the browser connects. Requires membership and an active participant matching the current user, verified through LiveKit RoomService. 409 while not active, 503 if unavailable. Posts one `message.created` with `huddle:true` per LiveKit room SID. Later joins and reconnects do not recreate the notice, even after deletion.
- `GET /api/events` SSE `data: <RealtimeEvent JSON>`; session-authenticated and membership-filtered; `ready` on connect; reconnect clients must refresh conversations, messages, presence, saved IDs and notification settings. `presence.changed` includes `{userId,online}`, `typing` includes `{userId,conversationId,typing}`, `inbox.changed` and `saved.changed` are account-only invalidations. `message.updated` also conveys pins and root reply-count changes. `message.deleted` may include `newRootId`.
- `GET /api/admin/users` → `{users:User[]}`
- `POST /api/admin/users` `{email,name,password,role:'admin'|'member'}` → `{user}`
- `PATCH /api/admin/users/:id` `{name?,role?,disabled?,password?}` → `{user}`; protect last enabled admin, invalidate sessions on disable/password reset
- `GET /api/admin/oidc` → `{providers:OidcProvider[]}` never return client secrets
- `POST /api/admin/oidc` `{label,issuer,clientId,clientSecret,autoProvision:boolean}` → `{provider}` always disabled initially
- `PATCH /api/admin/oidc/:id` `{label?,issuer?,clientId?,clientSecret?,autoProvision?,enabled?}` → `{provider}`; configuration changes disable provider and invalidate successful test; enabling requires successful discovery test
- `POST /api/admin/oidc/:id/test` → `{ok:boolean,message:string}`; validate discovery + issuer, not end-to-end client credential authentication
- `DELETE /api/admin/oidc/:id` → `{ok:true}`

## Native OpenID Connect sign-in

`GET /api/config` advertises `mobileOidc: true` and `providers: [{id,label}]`. On older servers use local password sign-in only. Apps never receive the identity provider’s client secret or tokens. The configured identity provider continues to redirect to the **same HTTPS server callback** as browser login; no provider-side mobile callback is needed.

1. Generate independent, random 32-byte `verifier` and `state` values in the native client. Encode with unpadded base64url (43 characters). Calculate the app challenge as unpadded base64url of SHA-256 over the ASCII verifier.
2. Open `/api/auth/oidc/:id/start?mobile=1&app_state=<state>&code_challenge=<challenge>&code_challenge_method=S256` on the selected server in a system authentication browser. No other query fields or redirect targets are accepted. The backend runs a separate authorization-code exchange with its own PKCE, state, nonce, browser cookie, provider and issuer checks.
3. On success, the server redirects to `io.github.ricsam.omnichat://oauth/callback?state=…&code=…&server=…`. It does **not** create a browser session. Validate the entire redirect, the pending state and the exact selected server. Never use a callback field as a destination. Discard abandoned sign-ins and attempts older than ten minutes. Ignore everything from the first `#`: browsers copy an earlier fragment onto redirects that lack one, and identity providers such as Microsoft Entra end their redirects with `#`, so the callback can carry a fragment the server never sent.
4. Immediately send `POST /api/auth/oidc/mobile/exchange` with JSON `{code, verifier, state}` and the exact `Origin` to the original server. A code is valid once, for at most two minutes and no longer than the initial sign-in. The server validates the proof, user status and provider revision. Success sets the same HttpOnly session cookie and returns the same `{user}` as local sign-in; invalid/expired codes return 400. Never log query strings or exchange bodies.

## Image previews

Use `Attachment.previewUrl` only when present, never infer eligibility from a name or `type`. `previewWidth` and `previewHeight` are the preview dimensions in pixels. Uploads that decode as PNG, JPEG or WebP, with no conflicting file type, may get a static WebP preview (up to 768 px per side and 512 KiB). Inputs are limited to 8 MiB, 8,192 px per side and 12,582,912 pixels for preview generation. The original upload limit still applies. Older uploads, unsupported or malformed inputs, and uploads when both decoder slots are busy remain download-only.

## Runtime contract

Bun serves API and `dist/` SPA on `PORT=3000` / `HOST=0.0.0.0`. `APP_URL` is the exact public origin (default localhost:3000 for development). Single-process Bun SQLite on `DATA_DIR=/data` in container, default `./.data`. SQLite plus local uploads share one PVC; single replica / Recreate required. Bootstrap on empty DB only from `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, optional `BOOTSTRAP_ADMIN_NAME`. `APP_SECRET` (minimum 32 characters) encrypts OIDC credentials at rest and must persist. Never generate a predictable production secret. `WORKSPACE_NAME` defaults Omnichat. `MAX_UPLOAD_BYTES` defaults 26214400. Calls are enabled only with `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` (`LIVEKIT_INTERNAL_URL` for server control-plane access if the public host isn't reachable from Bun). Set `GIPHY_API_KEY` to opt in to third-party GIFs. The browser requests G-rated results and re-resolves IDs directly with GIPHY when GIFs are visible. Omnichat stores IDs, not third-party URLs or GIF bytes.

Frontend Vite dev server proxies `/api` to `localhost:3000`; browser tests should use the built same-origin app. Bootstrap secrets are not a web setup API; local admin login remains available when OIDC is misconfigured. Production APP_URL and OIDC issuers require HTTPS. Development HTTP OIDC is allowed only by explicit `ALLOW_INSECURE_OIDC=true` outside production.
