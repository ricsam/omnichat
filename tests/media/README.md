# Local real-media integration

Build the app, then run:

```sh
bun run build
node tests/media/livekit-local.mjs
```

Requires Docker access, Bun, and a Playwright Chromium installation (`bunx playwright install chromium`). Optionally set `CHROMIUM_EXECUTABLE_PATH` to an existing compatible Chromium executable.

The script starts a uniquely named `livekit/livekit-server:v1.9.9` Docker container and isolated Omnichat backend with random credentials and a unique temporary SQLite/uploads directory. All service addresses and RTC candidates are loopback. TCP and UDP ports are OS-allocated and reserved together, then released immediately before startup; a collision fails rather than terminating another owner. The exact run-owned resource manifest is printed. The script stops its browser/backend/container and removes only its own temporary directory on success, failure, SIGINT or SIGTERM. Abrupt process/host death may require cleanup using that exact manifest. The downloaded Docker image/browser cache is intentionally retained.

Three distinct real accounts join through the built app's Huddle UI. No token/media endpoint is mocked. Synthetic Chromium devices produce real WebRTC media through LiveKit. Checks cover:

- No chat notice for token issuance. One notice after three joins; both recipients play the huddle chime and open the huddle from the notice.
- Microphone/camera initially off in the prejoin screen.
- Three room members each publish audio and video.
- Every member receives audio/video from **both** others, with positive RTP byte counts and decoded video frames from `RTCPeerConnection.getStats()`.
- Microphone/camera mute and unmute confirmed using LiveKit's server API.
- Screen sharing publishes a screen track and a remote browser decodes the additional video stream (the screen-share control is required by this test).
- Header Leave unmounts the call and decreases room membership; LiveKit's built-in Leave disconnects and returns to prejoin.
- No browser page errors.

Output includes participants/track sources and transport statistics (no tokens or credentials). This is a local integration test, **not** verification of public TLS, NAT traversal, cross-network TURN, physical device fidelity, mobile support or perceptual audio quality. Headless synthetic screen/audio sources do not represent real desktop content or human speech.
