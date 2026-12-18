# Omnichat for iOS

Native SwiftUI app for iPhone and iPad (iOS 18+). Open `Omnichat.xcodeproj` in Xcode 26 or newer, select the shared **Omnichat** scheme and an iOS Simulator, then Run. The only third-party code is the [LiveKit Swift SDK](https://github.com/livekit/client-sdk-swift) for huddles, which Swift Package Manager resolves at the exact versions in `Package.resolved` (the first resolve downloads about 750 MB, mostly LiveKit's WebRTC framework for every Apple platform). No package generation, signing team, baked-in server or push configuration is needed. The wordmark, coastal illustrations, icon and portraits are derived from this repository's `public/` assets.

## Connect

1. Start an Omnichat server as described in the [root README](../../README.md), or get the address from your administrator. Use a server you trust: it receives your messages, your password if you choose local sign-in and, only if you turn on push, your APNs and PushKit device tokens (through the push relay, only a hash of them).
2. Enter the **origin** matching the server's `APP_URL` (for example `https://chat.example.org:8443`). Use a valid TLS certificate, no `/api` suffix, URL credentials, path, query, fragment or redirect. For a local Mac server only, a Debug build in Simulator also accepts `http://127.0.0.1:3000` if `APP_URL` uses exactly that origin. `localhost` is not interchangeable. Release builds require HTTPS.
3. Check the displayed origin, then choose a provider or enter the email and password of an existing local account. Choose a conversation, tap a public channel to join it, or use compose for a channel or group DM. On a server with workspaces, the inbox shows one workspace at a time: tap its name to switch ([Workspaces](#workspaces)). Replies go in threads: the message menu includes **Reply in thread**, reactions, save and pin. The conversation menu includes **Start huddle** (or **Join huddle**), mute and pinned messages. Tap your avatar for Do Not Disturb, push settings, sign out or **Change server**.

Only one account is active at a time. Requests use a private ephemeral `URLSession`, reject redirects and set `Origin` on mutations. The session cookie is extracted only at login and sent manually only to the same origin including the port. The app persists a single server/user/session record in the device-only iOS Keychain, readable after the first unlock since the phone started so that a locked phone can answer or decline a huddle (records from older builds move to that class on the next start), and revalidates it via `/api/me`. The password is not stored. Drafts are in memory per conversation and per thread; sign-out, session expiration and changing servers discard them. The app's preferences hold only the workspace you chose last on each server, under a key derived from the origin and user ID, which isn't a secret and stays after sign-out (see [Workspaces](#workspaces)). With encrypted push on, a second Keychain record, in a group the app shares with its Notification Service Extension, holds only the notification content keys and the signed-in origin and user ID (see [Push notifications](#push-notifications)). If fully unsigned Simulator binaries lack a Keychain entitlement, their session and push record are also memory-only; regular Xcode Simulator runs use Keychain. Device builds never fall back to another store.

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

The Simulator's local ad hoc identity (`-`) needs no Apple account or personal certificate and exercises the Keychain, including the group shared with the extension. For a fully unsigned test run use `CODE_SIGNING_ALLOWED=NO` instead of `CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=`. Add `OMNICHAT_PUSH=YES` to build and test the push code paths. Tests use synthetic data, an in-process `URLProtocol`, fakes for CallKit and LiveKit and separate test Keychain services, not a live server, relay, LiveKit, CallKit or APNs. The push tests also check the vectors in [push-vectors.json](../../tests/fixtures/push-vectors.json), which the test bundle copies from the repository, and the registrations in [push-sealed-ios.json](../../tests/fixtures/push-sealed-ios.json), which the relay's tests open to check that CryptoKit's HPKE and theirs agree. To seal new ones, run the tests in a Simulator with `TEST_RUNNER_OMNICHAT_WRITE_SEALED_FIXTURE=1` in the environment.

## Push notifications

Default builds don't ask for notifications. A push build sets these build settings, in Xcode (the project's user-defined settings) or on the `xcodebuild` command line:

| Setting                   | Default            | Meaning                                                                                                                          |
| ------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `OMNICHAT_PUSH`           | `NO`               | `YES` compiles push in (the `OMNICHAT_PUSH` condition) and signs the app with `OmnichatPush.entitlements`, which adds `aps-environment` |
| `OMNICHAT_BUNDLE_ID`      | `org.omnichat.ios` | The app's bundle ID. The Notification Service Extension is `<bundle ID>.notifications`, the tests `<bundle ID>.tests`              |
| `OMNICHAT_PUSH_RELAY_URL` | empty              | The push relay this build trusts, as an exact origin such as `https://push.omnichat.fyi`. Empty for none                          |
| `OMNICHAT_PUSH_RELAY_KEY` | empty              | The relay's public key, `<key ID>:<base64url of the uncompressed P-256 point>`                                                    |

Choose the bundle ID with `OMNICHAT_BUNDLE_ID`. `PRODUCT_BUNDLE_IDENTIFIER` on the command line would also rename the extension and the Swift packages. The relay settings reach the app through its Info.plist (`Info.plist` and `Debug.plist`). In an `.xcconfig` file, `//` starts a comment: write `OMNICHAT_PUSH_RELAY_URL = https:/$()/push.example.org`. A URL cut short leaves the build without a relay. The official build for the App Store and TestFlight passes the [official values](../../docs/push-protocol.md#official-values):

```sh
xcodebuild -project Omnichat.xcodeproj -scheme Omnichat -configuration Release \
  -destination 'generic/platform=iOS' -archivePath Omnichat.xcarchive \
  OMNICHAT_PUSH=YES OMNICHAT_BUNDLE_ID=io.github.ricsam.omnichat \
  OMNICHAT_PUSH_RELAY_URL=https://push.omnichat.fyi \
  OMNICHAT_PUSH_RELAY_KEY=1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs \
  DEVELOPMENT_TEAM=<team> CURRENT_PROJECT_VERSION=<build> archive
```

Signing needs App IDs for the app, with **Push Notifications**, and for `<bundle ID>.notifications`; automatic signing registers both. Both targets use Keychain Sharing, which needs no App ID capability. If you build your own app for your own servers, use your own bundle ID and team, and either give your servers your APNs key (direct delivery, [push setup](../../docs/push.md)) or run your own relay with your own key. Never include a provider key, profile or signing credential in this repository or the app.

When the server can reach this build, **Enable push on this device** appears in Account. It asks for notification permission and, on servers that advertise `push.rings`, the microphone. The app then registers in the first of these ways that the server's `/api/config` allows ([protocol](../../docs/push-protocol.md#what-a-server-advertises)):

1. **Direct:** the server has its own APNs key for this bundle ID and APNs environment (`production` for TestFlight and App Store builds, `sandbox` for development-signed ones). The app sends its APNs token, and on servers that ring its PushKit token, with a content key.
2. **Relay:** the server delivers through the relay compiled into this build, at exactly that URL. The app seals its tokens, the server's key and the time for the relay's public key (HPKE: P-256, HKDF-SHA256, AES-256-GCM), and sends the server only that registration, the token's SHA-256 and a content key. Account says that notifications go through the Omnichat push relay and Apple, which see only encrypted content. The app never uses a relay or key that a server names.
3. **Legacy:** a server before 0.5.0 with its own APNs key gets the raw tokens, as before, and sends plaintext notifications with generic text.

Otherwise the server can't reach this app, and Account says so.

With direct and relay delivery, the server encrypts each notification for the device's content key: 32 random bytes from CryptoKit, with a random 8-character ID. The **OmnichatNotifications** Notification Service Extension decrypts it and shows the sender and text, grouped by conversation. It acts only on a notification for the signed-in origin and user. Anything it can't decrypt keeps the generic "New notification", for example on a phone not unlocked since it started: the extension can't drop an alert. It links none of the app's frameworks. The app and the extension share the Keychain group `$(AppIdentifierPrefix)$(OMNICHAT_BUNDLE_ID).shared`, which holds only the push record: the content keys and the signed-in origin and user ID, readable after the first unlock. The session stays in the app's own group, listed first, where earlier builds stored it.

A key lasts while its registration is refreshed. The app makes a new key for each opt-in, sign-in and new server key, and keeps a replaced key for another 24 hours, so that notifications already on their way still decrypt. Disabling push and signing out delete every key. The app registers again, with a fresh seal for the relay: at launch, when PushKit's token changes, and when it returns to the foreground if its registration is a day old or the server's push settings changed (it fetches `/api/config` again then). The relay forgets registrations older than 60 days.

Disabling push deletes this device's registration from the server: through the relay by the token's hash, so that the server never learns the token. Sign-out always attempts server revocation, but if the server is unreachable only local sign-out can be guaranteed. A notification tap must match the signed-in origin and user exactly; the app decrypts a notification the extension couldn't. The client then refreshes membership before opening the supplied conversation and message IDs, or for a thread-only reply its thread; it never navigates to a URL from a notification. No background processing entitlement is needed. The app's Info.plist (`Info.plist` for Release, `Debug.plist` for Debug) declares the background modes `audio`, `voip` and `remote-notification`, the microphone purpose string, and the camera purpose string iOS shows the first time you turn on your camera in a huddle. The same APNs key and `aps-environment` entitlement deliver VoIP pushes to the topic `<bundle ID>.voip`.

CallKit isn't allowed in China mainland: distributors exclude that App Store storefront.

## Threads and huddles

A message with replies shows its reply count. Tap it, or choose **Reply in thread** in the message menu, to open the thread above the conversation; Back returns there. A reply opens its root's thread with itself highlighted. The thread shows the root, a reply count, then every reply oldest first, with **Load more replies** for long threads, and refreshes about every four seconds while it is open. Replies stay in the thread unless you turn on **Also send to #channel** (**Also send as direct message** in a DM) under the composer; the option turns off again after each send. Replies that were also sent say so. Reactions, save and pin work as in the conversation, and each thread keeps its own draft.

Huddle notices show whether the huddle is in progress or has ended, who is in it or joined, how long it lasted and who declined. **Chat**, or the message count, opens the huddle chat, which is the notice's thread. Notices in the latest page update with the conversation's poll; live notices further up are refreshed up to three at a time.

A notification for a thread-only reply opens the conversation, then the thread with that reply highlighted. Search, saved and pinned results that are thread-only replies open their thread the same way, and so does a quote of a thread-only reply in the conversation.

## Workspaces

On a server with workspaces (0.7.0 or later), one account can be in several workspaces, with a role in each, as in Slack. The inbox shows one of them, titled with its name: its joined channels, its direct messages and the public channels you can join. When you're in more than one workspace, or can join one, tap the title (**Switch workspace**): the menu marks the current workspace with a checkmark, shows each other one's mentions, or a dot when a conversation you haven't muted has unread messages, and offers **Join {name}** for each workspace open to you, which joins it and shows it. A dot next to the title says that another workspace has unread messages. The app remembers the workspace you chose for each server and account, and shows your first one when you're no longer in it. A notification, or a link to a message in another workspace, switches to that workspace before opening the conversation. In no workspace at all, for example after being removed from the last one, the inbox says "You're not in a workspace yet" and lists the workspaces you can join; Account still signs out.

Compose, search and saved messages stay in the current workspace. Compose lists its members, you first for notes to yourself, and offers a channel only where you may create one: owners and admins always, members unless the workspace leaves it to owners and admins, guests never. A channel's name appears as the server stores it while you type, in lowercase with hyphens for spaces. A channel's topic shows under its name.

Archived channels are read-only. They're left out of the inbox but still open from notifications, search and links, where "This channel is archived. Its history is read-only." replaces the composer, also in threads: you can read and save messages, but not react, pin, reply or start or join a huddle. Where only channel managers, owners and admins may post, everyone else sees "Only channel managers, owners and admins can post in #name. You can still reply in threads." instead of the composer, and **Also send to #channel** stays off. When the server refuses an action, the app shows its reason, such as "A channel with this name already exists". Workspace and channel administration is in the web client.

## Huddles

When the server has calls enabled (`callsEnabled`), a live huddle notice offers **Join**, which joins on this phone, or **Leave** while the phone is in it, and **Open in browser**, which opens `/{channels|dm}/{conversation}/huddle` at the signed-in origin in the system browser, where you can share your screen. The conversation menu offers **Start huddle**, or **Join huddle** while a live notice is loaded. The phone is in one huddle at a time: joining another leaves the current one. LiveKit knows you by your account, so you are in a huddle on one device at a time: joining on the phone moves you there from a browser, and the other way round.

A huddle is a CallKit call, like a phone call: the microphone is on, and the system call screen, the lock screen, the Dynamic Island and headsets can mute and hang up. The app joins the way the web client does (`POST /call`, a LiveKit connection to an encrypted `wss://` media server, then `POST /call/connected`, retried after 409 or 503, and `POST /call/left` after leaving), and receives everyone's audio (a shared screen's sound included) and the video of their cameras and shared screens. The first Join asks for the microphone; without it the phone joins muted and says how to allow it in Settings. While the phone is in a huddle, a bar above the app shows it with Mute and Leave (and **Camera on** while others can see you); tap it for the huddle screen with the time since it started (or "Calling Jamie…" in a direct message nobody else joined yet), everyone as tiles, and Mute, **Video**, **Flip** while the camera is on, audio output, Chat and Leave, and **Open in browser to share your screen**: sharing your own screen stays in the web app. Signing out leaves the huddle.

Each tile shows a person's camera, or their initials while it is off, with their name, a mark when their microphone is off and a frame while they speak. Up to two people share one column, up to six fill a two-column grid, and more scroll; a wider screen uses more columns. A screen someone shares from a browser takes the focus, shown whole, with everyone in a strip below it. The camera is **off** when you join, also when you answer a ring, which CallKit shows as an audio call (`hasVideo` stays false). iOS asks for the camera the first time you turn it on; without it the huddle goes on and the screen says how to allow it in Settings. Turning the camera on moves the sound from the receiver to the speaker, as in other video calls. iOS doesn't let apps use the camera in the background: when the app leaves the foreground, the camera pauses (others see your initials) and comes back when you return, if it was on; the CallKit audio keeps going. Video flows only for tiles on screen (LiveKit adaptive stream) and the phone sends only the video layers someone watches (dynacast).

In push builds (`OMNICHAT_PUSH`) on servers that advertise `push.rings`, a new huddle in a direct message or group direct message rings the phone through PushKit and CallKit, even when it is locked, with the huddle ring tone, for up to 30 seconds. The call screen names the person who started it ("Huddle with …" in a group direct message) at once with encrypted push, else first "Omnichat huddle", and again once the app has checked the huddle with the signed-in session. A ring that doesn't decrypt or isn't for the signed-in server, user and push consent ends at once. The phone stops ringing when the huddle ends or its notice is deleted, when you join or decline on another device (also through the server's `ring-stop` background push), after 30 seconds, or when the push arrived more than a minute after the huddle started. **Accept** joins with audio and the camera off; **Decline** declines the huddle, which also stops it ringing on your other devices and tells the caller. A `ring-stop` never ends a huddle this phone answered.

## Server compatibility

- **0.2.x:** huddle notices appear as their plain text; **Start huddle** in the conversation menu still joins the conversation's huddle with audio, without its chat. Threads open and refresh, but these servers keep every reply in the conversation and reject thread-only replies. The first thread reply sent without **Also send…** is refused; the app keeps the draft, says "This server shows every thread reply in the conversation. Send again to post it there." and for the rest of the session sends thread replies to the conversation without the option.
- **0.3.0:** huddle state and chat, native audio, and thread-only replies. Its notifications don't name a reply's thread, so a thread-only reply's notification opens the conversation at the thread's root, and it sends a single huddle notification instead of ringing.
- **0.4.0 and later** (advertising `push.rings` in `/api/config`): huddles in direct messages ring push-enabled phones, and notifications for thread-only replies open their thread at the reply.
- **0.5.0 and later** (advertising `push.encrypted`): notifications show the sender and text, encrypted for the phone, rings name the caller at once, and servers without their own APNs key deliver through the push relay.
- **0.7.0 and later** (answering `GET /api/workspaces`): [workspaces](#workspaces), archived channels and channels where only managers post. Earlier servers answer 404 there, and the app lists every conversation as before, without a switcher.

## Scope

History is paginated, with jumps to first unread, parent messages and search, pin or saved results. The foreground client polls the inbox every six seconds (the directory and workspaces every 30 seconds), the current conversation's latest page every four seconds and an open thread every four seconds. Only an active, unobscured room at its visible latest message advances the read marker. Older windows can page forward or jump to latest. Messages display text and readable `@name` mentions without loading arbitrary remote content.

This client does not include admin controls, sharing your screen in huddles (use **Open in browser**), presence/typing, editing or deleting messages, rich Markdown editing or rendering, attachment upload/download or GIF playback. CallKit, PushKit, huddle audio and the camera need a physical iPhone: the Simulator builds and runs the tests but neither rings, carries call audio nor has a camera. Replies that also appear in the conversation show the message they answer inline. Files and GIFs are indicated in history; use the web client for their content. Background delivery requires separate APNs setup; the app is not an offline message store.
