# Omnichat for iOS

Native SwiftUI app for iPhone and iPad (iOS 18+). Open `Omnichat.xcodeproj` in Xcode 16 or newer, select the shared **Omnichat** scheme and an iOS Simulator, then Run. No package generation, third-party SDK, signing team, baked-in server or push configuration is needed. The wordmark, coastal illustrations, icon and portraits are derived from this repository's `public/` assets.

## Connect

1. Start an Omnichat server as described in the [root README](../../README.md), or get the address from your administrator. Use a server you trust: it receives your password, messages and, only if enabled, your APNs device token.
2. Enter the **origin** matching the server's `APP_URL` (for example `https://chat.example.org:8443`). Use a valid TLS certificate, no `/api` suffix, URL credentials, path, query, fragment or redirect. For a local Mac server only, a Debug build in Simulator also accepts `http://127.0.0.1:3000` if `APP_URL` uses exactly that origin. `localhost` is not interchangeable. Release builds require HTTPS.
3. Check the displayed origin before entering the email and password of an existing local account. Choose a conversation, tap a public channel to join it, or use compose for a channel or group DM. The message menu includes reply, reactions, save and pin. The conversation menu includes mute and pinned messages. Tap your avatar for Do Not Disturb, push settings, sign out or **Change server**.

Only one account is active at a time. Requests use a private ephemeral `URLSession`, reject redirects and set `Origin` on mutations. The session cookie is extracted only at login and sent manually only to the same origin including the port. The app persists a single server/user/session record in the device-only, unlocked iOS Keychain and revalidates it via `/api/me`. The password is not stored. Drafts are in memory per conversation; sign-out, session expiration and changing servers discard them. If fully unsigned Simulator binaries lack a Keychain entitlement, their session is also memory-only; regular Xcode Simulator runs use Keychain. Device builds never fall back to another store.

## Build and test

From `mobile/ios` on macOS with the iOS Simulator runtime installed:

```sh
xcodebuild -project Omnichat.xcodeproj -scheme Omnichat -configuration Debug \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build

xcrun simctl list devices available
# Choose an installed simulator's UUID, not a physical device.
SIM='<simulator UUID>'
xcodebuild -project Omnichat.xcodeproj -scheme Omnichat -configuration Debug \
  -destination "platform=iOS Simulator,id=$SIM" -parallel-testing-enabled NO \
  CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= test
```

The Simulator's local ad hoc identity (`-`) needs no Apple account or personal certificate and exercises the Keychain. For a fully unsigned test run use `CODE_SIGNING_ALLOWED=NO` instead of `CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=`. Tests use synthetic data, an in-process `URLProtocol` and a separate test Keychain service, not a live server or APNs.

## Optional APNs

Default builds do not ask for notifications. For a push-capable distribution, select your own unique bundle ID and team, add **Push Notifications** under Signing & Capabilities (Xcode manages the `aps-environment` entitlement), then add `OMNICHAT_PUSH` to the app target's **Active Compilation Conditions** for the relevant configurations. Keep `$(inherited)` and `DEBUG` intact. Configure the matching topic and APNs environment **on the server** per [push setup](../../docs/push.md). Never include a provider key, profile or signing credential in this repository or the app.

When `/api/config` advertises `push.ios`, choose **Enable push on this device** in Account and grant iOS permission. The token is registered for the current session, refreshed on restore and deleted when disabled or signing out. Sign-out always attempts server revocation, but if the server is unreachable only local sign-out can be guaranteed. A notification tap must match the signed-in origin and user exactly. The client then refreshes membership before opening the supplied conversation and message IDs; it never navigates to a URL from a notification. No background processing entitlement is needed.

## Scope

History is paginated, with jumps to first unread, parent messages and search, pin or saved results. The foreground client polls the inbox every six seconds and the current conversation's latest page every four seconds. Only an active, unobscured room at its visible latest message advances the read marker. Older windows can page forward or jump to latest. Messages display text and readable `@name` mentions without loading arbitrary remote content.

This first client does not include OIDC, admin controls, calls, presence/typing, rich Markdown editing or rendering, a separate thread pane, attachment upload/download or GIF playback. Replies appear inline. Files and GIFs are indicated in history; use the web client for their content. Background delivery requires separate APNs setup; the app is not an offline message store.
