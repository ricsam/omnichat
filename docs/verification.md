# Release verification

Verified on Linux with Bun 1.4.5 (1.4.2 in the Docker image), Chromium via Playwright 1.64.0, Docker, and Helm 3.17.3. These results describe local verification, not a production deployment.

| Check                                    | Result                                                                                                                                              |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun install --frozen-lockfile`          | Pass                                                                                                                                                |
| `bun run typecheck`                      | Pass                                                                                                                                                |
| `bun run test`                           | 24 tests, 368 assertions, all passing                                                                                                               |
| `bun run build`                          | Pass; large-chunk advisory remains for editor/media bundles (huddles load lazily)                                                                   |
| `bun run format:check`                   | Pass                                                                                                                                                |
| `bun run test:e2e`                       | Pass: two Chromium sessions, desktop/mobile layouts, theme and portrait persistence, image previews and file isolation                              |
| `bun run test:media`                     | Pass with local LiveKit v1.9.9 and three browser users                                                                                              |
| `bun audit`                              | No known vulnerabilities reported across 239 packages at verification time.                                                                         |
| `HELM_BIN=helm bash tests/helm/check.sh` | Lint, normal/external-storage renders and invalid-config rejection pass                                                                             |
| Docker production image build            | Pass with frozen Bun dependencies                                                                                                                   |
| Production container smoke               | Pass: UID 1000, read-only root, dropped capabilities, SPA/login, SQLite, original upload and WebP preview persisted after restart without bootstrap |

## Coverage

Backend tests cover local bootstrap/authentication, exact-origin CSRF protection, opaque session storage and rotation, suspension/password-reset revocation, last-admin protection, rate limiting, channel/DM membership, pagination, upload binding/limits/download safety, 24-hour pending-upload cleanup, SSE isolation, signed room-specific call tokens, and SPA security headers/path traversal.

OIDC tests use a real localhost token/JWKS endpoint and RSA-signed ID tokens with actual code exchange. They assert PKCE and client authentication and reject wrong issuer, audience, nonce, expiry, signature, missing ID token, browser/state mismatch, replay, and unsafe email linking. This is not a claim of certification or interoperability with every provider.

Browser tests exercise local login, administrator-created teammates, channels, real-time messages, visual/raw Markdown, unsupported-Markdown preservation, attachment upload/download, pasted and dropped attachments, message edits, DMs and the people search that starts them, threads and details in the resizable panel beside the conversation, suspension, secret-redacted OIDC settings and responsive navigation. The test database and accounts are isolated from developer data and cleaned up after a graceful test-server shutdown.

The media test uses Chromium synthetic camera/microphone/screen sources. All three accounts publish audio/video; each receives both peers' RTP and decodes video frames. Microphone/camera mute/unmute is checked at the SFU; screen sharing is checked by publication plus remote decoding; both leave controls reduce actual room membership. It also checks that the huddle chat is saved with the huddle, that moving a huddle to a new window keeps the person in the call with their devices and without a second notice, that a huddle ends once its last participant leaves, and that a direct message huddle rings, can be declined and can be answered. No tokens or credentials are printed. Its exact temporary resources are manifested and removed.

## Native huddles, rings and threads

The server's ring pushes are tested offline with fake LiveKit and push providers (`bun test tests/backend/huddles.test.ts tests/backend/push.test.ts`): which devices ring, when each stops (join, decline, end, deletion), mute and Do Not Disturb, channel huddles, the APNs VoIP, background and alert requests, and thread roots in payloads. `bun run test:media` passes unchanged.

The Android app passes 53 JVM tests, lint without errors, debug and unsigned release builds, and the FCM build's tests, lint and debug build (`ghcr.io/cirruslabs/android-sdk:35` with Temurin JDK 17). The iOS app builds unsigned for the Simulator, with `OMNICHAT_PUSH`, and unsigned for devices in Release, and passes 57 XCTests on an iOS 26.3 Simulator (Xcode 26.3; one Keychain test skips in fully unsigned runs). These use fakes for CallKit, LiveKit and the server, so they do not exercise real audio, CallKit, full-screen calls, PushKit or FCM delivery, the lock screen or background audio. Test those on physical devices with a provisioned build and a server with LiveKit and push configured.

## Encrypted push and the relay

The protocol ([push-protocol.md](push-protocol.md)) is implemented three times and checked against shared vectors in `tests/fixtures/push-vectors.json`:

- **Server and relay (TypeScript):** HPKE reproduces RFC 9180's DHKEM(P-256) vectors for AES-128-GCM and AES-256-GCM in both directions. `bun test tests/backend/push-crypto.test.ts tests/backend/relay.test.ts tests/backend/push-content.test.ts tests/backend/push.test.ts` also covers:
  - payload encryption, padding and key binding, and request signatures
  - the relay's refusals: signature, clock, replay, expiry, foreign apps and environments
  - rate limits, and the APNs and FCM envelopes
  - a server delivering through the relay end to end, including a ring that names the caller
  - direct delivery with content keys, and the notification text each recipient sees
- **iOS (CryptoKit):** 83 XCTests, including both RFC vectors, the sealed registrations and every payload with its APNs envelope.
- **Android (JCA):** 69 JVM tests, including both RFC vectors and byte-for-byte reproductions of the sealed registrations.
- **Interoperability:** both apps write registrations sealed with their own HPKE code to `tests/fixtures/push-sealed-ios.json` and `push-sealed-android.json`, and the relay tests open them.

The official relay at `push.omnichat.fyi` was checked with production credentials:

- APNs rejected a fake device token as unregistered, which also confirms the relay's provider token.
- A validate-only FCM send was accepted for authentication.
- A staging server signed a request for a registration sealed with the official relay key, and deleted the registration when the relay reported the fake token gone.

Real delivery to phones, the Notification Service Extension and the rings need physical devices with a TestFlight or Firebase build.

## Android 16 and the Google Play bundle

The Android app targets API 36. Both builds pass 69 JVM tests and lint without errors (`ghcr.io/cirruslabs/android-sdk:35` with Platform 36 added and Temurin JDK 17). The Play build (FCM, official relay, uncompressed native libraries) produces an App Bundle signed with the upload key; bundletool shows `targetSdkVersion` 36 and `extractNativeLibs="false"`.

The bundle's split APKs ran on an Android 16 emulator with Google Play services against staging, with huddles through a LiveKit Cloud project: sign-in, conversations, threads, predictive back between them and to the home screen, push opt-in, an encrypted direct message notification through the relay that opened its conversation, a ring answered from the lock screen while a browser started the huddle, the call screen, the ongoing call notification with the app in the background, and leaving.

With huddle video merged, the bundle was built again: 81 JVM tests in each of the debug and release builds, `lintRelease` without errors, and the camera permission with the camera features optional in its manifest. Its split APKs ran on the same emulator: sign-in, push opt-in, a three-person huddle showing the other two people's cameras, and a ring through the relay answered from the lock screen, with the call screen, the ongoing call notification in the background and leaving. A physical phone is still untested.

## Native huddle video

Both Android builds (plain and FCM with the official relay) pass 81 JVM tests and lint without errors, and build their debug APKs (`ghcr.io/cirruslabs/android-sdk:35` with Platform 36 and Temurin JDK 17). The new tests cover the camera's state (off when joining or answering), the camera button's permission paths, pausing in the background and resuming, switching cameras, changes queued behind a slow camera, which tracks the app receives, which videos show in what order, and the grid and screen-share layouts.

The FCM debug build ran on an Android 16 emulator (`google_apis` x86_64, an emulated front camera and the virtual-scene back camera) against staging, with huddles through LiveKit Cloud and a second person in headless Chromium with a fake camera, microphone and screen:

- The browser's camera showed in its tile, and the browser's screen share in focus, whole, with both people in the strip.
- **Turn on camera** asked for access; refusing explained how to allow it and the huddle went on. Allowed, the camera published: the browser decoded the phone's video and the phone showed a mirrored self-view. **Switch camera** moved to the back camera, unmirrored on both sides.
- Home and screen off released the camera device (the browser saw no video) while the call service kept only its `phoneCall` and `microphone` types (`0x84`) and the audio call went on; returning brought the camera back. **Turn off camera** and leaving released it.
- A ring through the relay, answered from the lock screen, joined with the camera off; turning it on afterwards reached the browser.

The iOS app builds unsigned for the Simulator and passes 95 XCTests on an iOS 26 Simulator (iPhone 17 Pro, Xcode 26.3), with the same coverage through the fakes for CallKit and LiveKit: the camera off when joining and after answering a ring, asking for access and going on without it, a device without a camera, pausing in the background and resuming, a huddle joined in the background, switching cameras, a camera that doesn't start, others' videos, microphones and speakers reaching the call, the layouts, and the camera purpose string in both configurations. A one-off check, kept out of the project, joined the same staging huddle in the Simulator through the coordinator, LiveKit and the huddle screen with CallKit faked (the Simulator has none): the browser's camera played in its tile, and its screen share took the focus, whole, with both people in the strip.

The switch from the earpiece to the speaker when the camera turns on, real camera hardware, CallKit with the camera on, the iPhone's pause in the background and physical phones (the test iPhone wasn't connected) remain untested.

## Workspaces and channel management

- **Server:** `bun test tests/backend/workspaces.test.ts tests/backend/channels.test.ts` (11 tests) covers the upgrade to schema version 8 (a database rewound to version 7, then upgraded), isolation of conversations, people, presence, search and DMs between workspaces, a DM per workspace for the same people, Slack's role hierarchy for adding, promoting, removing and transferring primary ownership, who may change which workspace setting, workspaces new accounts join, deleting workspaces (never the last), open workspaces, leaving and removal closing DMs until people return, guests (their conversations, directory, presence, DMs and channel access), channel name rules with Slack's normalization and names from before them, channel managers, topics, posting limited to managers with thread replies still open, default channels, archiving (every write refused, history kept) and unarchiving, adding, removing and leaving members, deleting channels with their messages and files, and the one-request directory. The rest of the server suite passes unchanged apart from channel names.
- **Upgrade of a real database:** a database written through the API of the server before workspaces (schema version 7, as in 0.5.0 and 0.6.0: a suspended account, a second administrator, a channel with an old-style name, a private channel with an upload, mentions, a thread, a pin, a save, a reaction, a muted DM and a group DM) opened with this server: one workspace named after `WORKSPACE_NAME`, administrators as owners, the bootstrap administrator as primary owner, everything readable, DMs reused, the old name reserved in its normalized form. 19 checks, all passing.
- **Browser:** `tests/e2e/workspaces.spec.ts` (8 tests) switches between workspaces with separate channels, administers members and roles, limits channel creation, renames a channel, sets its topic and limits posting, archives and unarchives, joins and leaves through the channel browser, adds and removes channel members and managers, deletes a channel and a workspace after typing its name, and checks what a guest sees. The existing suite passes with the new administration flows.
- **Android:** both builds pass 96 JVM tests, including the workspace switcher, workspace-scoped lists and pickers, remembering the workspace per account, opening another workspace's conversation, read-only archived and managers-only channels and the fallback for servers without workspaces, and lint without errors.
- **iOS:** 110 XCTests pass on an iOS 26.3 Simulator (Xcode 26.3), with and without `OMNICHAT_PUSH`, including the switcher, workspace-scoped inbox, pickers, search and saved messages, the workspace remembered per account, opening another workspace's conversation, read-only archived and managers-only channels, no huddles in archived channels and the fallback for servers without workspaces. The Debug Simulator, push and unsigned Release device builds succeed.
- Not tested: physical phones, a production deployment and workspaces with thousands of members.

## Still requires deployment acceptance

- Actual external identity provider login and its admission/MFA policy.
- TLS, ingress SSE behavior/body limits, persistent storage, backup restoration and cluster scheduling.
- Physical devices, different browsers/mobile media, cross-network ICE/NAT and restrictive-network TURN, and push delivery on real phones.
- Operational capacity/load tests, independent security audit and production monitoring.
- Active-call removal on account suspension is **not implemented**; use LiveKit administration for immediate eviction.

These checks do not deploy to Kubernetes. The published v0.1.0 Linux AMD64 image was pulled anonymously from GHCR and its filesystem layers matched the tested Docker archive. Verify your target cluster and routing separately.
