# Security

Omnichat is an early release, not independently audited. Evaluate it before using it for sensitive communications.

## Reporting

Report vulnerabilities privately through GitHub's **Report a vulnerability** flow if it is enabled for this repository; otherwise contact the repository owner privately to arrange a secure channel. Do not post secrets, exploitable details, private message content, or database files in public issues. No response-time SLA is offered.

## Trust model

- One workspace per deployment. All admitted users can see the enabled user directory and public channel directory; public channel messages require joining. Private channels and DMs require membership, including for administrator message/file access through the API.
- Administrators control user accounts, passwords, and trusted OIDC providers. Server/storage operators can access plaintext chat/files and control application code. **This is not end-to-end encrypted messaging or calling.** LiveKit terminates WebRTC transport encryption at the SFU.
- HTTPS is mandatory in production. Sessions are random, stored as hashes, HttpOnly, SameSite=Lax and Secure on HTTPS. Mutating API requests require the exact configured Origin. API clients must supply it too.
- Passwords use Argon2id. There is no public registration, password-recovery email, or MFA implementation; your OIDC provider can enforce MFA. Preserve a separate local recovery admin account and its credentials.
- OIDC uses a standards library, authorization code + PKCE/state/nonce, issuer validation and signed ID tokens. Account identity is bound to provider + issuer + subject, never silently linked by email. Auto-provisioning requires an explicit opt-in and verified email in the ID token. Configure provider-side admission rules first.
- Native sign-in uses an external system browser and an additional app-to-server S256 proof. Custom URL schemes are not exclusive to an app, so the callback carries only a short-lived single-use code bound to the app’s random verifier, state and provider revision. Never add a session token to the callback, accept an arbitrary return URL or redirect the code exchange away from the selected origin. Disable URL-query and body logging on authentication routes.
- Client secrets and transient OIDC verifiers are encrypted with AES-GCM derived from `APP_SECRET`. Preserve this secret separately with backups. Rotating it currently requires re-entering provider secrets; there is no automatic key migration.
- Administrators can configure outbound HTTPS OIDC discovery/JWKS/token endpoints (including private-network providers). Redirects are rejected and responses bounded. Administrators are trusted; use egress/network policy if their network reach must be constrained.
- Uploaded files and previews are stored under generated IDs outside the web root. Both require authenticated membership; pending uploads are visible only to the uploader. Originals always download as `application/octet-stream` with attachment disposition and `nosniff`. Do not open untrusted attachments without appropriate local safeguards. No antivirus/content disarm or total storage quotas are implemented.
- Only uploads that decode as PNG, JPEG or WebP qualify for inline previews. A filename or media type alone is never sufficient. Bun decodes and re-encodes a bounded WebP thumbnail once at upload; [byte, pixel and concurrency limits](docs/api.md#image-previews) apply. The preview route serves only that thumbnail with `nosniff`, same-origin resource policy, sandboxing and no-store caching. It does not serve original bytes or fetch remote images. Portraits use a built-in ID or initials, not uploaded files or external URLs.
- Message HTML is not interpreted. External Markdown images do not auto-load (avoids tracking); use file attachments instead. Links use safe URL handling and `noopener noreferrer`.
- GIPHY is optional and disabled by default. If enabled, its dedicated browser API key is available to signed-in users. Search terms, GIF lookups and viewers' IP addresses go directly to GIPHY; do not enter sensitive information in GIF search. The server stores only alphanumeric IDs. Browser requests omit credentials and referrers; CSP permits only the GIPHY API and specific media hosts in addition to the usual sources. This does not enable external Markdown images.
- Message search, threads, pins and saved items require current conversation membership. Pins are shared; saves and read markers are private. Online status is visible to signed-in workspace users; typing status only to conversation members. Unsent web draft text uses this browser’s local storage, scoped by account and conversation or thread. This is not encrypted storage. Clear site data before handing a shared browser to someone else.
- Only connect the native apps to trusted servers. A custom backend receives the credentials you enter. Mobile push is optional: provider secrets stay on the backend, registration tokens are encrypted at rest using `APP_SECRET`, and delivery includes routing IDs and a generic notification, not message text. Review [provider trust boundaries](docs/push.md) before enabling it.
- SSE checks active sessions and membership before delivering events; suspended users' sessions and streams are revoked. Call grants are conversation-specific and expire for initial admission after five minutes. **Already connected LiveKit participants are not forcibly evicted by suspension, and issued tokens can remain usable until expiry.** Use LiveKit's room administration to remove active participants immediately where required.

## Operations

- Run one app process only. Protect `/data`, backup copies and `APP_SECRET`; restrict database/network/volume access to operators.
- Remove bootstrap credentials from runtime configuration after creating the initial account. There is no unauthenticated web setup or reset endpoint.
- Configure reverse-proxy request/time limits, HTTPS redirects and long-lived SSE correctly. Built-in rate limiting is per process; behind a reverse proxy, the TCP peer is the proxy and its login limit is shared (forwarded IP headers are not trusted). Apply edge rate limiting for a large team.
- Use strong LiveKit credentials and independently secure signaling, RTC and TURN. The `--dev` Compose profile is for local browsers only, never public hosting.
- Pending uploads expire after 24 hours. Message attachments and messages otherwise have no retention policy. Backups may retain deleted data. Monitor capacity and use a documented retention/backup policy appropriate to your organization.
- No audit log/UI is currently available. Do not represent this release as meeting regulatory/compliance requirements.
- Keep Bun, dependencies and container images patched. Re-run authorization, OIDC, browser and media tests after changes. Validate backups/restores before upgrades.
