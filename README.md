# Omnichat

**Your team's conversations, on your own terms.** A self-hosted, open-source team workspace for channels, direct messages, shared files, and live huddles. Use a browser or build the [native iOS and Android clients](#native-apps).

[Helm chart](charts/omnichat/README.md) · [Deployment guide](docs/deployment.md) · [Security](SECURITY.md) · [AGPL-3.0-only](LICENSE)

![Omnichat workspace with a channel conversation and recent files](docs/screenshots/channel-light.webp)

[Dark mode](docs/screenshots/channel-dark.webp) · [Mobile](docs/screenshots/mobile-dark.webp) · [Personal settings](docs/screenshots/settings-light.webp)

## Self-host with Helm

The chart runs **one non-root app pod** with a persistent volume for SQLite and uploads. The app serves the UI, fonts, artwork, API and live updates from your domain. Chat does not require an external identity provider or media server. For voice, video and screen sharing, deploy your own LiveKit server separately.

The [Helm repository](https://ricsam.github.io/omnichat/) and [Linux AMD64 image](https://github.com/users/ricsam/packages/container/package/omnichat-server) are public. No registry login is required.

```sh
helm repo add omnichat https://ricsam.github.io/omnichat/
helm repo update omnichat
helm show readme omnichat/omnichat --version 0.6.0
```

Follow the [chart guide](charts/omnichat/README.md) to create the `chat` namespace and external Secrets, configure HTTPS and select storage in `my-values.yaml`. On an empty database you need bootstrap credentials. Keep secret values outside Helm. Then preview and install:

```sh
helm template team omnichat/omnichat --version 0.6.0 -n chat -f my-values.yaml
helm upgrade --install team omnichat/omnichat --version 0.6.0 \
  -n chat -f my-values.yaml --wait
```

Remove the bootstrap Secret reference after first sign-in and upgrade again. Persist the original `APP_SECRET`. Use `Recreate` upgrades, never a second writer or autoscaling. A retained PVC is not a backup. See [production networking, backup and restore](docs/deployment.md) and [release packaging](docs/releasing.md).

## What works

- Public and private channels, direct and group messages, a private conversation with yourself for notes, persistent history, and live updates.
- Multiple workspaces on one server, as in Slack Enterprise Grid: one account signs in once and switches between the workspaces it belongs to, each with its own channels, DMs, people and settings. Server administrators create workspaces and choose which ones new accounts join.
- Slack's roles in every workspace: a primary owner, owners, admins, members and guests, who see only the channels they're added to. Owners and admins add people by email (creating an account with an initial password if needed), change roles within Slack's hierarchy, remove people, and set who can join the workspace, create channels and archive them.
- Channel management: rename, topic and description, public or private, posting limited to channel managers (threads stay open to everyone), default channels that new members join, archive and unarchive, delete, add and remove members, channel managers and leaving channels. **Browse channels** lists the workspace's channels, archived ones included.
- Markdown messages with a Lexical visual editor, formatting shortcuts, and raw Markdown mode. Source that cannot round-trip safely stays in raw mode. Click the send shortcut or open **Settings → Keyboard** to switch from ⌘ / Ctrl + Enter to Enter for this account in this browser. Shift + Enter always inserts a new line.
- Attach files with the paperclip, by pasting a screenshot, copied image or file, or by dropping files on the message box. Member-only file downloads, authenticated raster previews and a recent-files list drawn from the open conversation’s loaded history.
- Discussion threads, searchable emoji and shared reaction counts. Reply to a message with **Open thread**: thread replies stay out of the main chat unless you check **Also send to #channel** (**Also send as direct message** in a DM). A thread, like a conversation's details, opens in a panel beside the conversation, which stays usable; drag the panel's edge to resize it. Edit or delete messages and load earlier history.
- Unread and @mention counts, jump to first unread, typing indicators (shown on direct messages in the sidebar too) and online presence. Use **@** to pick a member, **Details** to mute a conversation or **Settings → Notifications** for Do Not Disturb.
- **Search messages** finds words across the joined conversations of the current workspace. Pin for everyone, save privately for later, and keep unsent text drafts on this browser, separately for each conversation and thread.
- Optional [GIPHY search and inline GIFs](docs/deployment.md#optional-gifs-via-giphy). Off by default. Set `GIPHY_API_KEY` to a dedicated browser key to enable direct third-party requests.
- Local administrator bootstrap, account creation, server roles, suspension, and password resets.
- Runtime-configurable OpenID Connect: encrypted client secrets, discovery validation before activation, authorization-code + PKCE + nonce/state, and explicit opt-in provisioning into the workspaces new accounts join. Local admin login remains available.
- Browser voice/video/group huddles and screen sharing through a **separately deployed, self-hosted LiveKit SFU**. Mic/camera are off until deliberately enabled; screen sharing uses the browser picker. On a desktop, **Move to new window** takes a huddle you are in to its own browser window, with your microphone, camera and chat as they were (share your screen again there). Each new huddle posts one notice in its channel or DM after LiveKit confirms a connection. The notice shows who is in the huddle, closes once the last person leaves, and keeps the huddle chat in its thread. A huddle in a DM rings the others, in open tabs and on phones with push, who can join or decline. The iOS and Android apps join huddles with audio and can turn on the camera.
- Separate incoming message and huddle chimes in **Settings → Notification sounds**. Sounds need an open tab and may require a click or keypress first.
- Responsive desktop/mobile web UI. Open **Settings → Appearance** for Light, Dark or System. This preference stays in the browser. Choose a workspace-visible portrait or keep your initials.
- Non-root container and Helm chart with persistent storage, TLS ingress, existing Secret references, and probes.

## Links and navigation

Channels and direct messages have stable `/channels/<id>` and `/dm/<id>` links, and open in their own workspace. Each workspace has `/w/<id>` links for its search, saved messages, channel browser and administration. Click a timestamp for a message link, or open a thread and copy its address. Reload, Back and Forward restore the requested view. Search, saved and pinned items, members, details, the huddle join screen, settings and admin tabs also have their own routes. A link does not grant access, join a private conversation or activate devices. Search terms are part of the search URL, so browser history and proxy access logs may contain them.

## Native apps

Build the [SwiftUI iOS app](mobile/ios/README.md) or the [Kotlin Android app](mobile/android/README.md). Enter the HTTPS origin of a trusted Omnichat installation, e.g. `https://chat.example.org`, on first launch. The apps do not require a fixed domain or a hosted Omnichat service. Sign out to change servers. Only enter credentials on a server you trust; the operator controls your account and data.

Use server 0.2.0 or later for local login. To use single sign-on, deploy server 0.2.1 or later advertising `mobileOidc` and enable your [OpenID Connect provider](#oidc-setup). Pick the provider on the app’s sign-in screen and authenticate in the system browser. The browser and apps use the same provider configuration, callback and account. The 0.1.0 artifacts predate the native clients. Chat works without push. With server 0.5.0 or later, the official apps from the App Store and Google Play get push notifications from any Omnichat server through the [push relay](docs/push.md#the-push-relay) at `push.omnichat.fyi`. The relay is on by default and needs no account or credentials. Notifications show the sender and text, but they are encrypted between your server and the phone: the relay, Apple and Google can't read them. Operators can turn the relay off. If you build your own app, configure [direct APNs or Firebase Cloud Messaging](docs/push.md#direct-push-for-your-own-app-build) for it, or run your own relay. **Do not distribute app-provider signing credentials to unrelated servers.**

The apps show one workspace at a time, with a switcher for people in several, and open a notification's conversation in its workspace. As in the browser, archived channels are read-only, and where only channel managers post, everyone else replies in threads. The apps show threads in their own view, with replies kept in the thread unless you also send them to the conversation, and show whether a huddle is in progress or ended. They join huddles through CallKit on iOS and as a phone call with an ongoing notification on Android, with the microphone on and the camera off. Turn on the camera in the call to be seen; the apps show everyone's cameras and the screens they share from a browser. Sharing your own screen opens in the browser. The camera runs only while the app is open; the audio keeps going in the background. Joining on the phone moves you out of a huddle you were in on another device. With push enabled, a new huddle in a direct message rings the phone (CallKit on iOS, a full-screen incoming call on Android) until you answer or decline it, on the phone or in a browser, or 30 seconds pass. Threads and huddle state need server 0.3.0 or later, and rings server 0.4.0 or later; on older servers the apps keep the features those servers have.

## Run locally

Install [Bun](https://bun.sh/) 1.4.2 or later (the container pins 1.4.2).

```sh
bun install --frozen-lockfile
cp .env.example .env
# Edit .env: set a random APP_SECRET, bootstrap email, and a password >=12 characters.
bun run build
bun start
```

Open **http://localhost:3000** and sign in with your bootstrap account. Select the workspace name to open its menu, choose **Workspace administration → Members → Add people** to create teammates, then create your first channel. The bootstrap account is a server administrator and the primary owner of the first workspace, named after `WORKSPACE_NAME`: create more workspaces from the same menu, and manage every account in **Server administration**. There are no default passwords or public registration.

Bun reads `.env` automatically. The initial administrator is created only on an empty database. Afterwards remove bootstrap credentials from the environment; changing them does not reset an existing account. Local data lives in `.data/` and must be preserved.

For frontend development, run `bun run dev` and `bun run dev:web` in separate terminals. Set `APP_URL=http://localhost:5173` to match the Vite browser origin. Vite proxies `/api` to the backend on port 3000. The built app uses one origin and one server.

Alternatively, `docker compose up --build` starts the app with a persistent volume. The optional `huddles` profile runs local-only LiveKit. See [deployment instructions](docs/deployment.md) for its environment settings and limitations.

## Documentation

- [Deployment, LiveKit networking, backup/restore](docs/deployment.md)
- [Architecture and boundaries](docs/architecture.md)
- [API and environment contract](docs/api.md)
- [Native push](docs/push.md) and the [push protocol](docs/push-protocol.md)
- [Publishing the Android app on Google Play](docs/google-play.md) and the [apps' privacy policy](docs/privacy.md)
- [Security policy and limitations](SECURITY.md)
- [Verification results and remaining acceptance checks](docs/verification.md)
- [Contributing](CONTRIBUTING.md)

## OIDC setup

1. Sign in as a local server administrator and open the workspace menu, then **Server administration → Authentication**.
2. Add an issuer URL, client ID, and secret. Providers start disabled.
3. Register the exact redirect URI displayed by Omnichat with your identity provider.
4. Run **Test discovery**, then **Enable**. Discovery verifies metadata, not client credentials; test an actual sign-in in a separate browser session while keeping your local admin session available.
5. Enable new-account provisioning only when your identity provider restricts admission to your intended team. Provisioned users are members, not administrators, join the workspaces marked **New accounts join this workspace** in **Server administration → Workspaces**, and require a verified email claim in the ID token.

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

Not yet included: browser push when the workspace is closed, invite links and email delivery, channels shared between workspaces, per-workspace profiles, S3 storage, quotas/antivirus, audit UI, retention policies, or high availability. Workspaces share one server, its accounts and its administrators: they aren't separate tenants. The sidebar filter finds conversations; **Search messages** searches their history. Only direct message huddles ring, in open tabs and on phones registered for push; closed browser tabs don't ring. The apps don't share their screen; that stays in the browser. Existing media sessions are not automatically terminated by account suspension (see security notes).

No hosted service, telemetry, cloud account, or commercial LiveKit subscription is required. Omnichat is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Keep notices when redistributing, and provide corresponding source to users of modified network versions. Bundled fonts have [SIL Open Font Licenses](public/fonts/); see also the [Lucide notices](public/Lucide-LICENSE.txt) and [Unicode emoji data license](public/unicode-emoji-json-LICENSE.txt). GIPHY attribution marks are provided by [GIPHY](https://developers.giphy.com/docs/api/).
