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

1. Enter the exact **HTTPS origin** of a server you trust, e.g. `https://chat.example.org:8443`. Match the server’s `APP_URL`, not an `/api` path. Use ASCII DNS names (punycode for international names) or literal IPs. The device must be able to reach it and validate its certificate. Both debug and release builds reject cleartext HTTP, credentials in URLs, paths, queries, fragments and redirects. A local HTTP development server needs a trusted HTTPS frontend; `localhost` on a phone does not name your computer.
2. Check the displayed origin before entering your **local Omnichat** email and password. The selected operator receives those credentials. A workspace name is not proof of identity. There is no public registration or browser-based OIDC flow in this client.
3. Filter conversations, create a public channel with **+**, join discoverable channels or start a DM with the compose button. The message menu offers replies and reactions. Scroll up to load earlier history; **Latest** follows the conversation again. The conversation menu controls mute; the account gear controls Do Not Disturb, push and sign-out.
4. **Sign out and change server** clears the local session and drafts, attempts push removal and logs out at the old origin. Sign-out is local first: when offline, remote revocation can fail and a registration may remain until the old session expires. Never share your registration token, cookies or HTTP traces.

The app accepts only the host-only, Secure, HttpOnly Omnichat session cookie. It encrypts the cookie, exact server, account ID, expiry and optional push token as one AES-GCM record with an Android Keystore key in no-backup storage. It checks `/api/me` on restore. Passwords, messages and per-conversation drafts are not persisted by the app. It refreshes the directory and latest 50 messages about every five seconds while resumed. A read cursor advances only when the newest message is visible in the resumed conversation. Older loaded pages are not continuously refreshed; reopen the conversation to reload them.

## Optional Google push

The default APK has **no Firebase runtime, messaging service or notification permission**. For a push-enabled distribution:

1. Register your application ID (default `io.github.ricsam.omnichat`) with your own Firebase project. Put its Android **client** `google-services.json` in `mobile/android/app/` (ignored). Never put service account credentials in the client. Configure the matching backend per [native push](../../docs/push.md).
2. From this directory run `./gradlew -PwithFcm=true clean testDebugUnitTest assembleDebug lintDebug`. Pass `-PwithFcm=true` to subsequent builds/installs too. This selects `src/fcm` instead of `src/plain` and applies Google Services only for that build. Use a device with Google Play services.
3. Sign in, open **Account → Push on this device**, review the server and account and grant permission. The switch is offered only for a configured client and server. Messaging auto-init and analytics collection are disabled. New consent rotates the Firebase registration and installation before registering a token with that server. Refreshed tokens are reconciled on the next foreground sync, not blindly forwarded by a background callback. Opt-out, logout and server changes cancel alerts and attempt to revoke the token.

FCM is best effort. Google receives delivery metadata including server, user, conversation and message IDs. Omnichat sends **data-only** payloads. The app checks the opted-in, unexpired server/account before displaying a generic local alert. Tapping it uses a private activity and rechecks the server, account, `/api/me` and current conversation membership before opening fresh history. It never follows notification URLs.

## Scope and verification

The client supports existing public/private channels and individual/group DMs, new public channels and one-to-one DMs, chronological text chat, inline reply previews, reactions, unread/mention counts, mute and DND. It displays mention labels and shows attachment names, GIF and huddle notices without requesting external media. Use the web app for full Markdown rendering and mention composition, media and uploads, calls, editing/deleting, thread and library views, search, pins and saves, live typing/presence, private/group creation, OIDC and administration. There is no offline outbox or background polling.

The JVM tests use a local HTTPS server with a test-only trust root; they cover origin, cookie and redirect boundaries, identity and notification checks, API payloads and page merging. They do not prove device behavior. Before distributing, exercise rotation/relaunch, switch between two test servers, verify read counts while backgrounded and scrolled up, and test delivery/opt-out from a second account on a correctly provisioned device. See the [API contract](../../docs/api.md).
