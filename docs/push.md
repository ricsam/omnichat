# Native push on a self-hosted server

The iOS and Android apps can notify people of new messages, mentions and huddles while the app is closed. They can also ring the phone for a huddle in a direct message. Chat and unread counts work without push. Each person turns push on per device and grants the OS permission.

There are two ways a server reaches phones:

- **Through the push relay (default):** for the official apps from the App Store and Google Play. Their APNs key and Firebase account belong to the apps' publisher, who runs the relay at `https://push.omnichat.fyi`. Your server needs no credentials or account.
- **Directly:** for your own build of the apps, with your own Apple App ID or Firebase project. Your server holds that app's credentials and talks to Apple Push Notification service (APNs) and Firebase Cloud Messaging (FCM) itself.

Either way, apps from 0.5.0 on get notifications encrypted for the phone, which show the sender and text, for example "#general · Alice: Are we shipping today?". The relay, Apple and Google can't read them. The wire format is in [the push protocol](push-protocol.md).

## The push relay

The relay is on unless you turn it off. `GET /api/config` then advertises it with the server's public signing key, and the official apps offer **Push on this device**.

- **Helm:** `push.relay.enabled` (default `true`) and `push.relay.url` (default `https://push.omnichat.fyi`). See the [chart guide](../charts/omnichat/README.md#push-notifications).
- **Bun / Compose:** `PUSH_RELAY_ENABLED` (`true` or `false`, default `true`) and `PUSH_RELAY_URL` (an exact HTTPS origin).
- **Egress:** allow outbound HTTPS to the relay. The server sends nothing until someone turns on push.
- **Turn it off** with `push.relay.enabled: false` or `PUSH_RELAY_ENABLED=false` to keep every notification inside your network. The official apps then get no push from your server. Existing relay registrations stay in the database but receive nothing, and turning the relay on again resumes them.

How it works:

1. When someone turns on push, the phone encrypts its APNs or FCM token for the relay, together with your server's public key, and gives that sealed registration to your server with a random key for the notification content. Your server never sees the token, and the relay never talks to the phone.
2. For each notification, your server renders the title and text for that person, encrypts them with the phone's key and sends them to the relay, signed with a key derived from `APP_SECRET`.
3. The relay opens the registration, checks that your server signed the request, and hands Apple or Google a generic envelope ("New notification") with the ciphertext. The app decrypts it on the phone.

A registration only works for the server whose key the phone sealed into it. A copied database is useless to another server without your `APP_SECRET`. A new `APP_SECRET`, or another relay URL, means everyone must turn push on again.

The relay limits each phone to 60 alerts, 10 rings and 30 ring cancels a minute, and each server to 6000 notifications a minute. A phone's registration expires after 60 days unless the app refreshes it, which it does whenever it opens. The relay keeps no state beyond memory. It is open: servers don't register with it, and nobody can use it to reach a phone that didn't turn on push for that server.

### Running your own relay

The relay is part of this repository (`backend/relay`, run with `bun backend/relay/main.ts`). It can only reach apps whose credentials it holds. To use it, you need your own build of the apps that carries your relay's URL and public key. See [deploy/relay](../deploy/relay/README.md).

## Direct push for your own app build

You need a mobile build tied to your own Apple App ID or Firebase project, plus matching credentials on the server. You can't send to another distributor's app with your credentials. Keep server credentials out of mobile builds, Git, Helm values, logs and support bundles, and use a separate app identity and project for unrelated deployments. `GET /api/config` names the app the server can reach (`push.apns.topic`, `push.fcm.packageName`), and apps only offer push when it is their own.

Set `APP_URL` to the exact public HTTPS origin clients use, including any non-default port, without a trailing slash. Keep `APP_SECRET` stable. Leave **all** variables of an unused provider empty. Incomplete groups or malformed credentials prevent startup. The flags in `GET /api/config` report configuration, **not** a successful delivery test.

### iOS / APNs

1. Register an explicit bundle ID with Apple, enable Push Notifications, and sign [the iOS client](../mobile/ios/) with the matching entitlement and provisioning profile. Create an APNs token-signing key for the correct team, app and environment. Protect the downloaded `.p8` file.
2. Set `PUSH_APNS_TEAM_ID` and `PUSH_APNS_KEY_ID` (Apple's ten-character IDs), `PUSH_APNS_BUNDLE_ID` (the exact bundle ID, not the team-prefixed application identifier), and `PUSH_APNS_PRIVATE_KEY` (the `.p8` P-256 PEM contents, **not a path**; literal `\n` line breaks are accepted).
3. Set `PUSH_APNS_ENVIRONMENT` to `sandbox` for a development entitlement or `production` for a production entitlement, including TestFlight and App Store builds. One server targets one bundle and environment at a time; tokens are not interchangeable. Allow outbound HTTPS/HTTP/2 on port 443 to `api.sandbox.push.apple.com` or `api.push.apple.com` respectively.

The server signs and reuses ES256 provider tokens for up to 50 minutes, so check the host clock. A simulator-only or unsigned build does not prove APNs delivery; verify with a provisioned device.

Huddle rings use the same key and bundle ID: the server sends them as PushKit VoIP pushes to the topic `<bundle ID>.voip`. A token-signing key covers that topic, so no VoIP certificate or extra setting is needed. The app's push-capable build needs the **Push Notifications** capability and the `voip`, `audio` and `remote-notification` background modes (see the [iOS README](../mobile/ios/README.md)).

### Android / FCM HTTP v1

1. Enable the Firebase Cloud Messaging API for your project. Register the application ID used by [your Android build](../mobile/android/) (by default `io.github.ricsam.omnichat`, the official app's; choose your own). Build with the matching **client** `google-services.json` and FCM support. The plain build works without Firebase but cannot receive these pushes. Use a device or emulator with Google Play services.
2. Set `PUSH_FCM_PACKAGE_NAME` to that exact application ID. Create a dedicated service account in the same project with permission to send messages (`cloudmessaging.messages.create`), avoiding project-wide owner/editor roles. Set `PUSH_FCM_SERVICE_ACCOUNT_JSON` to the **server** service account key JSON contents (including `type`, `project_id`, `client_email` and RSA `private_key`), not a path, API key, or `google-services.json`.
3. Permit outbound HTTPS on port 443 to `oauth2.googleapis.com` and `fcm.googleapis.com`. The server signs an RS256 assertion, requests only the Firebase messaging scope and caches short-lived access tokens in memory. It ignores endpoint URLs in the service account file and refuses redirects.

### Deployment and rotation

- **Bun / Compose:** inject the variables above from your secret manager. For local Compose testing only, `.env.example` lists the names. Use a private, ignored `.env` (mode `0600`) with single-quoted, single-line PEM using literal `\n`, and single-quoted compact JSON keeping its JSON escapes. Don't paste real values into commands, diagnostic output or `docker compose config` reports. The stock Compose setup is loopback-only development, not a production HTTPS deployment.
- **Helm:** provision external Secrets in the release namespace containing the exact variable names above, and set `secrets.apns.existingSecret` and/or `secrets.fcm.existingSecret` to their names. Only those specific keys are read. See the [chart guide](../charts/omnichat/README.md).
- **Rotate:** update provider secrets, restart the server (for Helm, bump `secretRevision` and upgrade), verify delivery, then retire the previous keys. Do not rotate `APP_SECRET` this way. Changing the origin, the Apple team, bundle or environment, or the Firebase project or package requires fresh registration. To stop delivery, remove the entire provider group or clear its Helm reference and restart. This does not purge registrations; active sessions may resume when you enable the same provider again.

## Verify

1. Check the capability flags in `GET /api/config`.
2. Sign in on a matching build, turn on push, and put the app in the background.
3. From another account, post in a shared, unmuted conversation. Check the alert's title and text and where a tap leads.
4. Repeat with mute, Do Not Disturb, opt-out and sign-out.
5. Rings: start a huddle in a direct message from another account. Check that the phone rings with the caller's name, that answering connects audio, and that the ring stops when you answer or decline in a browser instead.

If notifications don't arrive, check device permissions, the server's egress to the relay or providers, its clock (the relay refuses requests more than five minutes off), the entitlement or project, the application ID and session expiry.

Offline tests with generated keys and mock providers cover the server, the relay and the protocol: `bun test tests/backend/push.test.ts tests/backend/relay.test.ts tests/backend/push-crypto.test.ts tests/backend/huddles.test.ts`.

## Huddle rings

A new huddle in a direct message or group DM rings the other members' phones that registered for rings, like their open browser tabs: as a CallKit call on iOS and as a full-screen incoming call on Android, for up to 30 seconds. The call screen names who started it ("Huddle with …" in a group DM). **Answer** joins the huddle with audio in the app, and **Decline** declines it everywhere. Channel huddles, and devices registered without rings (older app builds), get one `huddle` notification instead. Rings skip muted conversations, Do Not Disturb and disabled accounts like every other alert.

- **Register:** when `GET /api/config` reports `push.rings`, the iOS app adds its PushKit VoIP token and the Android app asks to ring: in the sealed registration and `rings: true` through the relay, or as `voipToken` and `rings` directly. Servers before 0.4.0 reject both fields, so check first. Registering again without them turns rings off for that device.
- **Ring:** `kind: "ring"`, where `messageId` is the huddle notice. Android gets a high-priority FCM data message. iOS gets a PushKit VoIP push (`apns-push-type: voip`, topic `<bundle ID>.voip`, priority 10, no stored retries), which the app reports to CallKit at once. The app still checks the notice through the authenticated API, and doesn't ring if the huddle has ended, was answered or declined, or started more than a minute ago.
- **Stop:** the member's ringing devices get `kind: "ring-stop"` when:
  - the member joins from any device or declines anywhere
  - the huddle ends, or its notice is deleted

  It is an FCM data message on Android. On iOS it is a background notification (`content-available`) to the regular token, because Apple doesn't allow VoIP pushes for cancelling calls. A phone that answered ignores it. iOS may delay background notifications, so the iOS app also checks the huddle every two seconds while it rings. Phones stop by themselves after 30 seconds. The server keeps rings in memory: after a restart, phones ring until they give up.

- **Decline** posts `POST /api/messages/:id/huddle/decline`, which also stops the member's other phones and browser tabs.
- **Answer** uses the same calls as the browser: `POST /api/conversations/:id/call` for a LiveKit token, then `call/connected` once connected and `call/left` on leaving. LiveKit must therefore be reachable from phones, not just browsers.

The apps ring only while all of this holds:

- the huddle is live, and the person hasn't joined or declined it
- it is in a direct message they belong to
- it started less than a minute ago by the phone's clock, so a phone whose clock is more than a minute ahead never rings

The caller's name shows on the lock screen, as for phone calls. A ring that arrives while the phone is already in a huddle shows as call waiting on iOS and as an ordinary "Huddle started" alert on Android.

On iOS a locked phone must be able to answer or decline, so the app keeps its session in the Keychain with "after first unlock" accessibility, as calling apps do. Apple's App Review requires CallKit to be unavailable in China mainland: exclude that storefront when you distribute the app there.

## Privacy and lifecycle

- **Registering:** the app sends the authenticated session cookie, exact `Origin` and `Content-Type: application/json` to `PUT /api/push/device`. Through the relay, the body is `{"platform","relay","tokenHash","rings","key"}`. Directly, it is `{"platform":"ios","token":"<APNs token as hex>"}` or `{"platform":"android","token":"<FCM registration token>"}`, plus `voipToken` or `rings` for [huddle rings](#huddle-rings) and `key` for encrypted notifications. See [the protocol](push-protocol.md#registering).
  - The app repeats this after a token refresh or a new session, if the user still consents.
  - A disabled relay or provider returns 503.
  - `DELETE /api/push/device` revokes only the matching registration, also when the provider is disabled. Through the relay its body is `{"platform","tokenHash"}`; directly, it is the registration body.
  - Success returns `{"ok":true}`. Unregister and sign out **before** switching accounts or servers.
- **Storage:**
  - Each session has at most one registration. A token, or a VoIP token, can belong to only one session per platform on a server; a new registration replaces the old link.
  - Registrations and content keys are encrypted with AES-256-GCM using `APP_SECRET` and indexed by digest.
  - Logout, session revocation and expiry stop future delivery. Confirmed invalid or expired registrations are removed.
  - A push already in transit cannot be recalled, and an unreachable old server may keep a registration until its session expires.
- **Who gets alerted:** notifications exclude the sender, muted conversations, disabled users and active Do Not Disturb periods. A thread-only reply notifies only the thread's participants (authors of its root and replies) and the members it mentions; a tap opens the thread at the reply.
- **Encrypted notifications** (apps from 0.5.0 on): the payload holds `server` (the exact origin), the recipient `userId`, `conversationId`, `messageId`, `kind` (`message`, `mention`, `huddle`, `ring`, `ring-stop`), `threadRootId` for a thread-only reply, and the rendered `title`, `body` and, for rings, `caller`. It is encrypted for the phone's key, with no attachments, session cookie or navigation URL.
  - Through the relay, the relay sees the sealed registration and your server's signing key and IP address. Apple or Google sees the device token. Both see whether it is an alert, a ring or a cancel, its size in 256-byte steps and its timing.
  - The alert reads "New notification" until the app decrypts it on the phone, for example before the phone's first unlock after a restart.
- **Older apps** (direct push only): they get a generic alert ("New message" or "Huddle started") with the fields above, minus `title`, `body` and `caller`, at the payload root. This metadata is **not end-to-end encrypted**. FCM sends high-priority data only, so that Android can check the active server and user before displaying a local alert.
- **Taps:** on tap, verify both identifiers and fetch content through the authenticated API. Never navigate to a server supplied by a notification.
- **Delivery is best effort:**
  - There is a bounded in-memory queue per provider and for the relay, with short request timeouts, no durable replay and no offline retention requested from providers.
  - Network failures, OS restrictions, overload, rate limits and restarts can drop alerts. They do not roll back a posted message.
  - Do not enable HTTP body or header tracing on the server or proxy: registration bodies, provider requests and APNs paths contain sensitive tokens and keys.
