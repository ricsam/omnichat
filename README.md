# Omnichat

**Your team's conversations, on your own terms.** A self-hosted, open-source browser workspace for channels, direct messages, shared files, and live huddles.

[Helm chart](charts/omnichat/README.md) · [Deployment guide](docs/deployment.md) · [Security](SECURITY.md) · [AGPL-3.0-only](LICENSE)

![Omnichat workspace with a channel conversation and recent files](docs/screenshots/channel-light.webp)

[Dark mode](docs/screenshots/channel-dark.webp) · [Mobile](docs/screenshots/mobile-dark.webp) · [Personal settings](docs/screenshots/settings-light.webp)

## Self-host with Helm

The chart runs **one non-root app pod** with a persistent volume for SQLite and uploads. The app serves the UI, fonts, artwork, API and live updates from your domain. Chat does not require an external identity provider or media server. For voice, video and screen sharing, deploy your own LiveKit server separately.

The [Helm repository](https://ricsam.github.io/omnichat/) and [Linux AMD64 image](https://github.com/users/ricsam/packages/container/package/omnichat-server) are public. No registry login is required.

```sh
helm repo add omnichat https://ricsam.github.io/omnichat/
helm repo update omnichat
helm show readme omnichat/omnichat --version 0.1.0
```

Follow the [chart guide](charts/omnichat/README.md) to create the `chat` namespace and external Secrets, configure HTTPS and select storage in `my-values.yaml`. On an empty database you need bootstrap credentials. Keep secret values outside Helm. Then preview and install:

```sh
helm template team omnichat/omnichat --version 0.1.0 -n chat -f my-values.yaml
helm upgrade --install team omnichat/omnichat --version 0.1.0 \
  -n chat -f my-values.yaml --wait
```

Remove the bootstrap Secret reference after first sign-in and upgrade again. Persist the original `APP_SECRET`. Use `Recreate` upgrades, never a second writer or autoscaling. A retained PVC is not a backup. See [production networking, backup and restore](docs/deployment.md) and [release packaging](docs/releasing.md).

## What works

- Public and private channels, direct and group messages, persistent history, and live updates.
- Markdown messages with a Lexical visual editor, formatting shortcuts, and raw Markdown mode. Source that cannot round-trip safely stays in raw mode. Click the send shortcut or open **Settings → Keyboard** to switch from ⌘ / Ctrl + Enter to Enter for this account in this browser. Shift + Enter always inserts a new line.
- Member-only file downloads, authenticated raster previews and a recent-files list drawn from the open conversation’s loaded history.
- Inline replies with a preview of the original, searchable emoji and shared reaction counts. Edit or delete messages and load earlier history.
- Optional [GIPHY search and inline GIFs](docs/deployment.md#optional-gifs-via-giphy). Off by default. Set `GIPHY_API_KEY` to a dedicated browser key to enable direct third-party requests.
- Local administrator bootstrap, user creation, role changes, suspension, and password resets.
- Runtime-configurable OpenID Connect: encrypted client secrets, discovery validation before activation, authorization-code + PKCE + nonce/state, and explicit opt-in provisioning. Local admin login remains available.
- Browser voice/video/group huddles and screen sharing through a **separately deployed, self-hosted LiveKit SFU**. Mic/camera are off until deliberately enabled; screen sharing uses the browser picker. Each new huddle posts one notice in its channel or DM after LiveKit confirms a connection.
- Separate incoming message and huddle chimes in **Settings → Notification sounds**. Sounds need an open tab and may require a click or keypress first.
- Responsive desktop/mobile web UI. Open **Settings → Appearance** for Light, Dark or System. This preference stays in the browser. Choose a workspace-visible portrait or keep your initials.
- Non-root container and Helm chart with persistent storage, TLS ingress, existing Secret references, and probes.

## Run locally

Install [Bun](https://bun.sh/) 1.4.2 or later (the container pins 1.4.2).

```sh
bun install --frozen-lockfile
cp .env.example .env
# Edit .env: set a random APP_SECRET, bootstrap email, and a password >=12 characters.
bun run build
bun start
```

Open **http://localhost:3000** and sign in with your bootstrap account. Select the workspace name to open **Workspace administration → People** and create teammates, then create your first channel. There are no default passwords or public registration.

Bun reads `.env` automatically. The initial administrator is created only on an empty database. Afterwards remove bootstrap credentials from the environment; changing them does not reset an existing account. Local data lives in `.data/` and must be preserved.

For frontend development, run `bun run dev` and `bun run dev:web` in separate terminals. Set `APP_URL=http://localhost:5173` to match the Vite browser origin. Vite proxies `/api` to the backend on port 3000. The built app uses one origin and one server.

Alternatively, `docker compose up --build` starts the app with a persistent volume. The optional `huddles` profile runs local-only LiveKit. See [deployment instructions](docs/deployment.md) for its environment settings and limitations.

## Documentation

- [Deployment, LiveKit networking, backup/restore](docs/deployment.md)
- [Architecture and boundaries](docs/architecture.md)
- [API and environment contract](docs/api.md)
- [Security policy and limitations](SECURITY.md)
- [Verification results and remaining acceptance checks](docs/verification.md)
- [Contributing](CONTRIBUTING.md)

## OIDC setup

1. Sign in as a local administrator and open **Workspace administration → Authentication**.
2. Add an issuer URL, client ID, and secret. Providers start disabled.
3. Register the exact redirect URI displayed by Omnichat with your identity provider.
4. Run **Test discovery**, then **Enable**. Discovery verifies metadata, not client credentials; test an actual sign-in in a separate browser session while keeping your local admin session available.
5. Enable new-account provisioning only when your identity provider restricts admission to your intended team. Provisioned users are members, not administrators, and require a verified email claim in the ID token.

Existing local users are **not** automatically linked by matching email. Existing identities can continue signing in with provisioning off, but this release has no manual identity-linking/import workflow. Keep a separate local recovery admin identity.

## Verify

```sh
bun run typecheck
bun run test
bun run build
bunx playwright install chromium
bun run test:e2e
helm lint charts/omnichat
# Optional real local media check (requires Docker):
bun run test:media
```

Browser tests create a fresh isolated database and test-only accounts, exercise two independent browser sessions, and remove their data after stopping the test server. Do not point tests at production. Local tests include a signed OIDC issuer and three Chromium users exchanging real audio/video/screen-share tracks through LiveKit. External OIDC-provider compatibility, public TLS/ingress, physical devices, cross-network media and TURN must also be tested in the target environment.

## Release boundaries

Not yet included: separate thread views, unread counts, push notifications, full-text search, channel lifecycle/member management after creation, invites/email delivery, S3 storage, quotas/antivirus, audit UI, retention policies, multi-workspace tenancy, or high availability. The search box filters conversations, not message history. Huddles are join-on-demand rather than Slack's active-call roster/ringing model. Existing media sessions are not automatically terminated by account suspension (see security notes).

No hosted service, telemetry, cloud account, or commercial LiveKit subscription is required. Omnichat is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Keep notices when redistributing, and provide corresponding source to users of modified network versions. Bundled fonts have [SIL Open Font Licenses](public/fonts/); see also the [Lucide notices](public/Lucide-LICENSE.txt) and [Unicode emoji data license](public/unicode-emoji-json-LICENSE.txt). GIPHY attribution marks are provided by [GIPHY](https://developers.giphy.com/docs/api/).
