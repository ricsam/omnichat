# Omnichat for Android

Native Kotlin and Jetpack Compose client for Android 8.0+ (API 26). No hosted Omnichat service, Firebase project, signing secret or WebView is required to chat.

## Build and run

Use JDK 17, Android SDK Platform 35 and Build Tools 35.0.0. Point `ANDROID_HOME` or the ignored `local.properties` (`sdk.dir=…`) at your SDK. Open **this directory** in Android Studio, or from the repository root:

```sh
cd mobile/android
./gradlew testDebugUnitTest assembleDebug lintDebug
# With your chosen emulator or device connected:
./gradlew installDebug
```

Use `gradlew.bat` on Windows. The checked-in Gradle 8.11.1 wrapper verifies the distribution checksum. The first build downloads dependencies from the Gradle, Google and Maven repositories, and the LiveKit SDK's audio routing library (`com.github.davidliu:audioswitch`, the only module the build takes from JitPack). The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. `./gradlew assembleRelease` produces an **unsigned** release; use your own application ID and signing setup for distribution. Keep local SDK paths, signing files and credentials out of Git.

Huddle audio brings LiveKit's WebRTC libraries for four ABIs (arm64-v8a, armeabi-v7a, x86, x86_64), so the APK is about 35 MB. The build stores native libraries compressed (`useLegacyPackaging`), which roughly halves a universal APK; Android extracts only the device's ABI. If you distribute per-ABI APKs or an App Bundle, turn that off in `app/build.gradle.kts`.

## Connect

1. Enter the exact **HTTPS origin** of a server you trust, e.g. `https://chat.example.org:8443`. Match the server’s `APP_URL`, not an `/api` path. Use ASCII DNS names (punycode for international names) or literal IPs. The device must be able to reach it and validate its certificate. Both debug and release builds reject cleartext HTTP, credentials in server addresses, paths, queries, fragments and API redirects. A local HTTP development server needs a trusted HTTPS frontend; `localhost` on a phone does not name your computer.
2. Check the displayed origin before signing in. A workspace name is not proof of identity. Choose **Continue with** your configured provider to sign in through the system browser, or enter your **local Omnichat** email and password. The selected operator receives local credentials; never type an identity provider password into the local form.
3. Filter conversations, create a public channel with **+**, join discoverable channels or start a DM with the compose button. The message menu offers replies, **Reply in thread** and reactions. Scroll up to load earlier history; **Latest** follows the conversation again. The conversation menu controls mute and starts, joins or leaves its huddle; the account gear controls Do Not Disturb, push and sign-out.
4. **Sign out and change server** leaves a huddle, clears the local session and drafts, attempts push removal and logs out at the old origin. Sign-out is local first: when offline, remote revocation can fail and a registration may remain until the old session expires. Never share your registration token, cookies or HTTP traces.

The app accepts only the host-only, Secure, HttpOnly Omnichat session cookie. It encrypts the cookie, exact server, account ID, expiry and optional push token (and whether that registration asked for rings) as one AES-GCM record with an Android Keystore key in no-backup storage. It checks `/api/me` on restore. Passwords, messages and per-conversation and per-thread drafts are not persisted by the app. It refreshes the directory and latest 50 messages about every five seconds while resumed, an open thread about every four seconds, and up to three live huddle notices outside the latest page per refresh. A read cursor advances only when the newest message is visible in the resumed conversation. Older loaded pages are not continuously refreshed; reopen the conversation to reload them.

## Threads and huddles

- **Threads:** tap a message's reply count, or **Reply in thread** in its menu, to open its thread on top of the conversation (Back returns). A reply opens its root's thread with the reply highlighted. The thread shows the root, the replies (**Load more replies** pages through long threads) and a composer. Replies stay in the thread unless **Also send to #channel** (**Also send as direct message** in a DM) is checked; the choice resets after each send. Replies that were also posted to the conversation say so. **Reply** in a thread quotes a reply there.
- **Huddle notices** show whether the huddle is in progress or ended, who is in it or joined, how long it lasted and who declined, worded like the web app. **Chat** (or the message count) opens the huddle chat, which is the notice's thread. While a huddle is live and the server has calls enabled, **Join** joins it with this phone's audio (**Leave** while you are in it) and **Open in browser** opens the conversation's huddle in the web app in your system browser, for video and screen sharing.

## Huddle audio

When the server has calls enabled, **Join** on a live huddle notice, **Start huddle** or **Join huddle** in the conversation menu, or **Answer** on an incoming huddle joins with audio only through the [LiveKit Android SDK](https://github.com/livekit/client-sdk-android): like the web client, the app asks the server for a short-lived token for the conversation's room (`POST /api/conversations/:id/call`, which must name a `wss://` LiveKit address), connects, publishes the microphone, subscribes to other people's audio (never video or screen sharing) and then lets the server announce the huddle (`/call/connected`, retried after 0.5 and 1.5 seconds); leaving tells the server too (`/call/left`). One huddle runs at a time: joining another leaves the current one.

Unlike the web client, the microphone is **on** when you join, like a phone call. The app asks for microphone access the first time you join or start a huddle and when you turn on push that rings; without it you join muted and can listen. A foreground service keeps the huddle running with the screen off or the app in the background and shows it as an ongoing call with **Hang up** and **Mute**. While you are in a huddle, a bar on every screen opens the call screen: the huddle's title, how long it has run, who is in it, **Mute**, **Speaker**, **Chat**, **Leave** and **Open in browser for video**; in a direct message it also says whom it is calling and who declined or didn't answer. Audio is routed like a phone call: Bluetooth or a wired headset when connected, otherwise the earpiece until you choose the speaker. Signing out leaves the huddle.

The app declares the microphone, audio settings, `phoneCall` and `microphone` foreground service and `MANAGE_OWN_CALLS` permissions; the SDK adds network state and, up to Android 11, Bluetooth for headsets. The app removes the camera and screen capture permissions and service the SDK declares. A device without a microphone can still install it and listen. On Android 13 and later the build without push has no notification permission, so its ongoing huddle shows only in the list of running apps, not among the notifications.

## Server compatibility

- **Omnichat 0.2.x:** threads open and work; every reply also appears in the conversation. Such a server doesn't know thread-only replies and refuses the first reply meant to stay in its thread (replies also sent to the conversation carry no thread-only field and go through): the app keeps the draft, says that the server shows every thread reply in the conversation, hides the choice for this sign-in and sends the next attempt as a plain reply. Huddle notices show as plain text.
- **Omnichat 0.3.0:** thread-only replies and huddle state. Push registrations don't ask to ring, so an FCM build gets a "Huddle started" alert for every huddle.
- **Newer servers advertising `push.rings`:** the push registration of an FCM build adds `rings: true`, so new huddles in direct messages ring the phone (below). The app re-registers once when a server starts advertising rings.
- Native huddle audio needs a server with calls enabled (`callsEnabled`, any version with LiveKit configured). Huddles on servers before 0.3.0 work, but their notices show no state.

## Single sign-on (OIDC)

Configure and enable the provider on your **server**, not in this project. The Android app uses the server’s `GET /api/config` provider list when `mobileOidc` is `true`. If providers are listed on an older server, the app explains that it needs a server upgrade for SSO. Email/password remains available. No issuer, client ID, secret or deployment hostname belongs in the APK.

The system browser handles provider redirects and returns to the server’s existing HTTPS OIDC callback. The server hands a short-lived, single-use code to `io.github.ricsam.omnichat://oauth/callback`; **do not** register that app URI with the identity provider. The app checks the raw callback endpoint, exact selected origin, state, code format and pending lifetime, then immediately exchanges the code with its private S256 PKCE verifier at the original HTTPS server. The server enforces a two-minute code lifetime. No app cookie is sent to the browser or returned in a URL. See the [API contract](../../docs/api.md).

Cancel from the sign-in screen or choose a provider again to retry. Local sign-in and changing servers discard any pending browser sign-in. The verifier is held only in memory for up to ten minutes: if Android kills the process, restart sign-in. A custom scheme can be claimed by other apps; choose Omnichat if prompted. A code alone cannot establish a session. Signing out of Omnichat does not sign you out of the system browser or identity provider.

## Optional Google push

The default APK has **no Firebase runtime, messaging service or notification permission**. For a push-enabled distribution:

1. Register your application ID (default `io.github.ricsam.omnichat`) with your own Firebase project. Put its Android **client** `google-services.json` in `mobile/android/app/` (ignored). Never put service account credentials in the client. Configure the matching backend per [native push](../../docs/push.md).
2. From this directory run `./gradlew -PwithFcm=true clean testDebugUnitTest assembleDebug lintDebug`. Pass `-PwithFcm=true` to subsequent builds/installs too. This selects `src/fcm` instead of `src/plain` and applies Google Services only for that build. Use a device with Google Play services.
3. Sign in, open **Account → Push on this device**, review the server and account and grant permission. The switch is offered only for a configured client and server. Messaging auto-init and analytics collection are disabled. New consent rotates the Firebase registration and installation before registering a token with that server. Refreshed tokens are reconciled on the next foreground sync, not blindly forwarded by a background callback. Opt-out, logout and server changes cancel alerts and attempt to revoke the token.

FCM is best effort. Google receives delivery metadata including server, user, conversation and message IDs, the push kind and, for thread-only replies, the thread root ID. Omnichat sends **data-only** payloads. The app checks the opted-in, unexpired server/account before displaying a generic local alert: "Huddle started" for huddles, "New message" otherwise. Tapping an alert uses a private activity and rechecks the server, account, `/api/me` and current conversation membership before opening fresh history at the message, or, for a reply kept in its thread, the conversation and then that thread with the reply highlighted. It never follows notification URLs.

### Incoming huddles (rings)

With a server that advertises `push.rings`, a new huddle in a direct message or group DM rings an FCM build like a phone call, for at most 30 seconds: an incoming call notification on the **Huddle calls** channel (ringtone, vibration, repeating until handled; a call style notification with **Answer** and **Decline** on Android 12 and later) and a full-screen incoming huddle screen that also shows over the lock screen. It names nobody ("Omnichat huddle") until the app has fetched the huddle notice through the authenticated API; then it shows the person who started it, or "Huddle with …" in a group DM. On the lock screen the caller's name is visible, as for phone calls.

The phone rings only while the huddle is live, you haven't joined or declined it, it is in a direct message you belong to and it started less than a minute ago (a phone clock far ahead of the server's can make every ring look stale), checking again every few seconds while the screen shows. **Answer** joins the huddle with audio (unlocking opens it in the app), **Decline** tells the server, which stops your other devices and tabs ringing too. A `ring-stop` push, sent when you join or decline elsewhere or the huddle ends, ends a ring that still rings and shows nothing; it never ends a huddle you answered. While you are in a huddle, or with the Huddle calls channel turned off, a ring arrives as an ordinary "Huddle started" alert. On Android 14 and later Android may deny full-screen notifications: **Account** then offers a shortcut to allow them, and the phone still rings with a notification. Distributors on Google Play must declare the app's full-screen intent and `phoneCall` foreground service use in the Play Console.

## Scope and verification

The client supports existing public/private channels and individual/group DMs, new public channels and one-to-one DMs, chronological text chat, inline reply previews, threads with thread-only replies, reactions, unread/mention counts, mute and DND, huddles with audio, and (FCM builds) ringing for direct message huddles. It displays mention labels and shows attachment names, GIF and huddle notices (with live huddle state) without requesting external media. Use the web app for full Markdown rendering and mention composition, media and uploads, video and screen sharing in huddles, editing/deleting, library views, search, pins and saves, live typing/presence, private/group creation and administration. There is no offline outbox or background polling; threads and huddle state refresh only while the app is open.

The JVM tests use a local HTTPS server with a test-only trust root; they cover origin, cookie and redirect boundaries, PKCE generation, callback injection, cancellation, replay and exchange, identity and notification checks, API payloads (threads, thread-only replies, decline, the huddle join protocol and its retries, `wss://` call addresses, push registration with and without rings, bounded error reasons), page and thread merging, huddle notice and call wording, ring decisions and their bookkeeping, and push kinds and tap routing. They do not prove device behavior: audio, audio routing (earpiece, speaker, Bluetooth), the foreground service, ringing, the full-screen screen over the lock screen and answering while locked need a real device. Before distributing, exercise rotation/relaunch, switch between two test servers, verify read counts while backgrounded and scrolled up, open threads from notifications for thread-only replies, run huddles with the screen off, and test delivery, rings and opt-out from a second account on a correctly provisioned device. See the [API contract](../../docs/api.md).
