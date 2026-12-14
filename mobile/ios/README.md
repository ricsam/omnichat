# Omnichat for iOS

Native SwiftUI app for iPhone and iPad (iOS 18+). Open `Omnichat.xcodeproj` in Xcode 16 or newer, select the shared **Omnichat** scheme and an iOS Simulator, then Run. No package generation, third-party SDK, signing team, baked-in server or push configuration is needed. The wordmark, coastal illustrations, icon and portraits are derived from this repository's `public/` assets.

## Connect

1. Start an Omnichat server as described in the [root README](../../README.md), or get the address from your administrator. Use a server you trust: it receives your messages, your password if you choose local sign-in and, only if enabled, your APNs device token.
2. Enter the **origin** matching the server's `APP_URL` (for example `https://chat.example.org:8443`). Use a valid TLS certificate, no `/api` suffix, URL credentials, path, query, fragment or redirect. For a local Mac server only, a Debug build in Simulator also accepts `http://127.0.0.1:3000` if `APP_URL` uses exactly that origin. `localhost` is not interchangeable. Release builds require HTTPS.
3. Check the displayed origin, then choose a provider or enter the email and password of an existing local account. Choose a conversation, tap a public channel to join it, or use compose for a channel or group DM. The message menu includes reply, reply in thread, reactions, save and pin. The conversation menu includes mute and pinned messages. Tap your avatar for Do Not Disturb, push settings, sign out or **Change server**.

Only one account is active at a time. Requests use a private ephemeral `URLSession`, reject redirects and set `Origin` on mutations. The session cookie is extracted only at login and sent manually only to the same origin including the port. The app persists a single server/user/session record in the device-only, unlocked iOS Keychain and revalidates it via `/api/me`. The password is not stored. Drafts are in memory per conversation and per thread; sign-out, session expiration and changing servers discard them. If fully unsigned Simulator binaries lack a Keychain entitlement, their session is also memory-only; regular Xcode Simulator runs use Keychain. Device builds never fall back to another store.

## Browser sign-in (OIDC)

Configure and enable the provider in Omnichat on the server. Keep the provider client ID, secret and issuer there. The identity provider's registered redirect remains the **server's HTTPS OIDC callback**, not the mobile app's custom scheme. No app-specific provider setup or host allowlist is needed. The client offers **Continue with …** for providers advertised by `/api/config` when `mobileOidc` is `true`. If an older server lists providers without that capability, upgrade the server or sign in with a local account.

The app starts an ephemeral `ASWebAuthenticationSession` at the selected server, not a WebView. Confirm the provider's domain before entering provider credentials. Only the active browser session handles `io.github.ricsam.omnichat://oauth/callback`; the callback scheme is passed directly to AuthenticationServices, not registered as a general-purpose deep link. The app verifies the exact callback, origin and random state, and immediately posts the single-use code and PKCE verifier back to the original server. Browser cookies are not imported, and no Omnichat session token travels in the URL. The exchange returns the same Keychain-backed session as password sign-in.

Sign-in attempts expire after ten minutes; returned codes must be exchanged within two minutes. Dismiss the browser to cancel or to retry after an error on the provider's page. A new attempt always generates fresh state and a fresh verifier. Closing the app during sign-in discards the pending attempt.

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

When `/api/config` advertises `push.ios`, choose **Enable push on this device** in Account and grant iOS permission. The token is registered for the current session, refreshed on restore and deleted when disabled or signing out. Sign-out always attempts server revocation, but if the server is unreachable only local sign-out can be guaranteed. A notification tap must match the signed-in origin and user exactly. The client then refreshes membership before opening the supplied conversation and message IDs, or for a thread-only reply its thread; it never navigates to a URL from a notification. No background processing entitlement is needed.

## Threads and huddles

A message with replies shows its reply count. Tap it, or choose **Reply in thread** in the message menu, to open the thread above the conversation; Back returns there. A reply opens its root's thread with itself highlighted. The thread shows the root, a reply count, then every reply oldest first, with **Load more replies** for long threads, and refreshes about every four seconds while it is open. Replies stay in the thread unless you turn on **Also send to #channel** (**Also send as direct message** in a DM) under the composer; the option turns off again after each send. Replies that were also sent say so. Quoting a reply, reactions, save and pin work as in the conversation, and each thread keeps its own draft.

Huddle notices show whether the huddle is in progress or has ended, who is in it or joined, how long it lasted and who declined. **Chat**, or the message count, opens the huddle chat, which is the notice's thread. While a huddle is live, the server has calls enabled and you aren't in it, **Join in browser** opens `/{channels|dm}/{conversation}/huddle` at the signed-in origin in the system browser: this app has no audio. Notices in the latest page update with the conversation's poll; live notices further up are refreshed up to three at a time.

A notification for a thread-only reply opens the conversation, then the thread with that reply highlighted. Search, saved and pinned results that are thread-only replies open their thread the same way, and so does a quote of a thread-only reply in the conversation.

## Server compatibility

- **0.2.x:** huddle notices appear as their plain text. Threads open and refresh, but these servers keep every reply in the conversation and reject thread-only replies. The first thread reply sent without **Also send…** is refused; the app keeps the draft, says "This server shows every thread reply in the conversation. Send again to post it there." and for the rest of the session sends thread replies to the conversation without the option.
- **0.3.0:** huddle state and chat, and thread-only replies. Its notifications don't name a reply's thread, so a thread-only reply's notification opens the conversation at the thread's root.
- **Later servers** (those advertising `push.rings` in `/api/config`): notifications for thread-only replies open their thread at the reply. This app doesn't register for huddle rings yet, so these servers keep sending it a single huddle notification.

## Scope

History is paginated, with jumps to first unread, parent messages and search, pin or saved results. The foreground client polls the inbox every six seconds, the current conversation's latest page every four seconds and an open thread every four seconds. Only an active, unobscured room at its visible latest message advances the read marker. Older windows can page forward or jump to latest. Messages display text and readable `@name` mentions without loading arbitrary remote content.

This client does not include admin controls, calls or ringing for huddles, declining huddles, presence/typing, editing or deleting messages, rich Markdown editing or rendering, attachment upload/download or GIF playback. Replies sent in the conversation show their quote inline. Files and GIFs are indicated in history; use the web client for their content. Background delivery requires separate APNs setup; the app is not an offline message store.
