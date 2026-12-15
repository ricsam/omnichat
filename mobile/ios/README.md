# Omnichat for iOS

Native SwiftUI app for iPhone and iPad (iOS 18+). Open `Omnichat.xcodeproj` in Xcode 26 or newer, select the shared **Omnichat** scheme and an iOS Simulator, then Run. The only third-party code is the [LiveKit Swift SDK](https://github.com/livekit/client-sdk-swift) for huddle audio, which Swift Package Manager resolves at the exact versions in `Package.resolved` (the first resolve downloads about 750 MB, mostly LiveKit's WebRTC framework for every Apple platform). No package generation, signing team, baked-in server or push configuration is needed. The wordmark, coastal illustrations, icon and portraits are derived from this repository's `public/` assets.

## Connect

1. Start an Omnichat server as described in the [root README](../../README.md), or get the address from your administrator. Use a server you trust: it receives your messages, your password if you choose local sign-in and, only if enabled, your APNs and PushKit device tokens.
2. Enter the **origin** matching the server's `APP_URL` (for example `https://chat.example.org:8443`). Use a valid TLS certificate, no `/api` suffix, URL credentials, path, query, fragment or redirect. For a local Mac server only, a Debug build in Simulator also accepts `http://127.0.0.1:3000` if `APP_URL` uses exactly that origin. `localhost` is not interchangeable. Release builds require HTTPS.
3. Check the displayed origin, then choose a provider or enter the email and password of an existing local account. Choose a conversation, tap a public channel to join it, or use compose for a channel or group DM. Replies go in threads: the message menu includes **Reply in thread**, reactions, save and pin. The conversation menu includes **Start huddle** (or **Join huddle**), mute and pinned messages. Tap your avatar for Do Not Disturb, push settings, sign out or **Change server**.

Only one account is active at a time. Requests use a private ephemeral `URLSession`, reject redirects and set `Origin` on mutations. The session cookie is extracted only at login and sent manually only to the same origin including the port. The app persists a single server/user/session record in the device-only iOS Keychain, readable after the first unlock since the phone started so that a locked phone can answer or decline a huddle (records from older builds move to that class on the next start), and revalidates it via `/api/me`. The password is not stored. Drafts are in memory per conversation and per thread; sign-out, session expiration and changing servers discard them. If fully unsigned Simulator binaries lack a Keychain entitlement, their session is also memory-only; regular Xcode Simulator runs use Keychain. Device builds never fall back to another store.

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

The Simulator's local ad hoc identity (`-`) needs no Apple account or personal certificate and exercises the Keychain. For a fully unsigned test run use `CODE_SIGNING_ALLOWED=NO` instead of `CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=`. Tests use synthetic data, an in-process `URLProtocol`, fakes for CallKit and LiveKit and a separate test Keychain service, not a live server, LiveKit, CallKit or APNs.

## Optional APNs

Default builds do not ask for notifications. For a push-capable distribution, select your own unique bundle ID and team, add **Push Notifications** under Signing & Capabilities (Xcode manages the `aps-environment` entitlement), then add `OMNICHAT_PUSH` to the app target's **Active Compilation Conditions** for the relevant configurations. Keep `$(inherited)` and `DEBUG` intact. Configure the matching topic and APNs environment **on the server** per [push setup](../../docs/push.md). Never include a provider key, profile or signing credential in this repository or the app.

When `/api/config` advertises `push.ios`, choose **Enable push on this device** in Account and grant iOS permission. The token is registered for the current session, refreshed on restore and deleted when disabled or signing out. On a server that also advertises `push.rings`, the app asks for the microphone too and registers its PushKit token as `voipToken`, so the phone rings for new huddles in direct messages (see [Huddles](#huddles)). Older servers never receive that field. Sign-out always attempts server revocation, but if the server is unreachable only local sign-out can be guaranteed. A notification tap must match the signed-in origin and user exactly. The client then refreshes membership before opening the supplied conversation and message IDs, or for a thread-only reply its thread; it never navigates to a URL from a notification. No background processing entitlement is needed. The app's Info.plist (`Info.plist` for Release, `Debug.plist` for Debug) declares the background modes `audio`, `voip` and `remote-notification`, the microphone purpose string, and a camera purpose string that App Store processing requires because the LiveKit SDK contains camera code (the app never asks for the camera); with **Push Notifications** enabled, the same APNs key and `aps-environment` entitlement deliver VoIP pushes to the topic `<bundle ID>.voip`.

CallKit isn't allowed in China mainland: distributors exclude that App Store storefront.

## Threads and huddles

A message with replies shows its reply count. Tap it, or choose **Reply in thread** in the message menu, to open the thread above the conversation; Back returns there. A reply opens its root's thread with itself highlighted. The thread shows the root, a reply count, then every reply oldest first, with **Load more replies** for long threads, and refreshes about every four seconds while it is open. Replies stay in the thread unless you turn on **Also send to #channel** (**Also send as direct message** in a DM) under the composer; the option turns off again after each send. Replies that were also sent say so. Reactions, save and pin work as in the conversation, and each thread keeps its own draft.

Huddle notices show whether the huddle is in progress or has ended, who is in it or joined, how long it lasted and who declined. **Chat**, or the message count, opens the huddle chat, which is the notice's thread. Notices in the latest page update with the conversation's poll; live notices further up are refreshed up to three at a time.

A notification for a thread-only reply opens the conversation, then the thread with that reply highlighted. Search, saved and pinned results that are thread-only replies open their thread the same way, and so does a quote of a thread-only reply in the conversation.

## Huddles

When the server has calls enabled (`callsEnabled`), a live huddle notice offers **Join**, which joins with audio on this phone, or **Leave** while the phone is in it, and **Open in browser**, which opens `/{channels|dm}/{conversation}/huddle` at the signed-in origin in the system browser for video and screen sharing. The conversation menu offers **Start huddle**, or **Join huddle** while a live notice is loaded. The phone is in one huddle at a time: joining another leaves the current one. LiveKit knows you by your account, so you are in a huddle on one device at a time: joining on the phone moves you there from a browser, and the other way round.

A huddle is a CallKit call, like a phone call: the microphone is on, and the system call screen, the lock screen, the Dynamic Island and headsets can mute and hang up. The app joins the way the web client does (`POST /call`, a LiveKit connection to an encrypted `wss://` media server, then `POST /call/connected`, retried after 409 or 503, and `POST /call/left` after leaving) and listens to everyone's audio without video or screen sharing. The first Join asks for the microphone; without it the phone joins muted and says how to allow it in Settings. While the phone is in a huddle, a bar above the app shows it with Mute and Leave; tap it for the huddle screen with who is in it, the time since it started (or "Calling Jamie…" in a direct message nobody else joined yet), Mute, audio output, Chat, **Open in browser for video** and Leave. Signing out leaves the huddle.

In push builds (`OMNICHAT_PUSH`) on servers that advertise `push.rings`, a new huddle in a direct message or group direct message rings the phone through PushKit and CallKit, even when it is locked, with the huddle ring tone, for up to 30 seconds. The call screen first says "Omnichat huddle", then the person who started it ("Huddle with …" in a group direct message) once the app has checked the huddle with the signed-in session. A ring that isn't for the signed-in server, user and push consent ends at once. The phone stops ringing when the huddle ends or its notice is deleted, when you join or decline on another device (also through the server's `ring-stop` background push), after 30 seconds, or when the push arrived more than a minute after the huddle started. **Accept** joins with audio; **Decline** declines the huddle, which also stops it ringing on your other devices and tells the caller. A `ring-stop` never ends a huddle this phone answered.

## Server compatibility

- **0.2.x:** huddle notices appear as their plain text; **Start huddle** in the conversation menu still joins the conversation's huddle with audio, without its chat. Threads open and refresh, but these servers keep every reply in the conversation and reject thread-only replies. The first thread reply sent without **Also send…** is refused; the app keeps the draft, says "This server shows every thread reply in the conversation. Send again to post it there." and for the rest of the session sends thread replies to the conversation without the option.
- **0.3.0:** huddle state and chat, native audio, and thread-only replies. Its notifications don't name a reply's thread, so a thread-only reply's notification opens the conversation at the thread's root, and it sends a single huddle notification instead of ringing.
- **0.4.0 and later** (advertising `push.rings` in `/api/config`): huddles in direct messages ring push-enabled phones, and notifications for thread-only replies open their thread at the reply.

## Scope

History is paginated, with jumps to first unread, parent messages and search, pin or saved results. The foreground client polls the inbox every six seconds, the current conversation's latest page every four seconds and an open thread every four seconds. Only an active, unobscured room at its visible latest message advances the read marker. Older windows can page forward or jump to latest. Messages display text and readable `@name` mentions without loading arbitrary remote content.

This client does not include admin controls, video or screen sharing in huddles (use **Open in browser**), presence/typing, editing or deleting messages, rich Markdown editing or rendering, attachment upload/download or GIF playback. CallKit, PushKit and huddle audio need a physical iPhone: the Simulator builds and runs the tests but neither rings nor carries call audio. Replies that also appear in the conversation show the message they answer inline. Files and GIFs are indicated in history; use the web client for their content. Background delivery requires separate APNs setup; the app is not an offline message store.
