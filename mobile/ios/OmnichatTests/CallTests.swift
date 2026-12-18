import CryptoKit
import Security
import SwiftUI
import XCTest
@testable import Omnichat

/// CallKit as the coordinator sees it: records reports, and performs requests like CallKit would.
@MainActor
final class FakeCallSystem: CallSystem {
    weak var coordinator: CallCoordinator?
    var shown = true
    var refuseRequests = false
    private(set) var reports: [String] = []
    private(set) var requests: [[CallRequest]] = []
    private(set) var ended: [UUID: CallEnd] = [:]
    private(set) var incoming: [UUID] = []
    private(set) var callers: [UUID: String] = [:]

    func reportIncoming(_ id: UUID, handle: String, caller: String, completion: @escaping @Sendable (Bool) -> Void) {
        incoming.append(id)
        reports.append("incoming")
        callers[id] = caller
        completion(shown)
    }

    func reportCaller(_ id: UUID, handle: String, caller: String) { callers[id] = caller }

    func reportConnected(_ id: UUID) { reports.append("connected") }

    func reportEnded(_ id: UUID, reason: CallEnd) {
        reports.append("ended")
        ended[id] = reason
    }

    func request(_ actions: [CallRequest]) async throws {
        requests.append(actions)
        if refuseRequests { throw CancellationError() }
        for action in actions {
            switch action {
            case .start(let id, _): _ = coordinator?.performStart(id)
            case .answer(let id): _ = coordinator?.performAnswer(id)
            case .end(let id): coordinator?.performEnd(id)
            case .mute(let id, let muted): _ = coordinator?.performMute(id, muted: muted)
            }
        }
    }
}

@MainActor
final class FakeMedia: HuddleMedia {
    var participants: [String] = []
    var feeds: [VideoFeed] = []
    var silent: Set<String> = []
    var speaking: Set<String> = []
    var onEvent: ((MediaEvent) -> Void)?
    private(set) var connected: (url: URL, token: String)?
    private(set) var microphone: [Bool] = []
    /// What the camera was asked to do: "start front", "pause", "switch back".
    private(set) var camera: [String] = []
    var cameraFails = false
    var switchFails = false
    private(set) var disconnected = false
    let me: String

    init(me: String) { self.me = me }

    func connect(url: URL, token: String) async throws {
        connected = (url, token)
        participants = [me, StubServer.jamieID]
    }

    func setMicrophone(_ enabled: Bool) async throws { microphone.append(enabled) }

    func setCamera(_ enabled: Bool, facing: CameraState.Facing) async throws {
        camera.append(enabled ? "start \(facing)" : "pause")
        if enabled, cameraFails { throw CallError.cameraFailed }
        // Like LiveKit: this phone's camera shows while it runs.
        feeds.removeAll(where: \.local)
        if enabled { feeds.append(VideoFeed(id: "local:camera", participant: me, source: .camera, local: true)) }
    }

    func switchCamera(to facing: CameraState.Facing) async throws {
        camera.append("switch \(facing)")
        if switchFails { throw CallError.cameraSwitch }
    }

    func view(_ feed: VideoFeed) -> AnyView? { nil }

    func disconnect() async { disconnected = true }
}

@MainActor
final class CallTests: XCTestCase {
    private var keychain: Keychain!
    private var pushKeychain: PushKeychain!
    private var account: Account!
    private var system: FakeCallSystem!
    private var media: [FakeMedia] = []
    private var calls: CallCoordinator!
    private var microphone = true
    private var cameraAllowed = true
    private var hasCamera = true
    private var cameraRequests = 0

    override func setUp() async throws {
        StubServer.reset()
        keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        pushKeychain = PushKeychain(service: "org.omnichat.tests.push.\(UUID().uuidString)")
        account = Account(keychain: keychain, pushKeychain: pushKeychain) { server in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StubServer.self]
            return Transport(server, configuration: configuration)
        }
        system = FakeCallSystem()
        media = []
        microphone = true
        cameraAllowed = true
        hasCamera = true
        cameraRequests = 0
        calls = makeCalls()
    }

    /// Quick checks and retries. Replaces the coordinator CallKit and the account talk to.
    private func makeCalls(ringCheck: Duration = .milliseconds(20), ringTimeout: TimeInterval = Ringing.timeout)
        -> CallCoordinator {
        var timing = CallCoordinator.Timing()
        timing.ringCheck = ringCheck
        timing.ringTimeout = ringTimeout
        timing.announceRetries = [.milliseconds(10), .milliseconds(10)]
        timing.ringStopWait = .milliseconds(500)
        let coordinator = CallCoordinator(
            account: account, system: system,
            media: { [unowned self] in
                let fake = FakeMedia(me: StubServer.id)
                media.append(fake)
                return fake
            },
            microphone: Microphone(allowed: { [unowned self] in microphone },
                                   request: { [unowned self] in microphone }),
            camera: Camera(available: { [unowned self] in hasCamera }, flips: { true },
                           request: { [unowned self] in
                               cameraRequests += 1
                               return cameraAllowed
                           }),
            timing: timing)
        system.coordinator = coordinator
        account.calls = coordinator
        return coordinator
    }

    override func tearDown() async throws {
        try? keychain.clear()
        try? pushKeychain.clear()
        StubServer.reset()
    }

    /// Signed in, with push consent, like a phone registered for rings.
    private func signIn(consent: Bool = true) async throws -> Workspace {
        await account.restore()
        await account.connect(StubServer.origin)
        await account.login(email: "alex@example.invalid", password: "example")
        let space = try XCTUnwrap(account.workspace, account.error ?? "Login failed")
        if consent { space.pushToken = String(repeating: "ab", count: 32) }
        await space.sync(directory: true)
        return space
    }

    private func ring(_ kind: String = "ring", server: String = StubServer.origin,
                      user: String = StubServer.id) -> [AnyHashable: Any] {
        ["server": server, "userId": user, "conversationId": StubServer.dm, "messageId": StubServer.noticeID,
         "kind": kind, "aps": [String: String]()]
    }

    /// Delivers a VoIP push and returns its call ID once PushKit's completion ran.
    private func push(_ info: [AnyHashable: Any]) -> UUID? {
        let completed = Locked(false)
        calls.incoming(info) { completed { $0 = true } }
        XCTAssertTrue(completed.current, "PushKit's completion runs once CallKit has the report")
        return system.incoming.last
    }

    private func eventually(_ what: String, _ condition: () -> Bool) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !condition() {
            guard ContinuousClock.now < deadline else { return XCTFail("Timed out waiting: \(what)") }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    private func requests(_ path: String) -> Int {
        StubServer.requests.current.filter { $0 == path }.count
    }

    // MARK: VoIP pushes

    func testEveryVoIPPushIsReportedThenEndedUnlessItRingsForThisAccount() async throws {
        let space = try await signIn()
        let id = try XCTUnwrap(push([:]))
        XCTAssertEqual(system.ended[id], .failed, "Malformed")
        let message = try XCTUnwrap(push(ring("message")))
        XCTAssertEqual(system.ended[message], .failed, "Not a ring")
        let stop = try XCTUnwrap(push(ring("ring-stop")))
        XCTAssertEqual(system.ended[stop], .failed, "ring-stop is never a VoIP push")
        let foreign = try XCTUnwrap(push(ring(server: "https://other.example.invalid")))
        await eventually("other server ends") { system.ended[foreign] == .failed }
        let other = try XCTUnwrap(push(ring(user: UUID().uuidString)))
        await eventually("other user ends") { system.ended[other] == .failed }
        space.pushToken = nil
        let unconsented = try XCTUnwrap(push(ring()))
        await eventually("no push consent ends") { system.ended[unconsented] == .failed }
        XCTAssertEqual(system.incoming.count, 6)
        XCTAssertEqual(system.reports.filter { $0 == "incoming" }.count, system.reports.filter { $0 == "ended" }.count)
        XCTAssertTrue(calls.calls.isEmpty)
        XCTAssertEqual(requests("POST /api/messages/\(StubServer.noticeID)/huddle/decline"), 0)
    }

    func testARingForThisAccountRingsUntilTheHuddleChanges() async throws {
        _ = try await signIn()
        let cases: [(StubServer.Huddle, CallEnd)] = [
            (.declinedByMe, .declinedElsewhere), (.joinedByMe, .answeredElsewhere),
            (.ended, .remoteEnded), (.deleted, .remoteEnded)
        ]
        for (change, reason) in cases {
            StubServer.huddle { $0 = .live }
            let id = try XCTUnwrap(push(ring()))
            XCTAssertEqual(system.callers[id], Ringing.unknownCaller, "Shown at once, before any request")
            await eventually("caller name") { system.callers[id] == "Jamie Chen" }
            try await Task.sleep(for: .milliseconds(60))
            XCTAssertNil(system.ended[id], "Still ringing while live")
            XCTAssertEqual(calls.calls[id]?.phase, .ringing)
            StubServer.huddle { $0 = change }
            await eventually("\(change) ends the ring") { system.ended[id] == reason }
            XCTAssertNil(calls.calls[id])
        }
    }

    func testStaleAndUnansweredRingsStop() async throws {
        _ = try await signIn()
        StubServer.huddle { $0 = .stale }
        let stale = try XCTUnwrap(push(ring()))
        await eventually("a delayed push doesn't ring") { system.ended[stale] == .unanswered }

        StubServer.huddle { $0 = .live }
        calls = makeCalls(ringTimeout: 0.3)
        let started = ContinuousClock.now
        let id = try XCTUnwrap(push(ring()))
        await eventually("unanswered") { system.ended[id] == .unanswered }
        XCTAssertGreaterThanOrEqual(ContinuousClock.now - started, .milliseconds(290))
    }

    func testDeclinePostsTheDecline() async throws {
        _ = try await signIn()
        let id = try XCTUnwrap(push(ring()))
        await eventually("caller name") { system.callers[id] == "Jamie Chen" }
        calls.performEnd(id)
        XCTAssertNil(calls.calls[id])
        await eventually("decline") { requests("POST /api/messages/\(StubServer.noticeID)/huddle/decline") == 1 }
        XCTAssertNil(system.ended[id], "The person ended it: CallKit already knows")
        XCTAssertEqual(requests("POST /api/conversations/\(StubServer.dm)/call"), 0)
    }

    func testRingStopEndsOnlyARingThatWasNotAnswered() async throws {
        _ = try await signIn()
        // Only the ring-stop notices the change, not the ring's own checks.
        calls = makeCalls(ringCheck: .seconds(30))
        let ringing = try XCTUnwrap(push(ring()))
        await eventually("caller name") { system.callers[ringing] == "Jamie Chen" }
        StubServer.huddle { $0 = .declinedByMe }
        let stopped = await calls.ringStop(ring("ring-stop"))
        XCTAssertTrue(stopped)
        XCTAssertEqual(system.ended[ringing], .declinedElsewhere)

        StubServer.huddle { $0 = .live }
        let answered = try XCTUnwrap(push(ring()))
        XCTAssertTrue(calls.performAnswer(answered))
        await eventually("joined") { calls.calls[answered]?.phase == .connected }
        // The server also stops the ring on the device that answered.
        let late = await calls.ringStop(ring("ring-stop"))
        XCTAssertFalse(late)
        XCTAssertNil(system.ended[answered])
        XCTAssertEqual(calls.current?.id, answered)
        let foreign = await calls.ringStop(ring("ring-stop", user: UUID().uuidString))
        XCTAssertFalse(foreign)
    }

    // MARK: Joining

    func testAnswerJoinsWithTheProtocolAndRetriesThenLeaves() async throws {
        _ = try await signIn()
        StubServer.connectedStatuses { $0 = [409, 503] }
        let id = try XCTUnwrap(push(ring()))
        XCTAssertTrue(calls.performAnswer(id))
        XCTAssertFalse(calls.performAnswer(id), "Answered once")
        await eventually("announced") { calls.calls[id]?.noticeID == StubServer.noticeID && calls.calls[id]?.notice != nil }
        let call = try XCTUnwrap(calls.calls[id])
        XCTAssertEqual(call.phase, .connected)
        XCTAssertEqual(call.participants, [StubServer.id, StubServer.jamieID])
        let fake = try XCTUnwrap(media.last)
        XCTAssertEqual(fake.connected?.url.absoluteString, "wss://livekit.example.invalid")
        XCTAssertEqual(fake.connected?.token, "livekit-token")
        XCTAssertEqual(fake.microphone, [true], "Answering is a phone call: the microphone is on")
        XCTAssertEqual(requests("POST /api/conversations/\(StubServer.dm)/call"), 1)
        XCTAssertEqual(requests("POST /api/conversations/\(StubServer.dm)/call/connected"), 3)
        XCTAssertFalse(system.reports.contains("connected"), "CallKit connects an answered call itself")

        XCTAssertTrue(calls.performMute(id, muted: true))
        await eventually("muted") { fake.microphone == [true, false] }
        XCTAssertTrue(call.muted)

        await calls.leave()
        XCTAssertEqual(system.requests.last, [.end(id)])
        XCTAssertNil(calls.current)
        await eventually("left") { requests("POST /api/conversations/\(StubServer.dm)/call/left") == 1 }
        XCTAssertTrue(fake.disconnected)
        XCTAssertEqual(requests("POST /api/messages/\(StubServer.noticeID)/huddle/decline"), 0)
    }

    func testJoinStartsThroughCallKitAndLeavesTheOtherHuddle() async throws {
        let space = try await signIn(consent: false)
        await calls.join(StubServer.room, in: space)
        let first = try XCTUnwrap(calls.current)
        XCTAssertEqual(system.requests.first, [.start(first.id, handle: StubServer.room)])
        await eventually("connected") { first.phase == .connected }
        XCTAssertTrue(system.reports.contains("connected"))
        XCTAssertTrue(calls.isIn(StubServer.room, of: space))
        await eventually("announced") { requests("POST /api/conversations/\(StubServer.room)/call/connected") == 1 }
        XCTAssertNil(first.noticeID, "This channel's notice was deleted")

        await calls.join(StubServer.dm, in: space)
        let second = try XCTUnwrap(calls.current)
        XCTAssertNotEqual(second.id, first.id)
        XCTAssertEqual(system.requests.last, [.end(first.id), .start(second.id, handle: StubServer.dm)])
        await eventually("left the first") { requests("POST /api/conversations/\(StubServer.room)/call/left") == 1 }
        await eventually("in the second") { second.phase == .connected && second.noticeID == StubServer.noticeID }
        XCTAssertFalse(calls.isIn(StubServer.room, of: space))
        XCTAssertTrue(calls.isIn(StubServer.dm, of: space))
        XCTAssertEqual(calls.calls.count, 1)

        // Sign-out leaves it.
        await account.logout(switchServer: false)
        XCTAssertTrue(calls.calls.isEmpty)
        XCTAssertEqual(system.ended[second.id], .remoteEnded)
        await eventually("left the second") { requests("POST /api/conversations/\(StubServer.dm)/call/left") == 1 }
    }

    func testJoiningTheRingingHuddleAnswersIt() async throws {
        let space = try await signIn()
        let id = try XCTUnwrap(push(ring()))
        await eventually("caller name") { system.callers[id] == "Jamie Chen" }
        await calls.join(StubServer.dm, in: space)
        XCTAssertEqual(system.requests.last, [.answer(id)])
        await eventually("joined") { calls.current?.id == id && calls.current?.phase == .connected }
    }

    func testWithoutMicrophoneAccessTheCallJoinsMuted() async throws {
        let space = try await signIn()
        microphone = false
        await calls.join(StubServer.room, in: space)
        let call = try XCTUnwrap(calls.current)
        await eventually("connected") { call.phase == .connected && system.requests.count == 2 }
        XCTAssertTrue(call.muted)
        XCTAssertEqual(call.problem, CallError.microphone.errorDescription)
        XCTAssertEqual(system.requests.last, [.mute(call.id, true)])
        XCTAssertEqual(media.last?.microphone.contains(true), false, "The microphone is never published")
        XCTAssertFalse(calls.performMute(call.id, muted: false), "Unmuting needs access")
        await calls.setMuted(false)
        XCTAssertTrue(call.muted)
    }

    func testCallServiceProblemsEndTheCall() async throws {
        let space = try await signIn()
        StubServer.grant { $0 = .notConfigured }
        await calls.join(StubServer.room, in: space)
        await eventually("not configured") { space.notice == CallError.notConfigured.errorDescription }
        XCTAssertNil(calls.current)
        XCTAssertEqual(system.ended.values.first, .failed)

        space.notice = nil
        StubServer.grant { $0 = .ok("ws://livekit.example.invalid") }
        await calls.join(StubServer.room, in: space)
        await eventually("insecure") { space.notice == CallError.insecureMedia.errorDescription }
        XCTAssertNil(calls.current)
        XCTAssertNil(media.last?.connected, "Never connects to an unencrypted media server")
        XCTAssertEqual(requests("POST /api/conversations/\(StubServer.room)/call/left"), 0)

        space.notice = nil
        system.refuseRequests = true
        StubServer.grant { $0 = .ok("wss://livekit.example.invalid") }
        await calls.join(StubServer.room, in: space)
        XCTAssertNil(calls.current)
        XCTAssertNotNil(space.notice)
    }

    func testJoiningNeedsCallsAndMembership() async throws {
        StubServer.callsEnabled { $0 = false }
        let space = try await signIn()
        await calls.join(StubServer.room, in: space)
        await calls.join(UUID().uuidString, in: space)
        XCTAssertTrue(system.requests.isEmpty)
        XCTAssertNil(calls.current)
    }

    func testArchivedChannelsHaveNoNewHuddles() async throws {
        StubServer.conversations {
            $0 = #"{"conversations":[{"id":"\#(StubServer.room)","kind":"channel","workspaceId":"5d0e7c3a-1f2b-4c6d-8e9f-0a1b2c3d4e5f","name":"general","description":"","private":false,"memberIds":["\#(StubServer.id)"],"joined":true,"archived":true}]}"#
        }
        let space = try await signIn(consent: false)
        await calls.join(StubServer.room, in: space)
        XCTAssertTrue(system.requests.isEmpty)
        XCTAssertNil(calls.current)
    }

    func testMediaServerAddresses() {
        for valid in ["wss://livekit.example.org", "wss://livekit.example.org:7880", "wss://example.org/livekit"] {
            XCTAssertNotNil(HuddleProtocol.mediaURL(valid), valid)
        }
        for invalid in ["ws://livekit.example.org", "https://livekit.example.org", "wss://", "wss://user:pw@example.org",
                        "wss://example.org?x=1", "wss://example.org#x", "wss://exa mple.org", "livekit.example.org",
                        "ws://localhost:7880", "ws://127.0.0.1"] {
            XCTAssertNil(HuddleProtocol.mediaURL(invalid), invalid)
        }
        #if DEBUG
        XCTAssertNotNil(HuddleProtocol.mediaURL("ws://127.0.0.1:7880"))
        #endif
    }

    // MARK: Video

    /// Joined (or answered) and connected, with its fake media.
    private func joined() async throws -> (HuddleCall, FakeMedia) {
        let space = try await signIn(consent: false)
        await calls.join(StubServer.room, in: space)
        let call = try XCTUnwrap(calls.current)
        await eventually("connected") { call.phase == .connected }
        return (call, try XCTUnwrap(media.last))
    }

    func testTheCameraIsOffWhenJoiningAndAfterAnsweringARing() async throws {
        let (joined, joinedMedia) = try await joined()
        XCTAssertFalse(joined.camera.on)
        XCTAssertTrue(joinedMedia.camera.isEmpty, "Joining never starts the camera")
        await calls.leave()

        StubServer.huddle { $0 = .live }
        let space = try XCTUnwrap(account.workspace)
        space.pushToken = String(repeating: "ab", count: 32)
        let id = try XCTUnwrap(push(ring()))
        XCTAssertTrue(calls.performAnswer(id))
        await eventually("answered") { calls.calls[id]?.phase == .connected }
        let answered = try XCTUnwrap(calls.calls[id])
        XCTAssertFalse(answered.camera.on, "A ring is an audio call: video is turned on after joining")
        XCTAssertTrue(try XCTUnwrap(media.last).camera.isEmpty)
        XCTAssertEqual(try XCTUnwrap(media.last).microphone, [true], "The microphone keeps its behavior")
        XCTAssertEqual(cameraRequests, 0, "Nobody is asked for the camera before turning it on")
    }

    func testTurningOnTheCameraAsksForAccessAndWithoutItTheHuddleGoesOn() async throws {
        let (call, fake) = try await joined()
        cameraAllowed = false
        await calls.setCamera(true)
        XCTAssertEqual(cameraRequests, 1)
        XCTAssertEqual(call.problem, CallError.camera.errorDescription)
        XCTAssertFalse(call.camera.on)
        XCTAssertTrue(fake.camera.isEmpty)
        XCTAssertEqual(calls.current?.id, call.id, "Still in the huddle")
        XCTAssertEqual(call.phase, .connected)
        XCTAssertFalse(fake.disconnected)

        cameraAllowed = true
        await calls.setCamera(true)
        XCTAssertEqual(fake.camera, ["start front"])
        XCTAssertTrue(call.camera.on)
        XCTAssertNil(call.problem, "The old reason goes away once the camera runs")
        XCTAssertEqual(call.feeds, [VideoFeed(id: "local:camera", participant: StubServer.id, source: .camera, local: true)],
                       "The self-view")
        await calls.setCamera(false)
        XCTAssertEqual(fake.camera, ["start front", "pause"])
        XCTAssertTrue(call.feeds.isEmpty)

        hasCamera = false
        await calls.setCamera(true)
        XCTAssertEqual(call.problem, CallError.noCamera.errorDescription)
        XCTAssertEqual(cameraRequests, 2, "A device without a camera doesn't ask")
    }

    func testTheCameraPausesInTheBackgroundAndComesBackIfItWasOn() async throws {
        let (call, fake) = try await joined()
        await calls.setCamera(true)
        await calls.scene(active: false)
        XCTAssertEqual(fake.camera, ["start front", "pause"])
        XCTAssertTrue(call.camera.on, "Still on: it comes back")
        XCTAssertFalse(call.camera.live)
        XCTAssertTrue(call.feeds.isEmpty)
        XCTAssertEqual(call.phase, .connected, "The audio call goes on")
        await calls.scene(active: true)
        XCTAssertEqual(fake.camera, ["start front", "pause", "start front"])
        await calls.setCamera(false)
        await calls.scene(active: false)
        await calls.scene(active: true)
        XCTAssertEqual(fake.camera.count, 4, "Off stays off")

        // Turned on in the background (nothing on screen can, but a late tap could): it waits.
        await calls.scene(active: false)
        await calls.setCamera(true)
        XCTAssertEqual(fake.camera.count, 4)
        await calls.scene(active: true)
        XCTAssertEqual(fake.camera.last, "start front")
    }

    func testAHuddleJoinedInTheBackgroundStartsWithThePausedState() async throws {
        let space = try await signIn(consent: false)
        await calls.scene(active: false)
        await calls.join(StubServer.room, in: space)
        let call = try XCTUnwrap(calls.current)
        XCTAssertTrue(call.camera.background)
        await eventually("connected") { call.phase == .connected }
        await calls.setCamera(true)
        XCTAssertTrue(try XCTUnwrap(media.last).camera.isEmpty)
        await calls.scene(active: true)
        XCTAssertEqual(try XCTUnwrap(media.last).camera, ["start front"])
    }

    func testSwitchingCamerasTakesEffectWhileTheCameraRuns() async throws {
        let (call, fake) = try await joined()
        await calls.flipCamera()
        XCTAssertTrue(fake.camera.isEmpty)
        await calls.setCamera(true)
        XCTAssertEqual(fake.camera, ["start back"], "Opens the chosen camera")
        await calls.flipCamera()
        XCTAssertEqual(fake.camera.last, "switch front")
        await calls.scene(active: false)
        await calls.flipCamera()
        await calls.scene(active: true)
        XCTAssertEqual(fake.camera, ["start back", "switch front", "pause", "start back", "switch back"],
                       "Resumes the camera it used, then switches")
        fake.switchFails = true
        await calls.flipCamera()
        XCTAssertEqual(call.camera.facing, .back, "The camera it still uses")
        XCTAssertEqual(call.problem, CallError.cameraSwitch.errorDescription)
    }

    func testACameraThatDoesntStartTurnsOff() async throws {
        let (call, fake) = try await joined()
        fake.cameraFails = true
        await calls.setCamera(true)
        XCTAssertFalse(call.camera.on)
        XCTAssertEqual(call.problem, CallError.cameraFailed.errorDescription)
        XCTAssertEqual(call.phase, .connected)
        fake.cameraFails = false
        await calls.setCamera(true)
        XCTAssertTrue(call.camera.live)
        XCTAssertNil(call.problem)
    }

    func testOthersVideosMicrophonesAndSpeakersReachTheCall() async throws {
        let (call, fake) = try await joined()
        let jamie = StubServer.jamieID
        let camera = VideoFeed(id: "TR_cam", participant: jamie, source: .camera)
        let screen = VideoFeed(id: "TR_screen", participant: jamie, source: .screen)
        fake.feeds = [camera]
        fake.silent = [jamie]
        fake.onEvent?(.media)
        XCTAssertEqual(call.feeds, [camera])
        XCTAssertEqual(call.silent, [jamie])
        fake.feeds = [screen, camera]
        fake.onEvent?(.media)
        XCTAssertEqual(call.feeds, [camera, screen], "A new video comes last")
        fake.speaking = [jamie]
        fake.onEvent?(.speaking)
        XCTAssertEqual(call.speaking, [jamie])
        guard case .focus(let focus, _) = VideoStage(me: StubServer.id, participants: call.participants, feeds: call.feeds) else {
            return XCTFail("A shared screen is in focus")
        }
        XCTAssertEqual(focus.feed, screen)
        // Leaving releases the camera with the room.
        await calls.setCamera(true)
        XCTAssertEqual(fake.camera, ["start front"])
        await calls.leave()
        XCTAssertNil(calls.current)
        await eventually("disconnected") { fake.disconnected }
    }

    // MARK: Encrypted pushes

    /// A content key for the signed-in account, as registering stores it.
    private func contentKey() throws -> PushRecord.Key {
        let key = PushRecord.Key.random()
        try pushKeychain.store(PushRecord(origin: StubServer.origin, userID: StubServer.id, keys: [key]))
        return key
    }

    /// `info` the way the relay delivers it: only `k` and `e`, encrypted for `key`.
    private func encrypted(_ info: [AnyHashable: Any], key: PushRecord.Key, caller: String? = nil,
                           aps: [String: Any] = [:]) throws -> [AnyHashable: Any] {
        var fields = ["v": "1", "sentAt": "1800000000000"]
        for case let (name as String, value as String) in info { fields[name] = value }
        fields["caller"] = caller
        return ["aps": aps, "k": key.id, "e": try PushFixtures.encrypt(fields, key: key)]
    }

    func testAnEncryptedRingNamesItsCallerAtOnceAndAnEncryptedRingStopEndsIt() async throws {
        _ = try await signIn()
        let key = try contentKey()
        // Only the ring-stop notices the change, not the ring's own checks.
        calls = makeCalls(ringCheck: .seconds(30))
        let id = try XCTUnwrap(push(encrypted(ring(), key: key, caller: "Jamie")))
        XCTAssertEqual(system.callers[id], "Jamie", "Named before any request")
        XCTAssertNil(system.ended[id])
        XCTAssertEqual(calls.calls[id]?.phase, .ringing)
        await eventually("checked with the signed-in session") { system.callers[id] == "Jamie Chen" }
        XCTAssertEqual(requests("GET /api/messages/\(StubServer.noticeID)/thread"), 1)
        StubServer.huddle { $0 = .declinedByMe }
        let stopped = try await calls.ringStop(encrypted(ring("ring-stop"), key: key, aps: ["content-available": 1]))
        XCTAssertTrue(stopped)
        XCTAssertEqual(system.ended[id], .declinedElsewhere)
        XCTAssertNil(calls.calls[id])
    }

    func testEveryVoIPPushThatDoesntDecryptIsReportedThenEnded() async throws {
        _ = try await signIn()
        let key = try contentKey()
        var tampered = try encrypted(ring(), key: key, caller: "Mallory")
        tampered["e"] = String((tampered["e"] as? String ?? "").dropLast(4)) + "AAAA"
        let pushes: [(String, [AnyHashable: Any])] = [
            ("another key", try encrypted(ring(), key: .random(), caller: "Mallory")),
            ("tampered", tampered),
            ("another user", try encrypted(ring(user: UUID().uuidString), key: key, caller: "Mallory")),
            ("another server", try encrypted(ring(server: "https://other.example.invalid"), key: key, caller: "Mallory")),
            ("no payload", ["aps": [String: String](), "k": key.id]),
            ("no key ID", ["aps": [String: String](), "e": "AAAA"])
        ]
        for (reason, info) in pushes {
            let id = try XCTUnwrap(push(info), reason)
            XCTAssertEqual(system.callers[id], Ringing.unknownCaller, reason)
            XCTAssertEqual(system.ended[id], .failed, "\(reason): ended at once")
        }
        try pushKeychain.clear()
        let unkeyed = try XCTUnwrap(push(encrypted(ring(), key: key, caller: "Jamie")))
        XCTAssertEqual(system.ended[unkeyed], .failed, "No content key on this phone")
        XCTAssertEqual(system.incoming.count, pushes.count + 1)
        XCTAssertTrue(calls.calls.isEmpty)
        XCTAssertEqual(requests("GET /api/messages/\(StubServer.noticeID)/thread"), 0, "Nothing reaches the server")
        let stopped = try await calls.ringStop(encrypted(ring("ring-stop"), key: key))
        XCTAssertFalse(stopped)
    }

    func testCallerNamesFromThePayload() {
        XCTAssertEqual(Ringing.caller(named: "Huddle with Alice, Carol"), "Huddle with Alice, Carol")
        XCTAssertEqual(Ringing.caller(named: "  Alice \n"), "Alice")
        XCTAssertEqual(Ringing.caller(named: " "), Ringing.unknownCaller)
        XCTAssertEqual(Ringing.caller(named: nil), Ringing.unknownCaller, "Servers before 0.5.0")
        XCTAssertEqual(Ringing.caller(named: 7), Ringing.unknownCaller)
        XCTAssertEqual(Ringing.caller(named: String(repeating: "a", count: 500)).count, 200)
    }

    // MARK: Registration and storage

    func testVoIPTokenReachesOnlyServersThatRing() async throws {
        let space = try await signIn()
        let push = try XCTUnwrap(space.pushToken)
        let voip = String(repeating: "cd", count: 32)
        await account.voipTokenChanged(voip)
        XCTAssertTrue(StubServer.deviceBodies.current.isEmpty, "Older servers reject voipToken")
        XCTAssertNil(space.voipToken)

        await account.logout(switchServer: false)
        // A server before 0.5.0 with its own APNs key, which rings phones.
        StubServer.ios { $0 = true }
        StubServer.rings { $0 = true }
        StubServer.deviceBodies { $0 = [] }
        await account.connect(StubServer.origin)
        await account.login(email: "alex@example.invalid", password: "example")
        let ringing = try XCTUnwrap(account.workspace)
        XCTAssertEqual(ringing.config.push?.rings, true)
        ringing.pushToken = push
        await account.voipTokenChanged(voip)
        XCTAssertEqual(StubServer.deviceBodies.current.last, ["platform": "ios", "token": push, "voipToken": voip])
        XCTAssertEqual(ringing.voipToken, voip)
        XCTAssertEqual(try keychain.read()?.voipToken, voip)
        XCTAssertEqual(try keychain.read()?.pushToken, push)
        await account.voipTokenChanged(voip)
        XCTAssertEqual(StubServer.deviceBodies.current.count, 1, "Unchanged token: nothing to send")
        await account.voipTokenChanged(nil)
        XCTAssertEqual(StubServer.deviceBodies.current.last, ["platform": "ios", "token": push])
        XCTAssertNil(try keychain.read()?.voipToken)
        await account.voipTokenChanged(voip)
        await account.disablePush(ringing)
        XCTAssertEqual(StubServer.deviceBodies.current.last, ["platform": "ios", "token": push],
                       "Deleting never sends the VoIP token")
        XCTAssertNil(try keychain.read()?.pushToken)
        XCTAssertNil(try keychain.read()?.voipToken)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: JSONEncoder().encode(PushDevice.direct(token: push, voip: nil, key: nil)))
                        as? [String: String], ["platform": "ios", "token": push])
        XCTAssertNil(try pushKeychain.read(), "Plaintext servers need no content key")
    }

    func testRestoreWaitsForTheSameSessionWhenARingStartsTheApp() async throws {
        _ = try await signIn()
        let restarted = Account(keychain: keychain, pushKeychain: pushKeychain) { server in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StubServer.self]
            return Transport(server, configuration: configuration)
        }
        StubServer.requests { $0 = [] }
        async let first = restarted.signedIn()
        async let second = restarted.signedIn()
        let (one, two) = await (first, second)
        XCTAssertNotNil(one)
        XCTAssertTrue(one === two)
        XCTAssertEqual(requests("GET /api/me"), 1, "One restore")
        XCTAssertFalse(restarted.mayRing, "No push consent stored")
    }

    func testKeychainMovesOlderSessionsToAfterFirstUnlock() throws {
        let service = "org.omnichat.tests.\(UUID().uuidString)"
        let keychain = Keychain(service: service)
        defer { try? keychain.clear() }
        let server = try Server("https://chat.example.org")
        let cookie = "__Host-omnichat_session=\(String(repeating: "A", count: 43)); Path=/; HttpOnly; Secure"
        let session = try Session(server: server, userID: UUID().uuidString, setCookie: cookie)
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service, kSecAttrAccount as String: "active"]
        var item = query
        item[kSecValueData as String] = try JSONEncoder().encode(session)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let added = SecItemAdd(item as CFDictionary, nil)
        if added == errSecMissingEntitlement { throw XCTSkip("This unsigned test host has no Keychain") }
        XCTAssertEqual(added, errSecSuccess)
        XCTAssertEqual(try keychain.read(), session)
        var lookup = query
        lookup[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(lookup as CFDictionary, &result), errSecSuccess)
        let attributes = try XCTUnwrap(result as? [String: Any])
        XCTAssertEqual(attributes[kSecAttrAccessible as String] as? String,
                       kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    }

    func testBothConfigurationsDeclareCallsAndRings() throws {
        let modes = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String])
        XCTAssertEqual(Set(modes), ["audio", "voip", "remote-notification"])
        let microphone = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String)
        XCTAssertFalse(microphone.isEmpty)
        // Asked the first time the camera is turned on in a huddle.
        let camera = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") as? String)
        XCTAssertTrue(camera.contains("huddle"), camera)
        XCTAssertFalse(camera.contains("doesn't use"), camera)
        XCTAssertNotNil(Bundle.main.url(forResource: "huddle-ring", withExtension: "caf"), "CallKit's ringtone")
    }
}

final class RingingTests: XCTestCase {
    private let me = "me", jamie = "jamie", sam = "sam"
    private let room = UUID().uuidString, notice = UUID().uuidString
    private let now = Date()

    private func message(started: TimeInterval = -5, ended: Bool = false, participants: [String]? = nil,
                         declined: [String] = [], room: String? = nil, id: String? = nil) -> Message {
        let author = User(id: jamie, name: "Jamie Chen", email: "jamie@example.org", portrait: nil)
        let start = now.addingTimeInterval(started).ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        let ids = participants ?? [jamie]
        return Message(id: id ?? notice, conversationId: room ?? self.room, author: author, markdown: "Started a huddle",
                       attachments: [], reactions: [], replyTo: nil, replyCount: 0, pinned: false, huddle: true,
                       giphyId: nil, createdAt: start, editedAt: nil,
                       huddleState: HuddleState(startedAt: start, endedAt: ended ? start : nil, participantIds: ids,
                                                activeIds: ended ? [] : ids, declinedIds: declined))
    }

    private func conversation(kind: String = "dm", members: [String]? = nil, joined: Bool = true) -> Conversation {
        Conversation(id: room, kind: kind, name: kind == "dm" ? "" : "design", description: "", private: true,
                     joined: joined, memberIds: members ?? [me, jamie], unreadCount: 0, mentionCount: 0,
                     firstUnreadId: nil, muted: false)
    }

    private func decide(_ notice: Message?, room: Conversation?, received: TimeInterval = -1) -> CallEnd? {
        Ringing.decide(notice: notice, noticeID: self.notice, conversationID: self.room, room: room, me: me,
                       receivedAt: now.addingTimeInterval(received), now: now)
    }

    func testRingDecisions() {
        let dm = conversation()
        XCTAssertNil(decide(message(), room: dm))
        XCTAssertNil(decide(message(), room: conversation(members: [me, jamie, sam])), "Group direct messages ring")
        XCTAssertEqual(decide(nil, room: dm), .remoteEnded)
        XCTAssertEqual(decide(message(ended: true), room: dm), .remoteEnded)
        XCTAssertEqual(decide(message(participants: [jamie, me]), room: dm), .answeredElsewhere)
        XCTAssertEqual(decide(message(declined: [me]), room: dm), .declinedElsewhere)
        XCTAssertNil(decide(message(declined: [sam]), room: conversation(members: [me, jamie, sam])))
        XCTAssertEqual(decide(message(), room: conversation(kind: "channel")), .failed, "Channel huddles chime once")
        XCTAssertEqual(decide(message(), room: conversation(joined: false)), .failed)
        XCTAssertEqual(decide(message(), room: nil), .failed, "Not a member")
        XCTAssertEqual(decide(message(room: UUID().uuidString), room: dm), .failed)
        XCTAssertEqual(decide(message(id: UUID().uuidString), room: dm), .failed)
        XCTAssertEqual(decide(message(started: -61), room: dm), .unanswered, "A delayed push doesn't ring")
        XCTAssertNil(decide(message(started: -59), room: dm))
        XCTAssertEqual(decide(message(), room: dm, received: -30), .unanswered)
        XCTAssertNil(decide(message(), room: dm, received: -29.9))
        var older = message()
        older.huddleState = nil
        XCTAssertEqual(decide(older, room: dm), .failed)
    }

    func testCallerNames() {
        let names = [jamie: "Jamie Chen", sam: "Sam"]
        let caller = { (room: Conversation?) in
            Ringing.caller(of: self.message(), in: room, name: { names[$0] }, title: { _ in "Jamie Chen, Sam" })
        }
        XCTAssertEqual(caller(conversation()), "Jamie Chen")
        XCTAssertEqual(caller(nil), "Jamie Chen")
        XCTAssertEqual(caller(conversation(members: [me, jamie, sam])), "Huddle with Jamie Chen, Sam")
        XCTAssertEqual(Ringing.caller(of: message(), in: conversation(), name: { _ in nil }, title: { _ in "" }),
                       "Jamie Chen", "The notice's author when the directory doesn't know them")
    }

    func testCallStatusAndElapsedTime() {
        let names = [jamie: "Jamie", sam: "Sam"]
        let name = { (id: String) in names[id] ?? "Former member" }
        func status(_ state: HuddleState?, others: [String] = ["jamie"], at offset: TimeInterval = 0) -> String? {
            state?.callStatus(others: others, name: name, now: now.addingTimeInterval(offset))
        }
        let start = now.addingTimeInterval(-5).ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        let waiting = HuddleState(startedAt: start, endedAt: nil, participantIds: [me], activeIds: [me], declinedIds: [])
        XCTAssertEqual(status(waiting), "Calling Jamie…")
        XCTAssertEqual(status(waiting, at: 26), "Jamie didn't answer")
        XCTAssertEqual(status(waiting, others: [jamie, sam]), "Calling Jamie and Sam…")
        let declined = HuddleState(startedAt: start, endedAt: nil, participantIds: [me], activeIds: [me], declinedIds: [sam])
        XCTAssertEqual(status(declined, others: [jamie, sam]), "Sam declined. Calling Jamie…")
        XCTAssertEqual(status(declined, others: [sam]), "Sam declined")
        let answered = HuddleState(startedAt: start, endedAt: nil, participantIds: [me, jamie], activeIds: [me, jamie],
                                   declinedIds: [])
        XCTAssertNil(status(answered))
        XCTAssertNil(status(HuddleState(startedAt: start, endedAt: start, participantIds: [me], activeIds: [],
                                        declinedIds: [])))
        XCTAssertNil(status(waiting, others: []))

        let base = "2026-01-01T10:00:00.000Z"
        let date = { (seconds: TimeInterval) in base.apiDate!.addingTimeInterval(seconds) }
        XCTAssertEqual(HuddleState.elapsed(since: base, now: date(5.9)), "0:05")
        XCTAssertEqual(HuddleState.elapsed(since: base, now: date(245)), "4:05")
        XCTAssertEqual(HuddleState.elapsed(since: base, now: date(3729)), "1:02:09")
        XCTAssertEqual(HuddleState.elapsed(since: base, now: date(-10)), "0:00")
    }
}
