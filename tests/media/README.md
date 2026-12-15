# Local real-media integration

Build the app, then run:

```sh
bun run build
node tests/media/livekit-local.mjs
```

Requires Docker access, Bun, and a Playwright Chromium installation (`bunx playwright install chromium`). Optionally set `CHROMIUM_EXECUTABLE_PATH` to an existing compatible Chromium executable.

The script starts a uniquely named `livekit/livekit-server:v1.9.9` Docker container and isolated Omnichat backend with random credentials and a unique temporary SQLite/uploads directory. All service addresses and RTC candidates are loopback. TCP and UDP ports are OS-allocated and reserved together, then released immediately before startup; a collision fails rather than terminating another owner. The exact run-owned resource manifest is printed. The script stops its browser/backend/container and removes only its own temporary directory on success, failure, SIGINT or SIGTERM. Abrupt process/host death may require cleanup using that exact manifest. The downloaded Docker image/browser cache is intentionally retained.

Three distinct real accounts join through the built app's Huddle UI. No token/media endpoint is mocked. Synthetic Chromium devices produce real WebRTC media through LiveKit. Checks cover:

- No chat notice for token issuance. One notice after three joins; both recipients play a single huddle chime (channel huddles don't ring) and join from the notice.
- Microphone/camera initially off in the prejoin screen.
- Three room members each publish audio and video.
- Every member receives audio/video from **both** others, with positive RTP byte counts and decoded video frames from `RTCPeerConnection.getStats()`.
- Microphone/camera mute and unmute confirmed using LiveKit's server API.
- Screen sharing publishes a screen track and a remote browser decodes the additional video stream (the screen-share control is required by this test).
- A message sent in the huddle chat shows as unread on another member's Chat button and is saved as a reply to the huddle notice.
- **Move to new window** with a blocked pop-up keeps the call. Otherwise the new window joins as the same person, with the microphone on and the camera off as they were, the chat open and a note that screen sharing stopped; LiveKit then has the same three participants, that person once, publishing just the microphone. The old window closes its huddle without the "You have left the huddle" error, its Huddle button shows the huddle window instead of a join screen, and the huddle keeps its one notice. A huddle chat message from another member reaches the new window and chimes in neither window. Opening the new window's link again, and a huddle window link with a made-up ID in a page nobody opened, show the join screen with devices off and join nobody.
- The header close button and the Leave control each end that person's call and decrease room membership; Leave in the huddle window also closes that window. The huddle stays live while anyone is in it and ends once the last person leaves, keeping everyone who joined; its chat opens from the ended notice.
- In a direct message, starting a huddle rings the other person repeatedly. Declining stops it and the caller sees the decline. Calling again after that huddle ended rings again, and Join connects at once.
- No browser page errors.

Output includes participants/track sources and transport statistics (no tokens or credentials). This is a local integration test, **not** verification of public TLS, NAT traversal, cross-network TURN, physical device fidelity, mobile support or perceptual audio quality. Headless synthetic screen/audio sources do not represent real desktop content or human speech.
