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

Use `gradlew.bat` on Windows. The checked-in Gradle 8.11.1 wrapper verifies the distribution checksum. The first build downloads dependencies from the Gradle, Google and Maven repositories. The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. `./gradlew assembleRelease` produces an **unsigned** release; use your own application ID and signing setup for distribution. Keep local SDK paths, signing files and credentials out of Git.

## Connect

1. Enter the exact **HTTPS origin** of a server you trust, e.g. `https://chat.example.org:8443`. Match the server’s `APP_URL`, not an `/api` path. Use ASCII DNS names (punycode for international names) or literal IPs. The device must be able to reach it and validate its certificate. Both debug and release builds reject cleartext HTTP, credentials in server addresses, paths, queries, fragments and API redirects. A local HTTP development server needs a trusted HTTPS frontend; `localhost` on a phone does not name your computer.
2. Check the displayed origin before signing in. A workspace name is not proof of identity. Choose **Continue with** your configured provider to sign in through the system browser, or enter your **local Omnichat** email and password. The selected operator receives local credentials; never type an identity provider password into the local form.
3. Filter conversations, create a public channel with **+**, join discoverable channels or start a DM with the compose button. The message menu offers replies, **Reply in thread** and reactions. Scroll up to load earlier history; **Latest** follows the conversation again. The conversation menu controls mute; the account gear controls Do Not Disturb, push and sign-out.
4. **Sign out and change server** clears the local session and drafts, attempts push removal and logs out at the old origin. Sign-out is local first: when offline, remote revocation can fail and a registration may remain until the old session expires. Never share your registration token, cookies or HTTP traces.

The app accepts only the host-only, Secure, HttpOnly Omnichat session cookie. It encrypts the cookie, exact server, account ID, expiry and optional push token (and whether that registration asked for rings) as one AES-GCM record with an Android Keystore key in no-backup storage. It checks `/api/me` on restore. Passwords, messages and per-conversation and per-thread drafts are not persisted by the app. It refreshes the directory and latest 50 messages about every five seconds while resumed, an open thread about every four seconds, and up to three live huddle notices outside the latest page per refresh. A read cursor advances only when the newest message is visible in the resumed conversation. Older loaded pages are not continuously refreshed; reopen the conversation to reload them.

## Threads and huddles

- **Threads:** tap a message's reply count, or **Reply in thread** in its menu, to open its thread on top of the conversation (Back returns). A reply opens its root's thread with the reply highlighted. The thread shows the root, the replies (**Load more replies** pages through long threads) and a composer. Replies stay in the thread unless **Also send to #channel** (**Also send as direct message** in a DM) is checked; the choice resets after each send. Replies that were also posted to the conversation say so. **Reply** in a thread quotes a reply there.
- **Huddle notices** show whether the huddle is in progress or ended, who is in it or joined, how long it lasted and who declined, worded like the web app. **Chat** (or the message count) opens the huddle chat, which is the notice's thread. While a huddle is live and the server has calls enabled, **Join in browser** opens the conversation's huddle in the web app in your system browser; the app has no call audio of its own.

## Server compatibility

- **Omnichat 0.2.x:** threads open and work; every reply also appears in the conversation. Such a server doesn't know thread-only replies and refuses the first thread reply: the app keeps the draft, says that the server shows every thread reply in the conversation, hides the choice for this sign-in and sends the next attempt as a plain reply. Huddle notices show as plain text.
- **Omnichat 0.3.0:** thread-only replies and huddle state. Push registrations don't ask to ring.
- **Newer servers advertising `push.rings`:** the push registration of an FCM build adds `rings: true`, so the server can send `ring` pushes for direct message huddles. The app re-registers once when a server starts advertising rings.

## Single sign-on (OIDC)

Configure and enable the provider on your **server**, not in this project. The Android app uses the server’s `GET /api/config` provider list when `mobileOidc` is `true`. If providers are listed on an older server, the app explains that it needs a server upgrade for SSO. Email/password remains available. No issuer, client ID, secret or deployment hostname belongs in the APK.

The system browser handles provider redirects and returns to the server’s existing HTTPS OIDC callback. The server hands a short-lived, single-use code to `io.github.ricsam.omnichat://oauth/callback`; **do not** register that app URI with the identity provider. The app checks the raw callback endpoint, exact selected origin, state, code format and pending lifetime, then immediately exchanges the code with its private S256 PKCE verifier at the original HTTPS server. The server enforces a two-minute code lifetime. No app cookie is sent to the browser or returned in a URL. See the [API contract](../../docs/api.md).

Cancel from the sign-in screen or choose a provider again to retry. Local sign-in and changing servers discard any pending browser sign-in. The verifier is held only in memory for up to ten minutes: if Android kills the process, restart sign-in. A custom scheme can be claimed by other apps; choose Omnichat if prompted. A code alone cannot establish a session. Signing out of Omnichat does not sign you out of the system browser or identity provider.

## Optional Google push

The default APK has **no Firebase runtime, messaging service or notification permission**. For a push-enabled distribution:

1. Register your application ID (default `io.github.ricsam.omnichat`) with your own Firebase project. Put its Android **client** `google-services.json` in `mobile/android/app/` (ignored). Never put service account credentials in the client. Configure the matching backend per [native push](../../docs/push.md).
2. From this directory run `./gradlew -PwithFcm=true clean testDebugUnitTest assembleDebug lintDebug`. Pass `-PwithFcm=true` to subsequent builds/installs too. This selects `src/fcm` instead of `src/plain` and applies Google Services only for that build. Use a device with Google Play services.
3. Sign in, open **Account → Push on this device**, review the server and account and grant permission. The switch is offered only for a configured client and server. Messaging auto-init and analytics collection are disabled. New consent rotates the Firebase registration and installation before registering a token with that server. Refreshed tokens are reconciled on the next foreground sync, not blindly forwarded by a background callback. Opt-out, logout and server changes cancel alerts and attempt to revoke the token.

FCM is best effort. Google receives delivery metadata including server, user, conversation and message IDs, the push kind and, for thread-only replies, the thread root ID. Omnichat sends **data-only** payloads. The app checks the opted-in, unexpired server/account before displaying a generic local alert: "Huddle started" for huddles and rings, "New message" otherwise. A `ring-stop` push never shows anything. Rings currently alert like any huddle start; the app doesn't ring yet. Tapping an alert uses a private activity and rechecks the server, account, `/api/me` and current conversation membership before opening fresh history at the message, or, for a reply kept in its thread, the conversation and then that thread with the reply highlighted. It never follows notification URLs.

## Scope and verification

The client supports existing public/private channels and individual/group DMs, new public channels and one-to-one DMs, chronological text chat, inline reply previews, threads with thread-only replies, reactions, unread/mention counts, mute and DND. It displays mention labels and shows attachment names, GIF and huddle notices (with live huddle state) without requesting external media. Use the web app for full Markdown rendering and mention composition, media and uploads, calls (the app opens them in the browser), editing/deleting, library views, search, pins and saves, live typing/presence, private/group creation and administration. There is no offline outbox or background polling; threads and huddle state refresh only while the app is open.

The JVM tests use a local HTTPS server with a test-only trust root; they cover origin, cookie and redirect boundaries, PKCE generation, callback injection, cancellation, replay and exchange, identity and notification checks, API payloads (threads, thread-only replies, decline, push registration with and without rings, bounded error reasons), page and thread merging, huddle notice wording and push kinds and tap routing. They do not prove device behavior. Before distributing, exercise rotation/relaunch, switch between two test servers, verify read counts while backgrounded and scrolled up, open threads from notifications for thread-only replies, and test delivery/opt-out from a second account on a correctly provisioned device. See the [API contract](../../docs/api.md).
