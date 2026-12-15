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

## Still requires deployment acceptance

- Actual external identity provider login and its admission/MFA policy.
- TLS, ingress SSE behavior/body limits, persistent storage, backup restoration and cluster scheduling.
- Physical devices, different browsers/mobile media, cross-network ICE/NAT and restrictive-network TURN.
- Operational capacity/load tests, independent security audit and production monitoring.
- Active-call removal on account suspension is **not implemented**; use LiveKit administration for immediate eviction.

These checks do not deploy to Kubernetes. The published v0.1.0 Linux AMD64 image was pulled anonymously from GHCR and its filesystem layers matched the tested Docker archive. Verify your target cluster and routing separately.
