# Omnichat for Android

Native Kotlin and Jetpack Compose client for Android 8.0+ (API 26). No hosted Omnichat service, Firebase project, signing secret or WebView is required to chat.

## Build and run

Use JDK 17, Android SDK Platform 36 and Build Tools 35.0.0. Point `ANDROID_HOME` or the ignored `local.properties` (`sdk.dir=…`) at your SDK. Open **this directory** in Android Studio, or from the repository root:

```sh
cd mobile/android
./gradlew testDebugUnitTest assembleDebug lintDebug
# With your chosen emulator or device connected:
./gradlew installDebug
```

Use `gradlew.bat` on Windows. The checked-in Gradle 8.11.1 wrapper verifies the distribution checksum. The first build downloads dependencies from the Gradle, Google and Maven repositories, and the LiveKit SDK's audio routing library (`com.github.davidliu:audioswitch`, the only module the build takes from JitPack). The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. The app targets Android 16 (API 36).

Release builds are unsigned unless you pass a signing key: `-PreleaseKeystore=<path>` and `-PreleaseKeystorePassword=…` (better as the `ORG_GRADLE_PROJECT_releaseKeystorePassword` environment variable), with `-PreleaseKeyAlias` (default `upload`) and `-PreleaseKeyPassword` (default: the keystore's password). For Google Play that key is the upload key; `bundleRelease` builds the App Bundle. The official app's procedure, store listing and Play Console answers are in [Publishing on Google Play](../../docs/google-play.md). If you distribute your own build, use your own application ID and key. Keep local SDK paths, signing files and credentials out of Git.

Huddle audio brings LiveKit's WebRTC libraries for four ABIs (arm64-v8a, armeabi-v7a, x86, x86_64), so the APK is about 35 MB. The build stores native libraries compressed (`useLegacyPackaging`), which roughly halves a universal APK; Android extracts only the device's ABI. For an App Bundle or per-ABI APKs, pass `-PcompressNativeLibs=false`: Google Play then delivers only the device's ABI, uncompressed, which Android loads without extracting a second copy.

## Connect

1. Enter the exact **HTTPS origin** of a server you trust, e.g. `https://chat.example.org:8443`. Match the server’s `APP_URL`, not an `/api` path. Use ASCII DNS names (punycode for international names) or literal IPs. The device must be able to reach it and validate its certificate. Both debug and release builds reject cleartext HTTP, credentials in server addresses, paths, queries, fragments and API redirects. A local HTTP development server needs a trusted HTTPS frontend; `localhost` on a phone does not name your computer.
2. Check the displayed origin before signing in. A workspace name is not proof of identity. Choose **Continue with** your configured provider to sign in through the system browser, or enter your **local Omnichat** email and password. The selected operator receives local credentials; never type an identity provider password into the local form.
3. Filter conversations, create a public channel with **+**, join discoverable channels or start a DM with the compose button. Replies go in threads: the message menu offers **Reply in thread** and reactions. Scroll up to load earlier history; **Latest** follows the conversation again. The conversation menu controls mute and starts, joins or leaves its huddle; the account gear controls Do Not Disturb, push and sign-out.
4. **Sign out and change server** leaves a huddle, clears the local session and drafts, attempts push removal and logs out at the old origin. Sign-out is local first: when offline, remote revocation can fail and a registration may remain until the old session expires. Never share your registration token, cookies or HTTP traces.

The app accepts only the host-only, Secure, HttpOnly Omnichat session cookie. It encrypts the cookie, exact server, account ID, expiry and push registration (the FCM token, whether it asked for rings, how it reaches the server, the server key it sealed for, when it last registered, and its [content keys](#encrypted-notifications)) as one AES-GCM record with an Android Keystore key in no-backup storage. It checks `/api/me` on restore. Passwords, messages and per-conversation and per-thread drafts are not persisted by the app. It refreshes the directory and latest 50 messages about every five seconds while resumed, an open thread about every four seconds, and up to three live huddle notices outside the latest page per refresh. A read cursor advances only when the newest message is visible in the resumed conversation. Older loaded pages are not continuously refreshed; reopen the conversation to reload them.

## Threads and huddles

- **Threads:** tap a message's reply count, or **Reply in thread** in its menu, to open its thread on top of the conversation (Back returns). A reply opens its root's thread with the reply highlighted. The thread shows the root, the replies (**Load more replies** pages through long threads) and a composer. Replies stay in the thread unless **Also send to #channel** (**Also send as direct message** in a DM) is checked; the choice resets after each send. Replies that were also posted to the conversation say so.
- **Huddle notices** show whether the huddle is in progress or ended, who is in it or joined, how long it lasted and who declined, worded like the web app. **Chat** (or the message count) opens the huddle chat, which is the notice's thread. While a huddle is live and the server has calls enabled, **Join** joins it with this phone's audio (**Leave** while you are in it) and **Open in browser** opens the conversation's huddle in the web app in your system browser, for video and screen sharing.

## Huddle audio

When the server has calls enabled, **Join** on a live huddle notice, **Start huddle** or **Join huddle** in the conversation menu, or **Answer** on an incoming huddle joins with audio only through the [LiveKit Android SDK](https://github.com/livekit/client-sdk-android): like the web client, the app asks the server for a short-lived token for the conversation's room (`POST /api/conversations/:id/call`, which must name a `wss://` LiveKit address), connects, publishes the microphone, subscribes to other people's audio (never video or screen sharing) and then lets the server announce the huddle (`/call/connected`, retried after 0.5 and 1.5 seconds); leaving tells the server too (`/call/left`). One huddle runs at a time: joining another leaves the current one. LiveKit knows you by your account, so you are in a huddle on one device at a time: joining on the phone moves you there from a browser, and the other way round.

Unlike the web client, the microphone is **on** when you join, like a phone call. The app asks for microphone access the first time you join or start a huddle and when you turn on push that rings; without it you join muted and can listen. A foreground service keeps the huddle running with the screen off or the app in the background and shows it as an ongoing call with **Hang up** and **Mute**. While you are in a huddle, a bar on every screen opens the call screen: the huddle's title, how long it has run, who is in it, **Mute**, **Speaker**, **Chat**, **Leave** and **Open in browser for video**; in a direct message it also says whom it is calling and who declined or didn't answer. Audio is routed like a phone call: Bluetooth or a wired headset when connected, otherwise the earpiece until you choose the speaker. Signing out leaves the huddle.

The app declares the microphone, notification, audio settings, `phoneCall` and `microphone` foreground service and `MANAGE_OWN_CALLS` permissions; the SDK adds network state and, up to Android 11, Bluetooth for headsets. The app removes the camera and screen capture permissions and service the SDK declares. A device without a microphone can still install it and listen. The first time you join or start a huddle, the app asks for the microphone and, on Android 13 and later, for notifications, which show the ongoing huddle with **Hang up** and **Mute**. Without notifications the huddle still runs, but shows only in the list of running apps.

## Server compatibility

- **Omnichat 0.2.x:** threads open and work; every reply also appears in the conversation. Such a server doesn't know thread-only replies and refuses the first reply meant to stay in its thread (replies also sent to the conversation carry no thread-only field and go through): the app keeps the draft, says that the server shows every thread reply in the conversation, hides the choice for this sign-in and sends the next attempt as a plain reply. Huddle notices show as plain text.
- **Omnichat 0.3.0:** thread-only replies and huddle state. Push registrations don't ask to ring, so an FCM build gets a "Huddle started" alert for every huddle.
- **Omnichat 0.4.0 and later** (advertising `push.rings`): the push registration of an FCM build adds `rings: true`, so new huddles in direct messages ring the phone (below). The app re-registers once when a server starts advertising rings.
- **Omnichat 0.5.0 and later** (advertising `push.encrypted`): [encrypted notifications](#encrypted-notifications) with the sender and text, directly or through the push relay. The app moves an existing registration over at the next foreground.
- Native huddle audio needs a server with calls enabled (`callsEnabled`, any version with LiveKit configured). Huddles on servers before 0.3.0 work, but their notices show no state.

## Single sign-on (OIDC)

Configure and enable the provider on your **server**, not in this project. The Android app uses the server’s `GET /api/config` provider list when `mobileOidc` is `true`. If providers are listed on an older server, the app explains that it needs a server upgrade for SSO. Email/password remains available. No issuer, client ID, secret or deployment hostname belongs in the APK.

The system browser handles provider redirects and returns to the server’s existing HTTPS OIDC callback. The server hands a short-lived, single-use code to `io.github.ricsam.omnichat://oauth/callback`; **do not** register that app URI with the identity provider. The app checks the raw callback endpoint, exact selected origin, state, code format and pending lifetime, then immediately exchanges the code with its private S256 PKCE verifier at the original HTTPS server. The server enforces a two-minute code lifetime. No app cookie is sent to the browser or returned in a URL. See the [API contract](../../docs/api.md).

Cancel from the sign-in screen or choose a provider again to retry. Local sign-in and changing servers discard any pending browser sign-in. The verifier is held only in memory for up to ten minutes: if Android kills the process, restart sign-in. A custom scheme can be claimed by other apps; choose Omnichat if prompted. A code alone cannot establish a session. Signing out of Omnichat does not sign you out of the system browser or identity provider.

## Optional Google push

The default APK has **no Firebase runtime or messaging service**, and asks for notification permission only to show an ongoing huddle. For a push-enabled distribution:

1. Register your application ID (default `io.github.ricsam.omnichat`) with your own Firebase project. Put its Android **client** `google-services.json` in `mobile/android/app/` (ignored). Never put service account credentials in the client. Configure the matching backend per [native push](../../docs/push.md).
2. From this directory run `./gradlew -PwithFcm=true clean testDebugUnitTest assembleDebug lintDebug`, adding the [push relay settings](#push-relay-settings) if your app uses a relay. Pass the same properties to subsequent builds/installs too. `-PwithFcm=true` selects `src/fcm` instead of `src/plain` and applies Google Services only for that build. Use a device with Google Play services.
3. Sign in, open **Account → Push on this device**, review the server and account and grant permission. The switch is offered only when the server can reach this build (below). Messaging auto-init and analytics collection are disabled. New consent rotates the Firebase registration and installation before registering a token with that server. Refreshed tokens are reconciled on the next foreground sync, not blindly forwarded by a background callback. Opt-out, logout and server changes cancel alerts, delete the content keys and attempt to revoke the registration.

The app picks the first of these that applies to the server's `GET /api/config` ([protocol](../../docs/push-protocol.md#what-a-server-advertises)), each time it returns to the foreground:

1. **Direct, encrypted** (Omnichat 0.5.0 and later): the server's own Firebase account names this app's package (`push.fcm.packageName`). The app registers its FCM token with a content key.
2. **Relay** (0.5.0 and later): the server delivers through exactly the relay URL compiled into this build. The app registers a sealed registration with a content key, never its token.
3. **Legacy** (before 0.5.0): the server reports `push.android`. The app registers its token, and gets generic plaintext pushes as before.
4. Otherwise the server can't reach this build, and the app offers no push.

FCM is best effort. Omnichat sends **data-only** payloads. Tapping an alert uses a private activity and rechecks the server, account, `/api/me` and current conversation membership before opening fresh history at the message, or, for a reply kept in its thread, the conversation and then that thread with the reply highlighted. It never follows notification URLs.

### Push relay settings

A relay lets servers without a Firebase account of their own reach an app: the official relay at `https://push.omnichat.fyi` holds the official app's Firebase account. A build uses only the relay compiled into it, never one a server names. Both Gradle properties are empty by default, which turns relay mode off:

- `pushRelayUrl`: the relay's exact origin, character for character as servers report it in `push.relay.url` (`PUSH_RELAY_URL`).
- `pushRelayKey`: the relay's public key, `<key ID>:<base64url of the 65-byte uncompressed P-256 point>`.

Official builds of `io.github.ricsam.omnichat`, with the official `google-services.json`, pass the [official values](../../docs/push-protocol.md#official-values):

```sh
./gradlew -PwithFcm=true -PpushRelayUrl=https://push.omnichat.fyi \
  -PpushRelayKey=1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs \
  clean testDebugUnitTest assembleDebug lintDebug
```

They can also come from `~/.gradle/gradle.properties` or the `ORG_GRADLE_PROJECT_pushRelayUrl` and `ORG_GRADLE_PROJECT_pushRelayKey` environment variables. The build fails if only one is set or either is malformed, and the unit tests check that the compiled key is a P-256 point. They become `BuildConfig.PUSH_RELAY_URL` and `BuildConfig.PUSH_RELAY_KEY`. The official relay can't reach other apps: if you build your own app, use your own application ID and Firebase project, and either configure direct push on your servers or run your own relay with your own relay key.

### Encrypted notifications

With a server from 0.5.0, notifications are end-to-end encrypted between that server and this phone ([protocol](../../docs/push-protocol.md)). The server still reads everything, as for any message; Google and the relay can't read what a notification says.

- **Content keys:** turning push on makes a content key on the phone (32 bytes from `SecureRandom` and a random ID of 8 base64url characters), sent with the registration over the signed-in HTTPS connection and kept in the encrypted session record. Refreshes keep it. A new FCM token, server key or delivery path, or a key older than 30 days, gets a new one: the app saves it before it registers, and keeps the previous key, which notifications already on their way still use, until 24 hours after the server confirmed the new one. Opt-out and sign-out delete every key.
- **Sealed registration (relay):** the app seals `{"v":1,"app":"<package>","platform":"android","token":"<FCM token>","server":"<push.relay.serverKey>","iat":<seconds>}` for the compiled relay key with HPKE (RFC 9180: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM, plain JCA), and sends it with the token's SHA-256. The server never sees the token; the relay opens the registration and pushes only for the server whose key is in it.
- **Refresh:** an encrypted registration is renewed at launch, when the app returns to the foreground more than 24 hours after its last registration, after a failed attempt, and whenever the FCM token, the server's key (`push.relay.serverKey`), the delivery path or rings change. The relay refuses registrations older than 60 days. Refresh failures are quiet: the next foreground tries again.
- **Receiving:** the app decrypts with the key the push names (AES-256-GCM, the key ID authenticated), then checks that the server and account are the signed-in ones. Alerts show the server's title and text, such as "#general" and "Alice: Are we shipping today?", in one notification per conversation, and one per thread for replies kept in their thread, that lists its latest messages until you dismiss or tap it, hidden on a secure lock screen. Rings show the caller at once. A push for this sign-in that doesn't decrypt shows "New notification" (a ring or ring-stop shows nothing); one that names a key the phone no longer has, or another account, shows nothing. Once a phone has given its server a key, it ignores plaintext pushes.
- **Who sees what:** Google sees the FCM token, timing, size in 256-byte steps and whether a push is an alert, a call or a cancel. The relay sees the same, plus the server's signing key and IP address. Neither sees message text, names or Omnichat IDs.

With servers before 0.5.0 (legacy), Google receives delivery metadata including server, user, conversation and message IDs, the push kind and, for thread-only replies, the thread root ID. The app checks the opted-in, unexpired server/account before displaying a generic local alert: "Huddle started" for huddles, "New message" otherwise.

### Incoming huddles (rings)

With a server that advertises `push.rings`, a new huddle in a direct message or group DM rings an FCM build like a phone call, for at most 30 seconds: an incoming call notification on the **Huddle calls** channel (ringtone, vibration, repeating until handled; a call style notification with **Answer** and **Decline** on Android 12 and later) and a full-screen incoming huddle screen that also shows over the lock screen. An encrypted ring names the caller at once: the person who started it, or "Huddle with …" in a group DM. Otherwise it names nobody ("Omnichat huddle") until the app has fetched the huddle notice through the authenticated API. On the lock screen the caller's name is visible, as for phone calls.

The phone rings only while the huddle is live, you haven't joined or declined it, it is in a direct message you belong to and it started less than a minute ago (a phone clock far ahead of the server's can make every ring look stale), checking again every few seconds while the screen shows. **Answer** joins the huddle with audio (unlocking opens it in the app), **Decline** tells the server, which stops your other devices and tabs ringing too. A `ring-stop` push, sent when you join or decline elsewhere or the huddle ends, ends a ring that still rings and shows nothing; it never ends a huddle you answered. While you are in a huddle, or with the Huddle calls channel turned off, a ring arrives as an ordinary "Huddle started" alert. On Android 14 and later Android may deny full-screen notifications: **Account** then offers a shortcut to allow them, and the phone still rings with a notification. Distributors on Google Play must declare the app's full-screen intent and `phoneCall` foreground service use in the Play Console.

## Scope and verification

The client supports existing public/private channels and individual/group DMs, new public channels and one-to-one DMs, chronological text chat, inline reply previews, threads with thread-only replies, reactions, unread/mention counts, mute and DND, huddles with audio, and (FCM builds) ringing for direct message huddles. It displays mention labels and shows attachment names, GIF and huddle notices (with live huddle state) without requesting external media. Use the web app for full Markdown rendering and mention composition, media and uploads, video and screen sharing in huddles, editing/deleting, library views, search, pins and saves, live typing/presence, private/group creation and administration. There is no offline outbox or background polling; threads and huddle state refresh only while the app is open.

The JVM tests use a local HTTPS server with a test-only trust root; they cover origin, cookie and redirect boundaries, PKCE generation, callback injection, cancellation, replay and exchange, identity and notification checks, API payloads (threads, thread-only replies, decline, the huddle join protocol and its retries, `wss://` call addresses, push registration with and without rings, bounded error reasons), page and thread merging, huddle notice and call wording, ring decisions and their bookkeeping, and push kinds and tap routing. Encrypted push is tested against the vectors shared with the server and the iOS app ([push-vectors.json](../../tests/fixtures/push-vectors.json)): HPKE with RFC 9180's P-256 vectors, the shared sealed registrations byte for byte, payload decryption, FCM data into notifications with their title, text and caller, mode selection, request bodies, key retention and refresh rules. A test writes registrations this app sealed to [push-sealed-android.json](../../tests/fixtures/push-sealed-android.json), which the relay's TypeScript tests open (`-PwritePushFixture=true` writes it anew; other runs check it). They do not prove device behavior: audio, audio routing (earpiece, speaker, Bluetooth), the foreground service, ringing, the full-screen screen over the lock screen, answering while locked, FCM delivery and how notifications look need a real device. Before distributing, exercise rotation/relaunch, switch between two test servers, verify read counts while backgrounded and scrolled up, open threads from notifications for thread-only replies, run huddles with the screen off, and test delivery (direct and through the relay), rings and opt-out from a second account on a correctly provisioned device. See the [API contract](../../docs/api.md).
