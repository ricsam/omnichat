import AVFAudio
import Foundation
import Observation
import SwiftUI

/// A huddle on this phone: ringing, connecting or connected.
@MainActor @Observable
final class HuddleCall: Identifiable {
    enum Phase: Equatable { case ringing, connecting, connected }

    /// CallKit's ID for the call.
    let id: UUID
    let roomID: String
    let incoming: Bool
    let receivedAt: Date
    fileprivate(set) var phase: Phase
    /// The huddle's notice: a ring names it, and joining learns it once the server announced it.
    fileprivate(set) var noticeID: String?
    fileprivate(set) var notice: Message?
    fileprivate(set) var caller: String
    fileprivate(set) var muted = false
    /// User IDs in the LiveKit room, this phone included.
    fileprivate(set) var participants: [String] = []
    /// This phone's camera: off when joining, also after answering a ring.
    fileprivate(set) var camera = CameraState()
    /// The cameras and shared screens to show, this phone's camera included, as they appeared.
    fileprivate(set) var feeds: [VideoFeed] = []
    /// Others whose microphone is off, and who is speaking.
    fileprivate(set) var silent: Set<String> = []
    fileprivate(set) var speaking: Set<String> = []
    /// Something the person should know, such as joining muted.
    var problem: String?
    /// The signed-in account the call belongs to. Sign-out ends the call.
    @ObservationIgnored fileprivate(set) var space: Workspace?
    @ObservationIgnored fileprivate var target: NotificationTarget?
    @ObservationIgnored fileprivate var media: HuddleMedia?
    @ObservationIgnored fileprivate var ringing: Task<Void, Never>?
    /// What the camera does, as far as the coordinator knows, while it brings it in line with `camera`.
    @ObservationIgnored fileprivate var capturing = false
    @ObservationIgnored fileprivate var cameraPublished = false
    @ObservationIgnored fileprivate var cameraFacing = CameraState.Facing.front
    @ObservationIgnored fileprivate var applyingCamera = false

    fileprivate init(id: UUID, roomID: String, incoming: Bool, receivedAt: Date, phase: Phase, caller: String) {
        self.id = id
        self.roomID = roomID
        self.incoming = incoming
        self.receivedAt = receivedAt
        self.phase = phase
        self.caller = caller
    }

    /// The view showing a feed's video, while it shows.
    func view(_ feed: VideoFeed) -> AnyView? { media?.view(feed) }
}

/// Microphone permission, which tests replace.
struct Microphone: Sendable {
    /// Whether the app may record, without asking.
    var allowed: @MainActor @Sendable () -> Bool
    /// Asks if iOS never asked (only in the foreground), then says whether the app may record.
    var request: @MainActor @Sendable () async -> Bool

    static let system = Microphone(
        allowed: { AVAudioApplication.shared.recordPermission == .granted },
        request: {
            switch AVAudioApplication.shared.recordPermission {
            case .granted: true
            case .undetermined: await AVAudioApplication.requestRecordPermission()
            default: false
            }
        })
}

/// Huddles on this phone, through CallKit: rings from PushKit, Answer and Decline, in-app Join,
/// Start, Mute and Leave. One huddle at a time; joining another leaves the current one.
@MainActor @Observable
final class CallCoordinator {
    struct Timing {
        /// While ringing, how often the notice is checked.
        var ringCheck: Duration = .seconds(2)
        var ringTimeout: TimeInterval = Ringing.timeout
        /// Before `call/connected` is tried again after 409 or 503.
        var announceRetries: [Duration] = [.milliseconds(500), .milliseconds(1500)]
        /// How long `ring-stop` waits for a fresh notice to pick the reason.
        var ringStopWait: Duration = .seconds(2)
    }

    private(set) var calls: [UUID: HuddleCall] = [:]
    @ObservationIgnored private unowned let account: Account
    @ObservationIgnored let system: CallSystem
    @ObservationIgnored private let makeMedia: @MainActor () -> HuddleMedia
    @ObservationIgnored let microphone: Microphone
    @ObservationIgnored let camera: Camera
    @ObservationIgnored private let timing: Timing
    @ObservationIgnored private let now: () -> Date
    /// Whether the app is active: a huddle's camera runs only then.
    @ObservationIgnored private var active = true

    init(account: Account, system: CallSystem, media: @escaping @MainActor () -> HuddleMedia = { LiveKitMedia() },
         microphone: Microphone = .system, camera: Camera = .system, timing: Timing = Timing(),
         now: @escaping () -> Date = Date.init) {
        self.account = account
        self.system = system
        makeMedia = media
        self.microphone = microphone
        self.camera = camera
        self.timing = timing
        self.now = now
    }

    /// The huddle this phone is joining or in.
    var current: HuddleCall? { calls.values.first { $0.phase != .ringing } }

    func isIn(_ roomID: String, of space: Workspace) -> Bool {
        guard let current else { return false }
        return current.roomID == roomID && current.space === space
    }

    // MARK: In the app

    /// Join or Start: a call through CallKit, leaving any other huddle on this phone.
    func join(_ roomID: String, in space: Workspace) async {
        guard account.workspace === space, space.config.callsEnabled == true,
              let room = space.room(roomID), room.joined, !room.isArchived, !isIn(roomID, of: space) else { return }
        // Joining the huddle that is ringing here answers it.
        if let ringing = calls.values.first(where: { $0.phase == .ringing && $0.roomID == roomID && $0.space === space }) {
            do { try await system.request([.answer(ringing.id)]) } catch { _ = performAnswer(ringing.id) }
            return
        }
        let allowed = await microphone.request()
        guard account.workspace === space, !isIn(roomID, of: space) else { return }
        let call = HuddleCall(id: UUID(), roomID: roomID, incoming: false, receivedAt: now(), phase: .connecting,
                              caller: space.callTitle(room))
        call.space = space
        call.muted = !allowed
        call.camera.background = !active
        if !allowed { call.problem = CallError.microphone.errorDescription }
        let leaving = current.map { [CallRequest.end($0.id)] } ?? []
        calls[call.id] = call
        do {
            try await system.request(leaving + [.start(call.id, handle: roomID)])
        } catch {
            guard calls[call.id] === call, call.media == nil else { return }
            calls[call.id] = nil
            space.notice = "Could not start the huddle on this phone. Please try again."
        }
    }

    func leave() async {
        guard let call = current else { return }
        do { try await system.request([.end(call.id)]) }
        // CallKit no longer knows the call: end it here.
        catch { performEnd(call.id) }
    }

    func setMuted(_ muted: Bool) async {
        guard let call = current else { return }
        if !muted, !(await microphone.request()) {
            call.problem = CallError.microphone.errorDescription
            return
        }
        do { try await system.request([.mute(call.id, muted)]) }
        catch { _ = performMute(call.id, muted: muted) }
    }

    /// While the app shows the huddle: its notice, and whether the conversation is still there.
    func refresh() async {
        guard let call = current, let space = call.space, account.workspace === space else { return }
        if space.loaded, space.room(call.roomID)?.joined != true { return finish(call, .remoteEnded) }
        call.participants = call.media?.participants ?? call.participants
        if let media = call.media { show(media, in: call) }
        guard let id = call.noticeID else { return }
        do {
            let page = try await space.api.get(ThreadPage.self, "/messages/\(id)/thread",
                                               query: ThreadLog.Fetch.root.query)
            guard calls[call.id] === call, page.root.id == id else { return }
            call.notice = page.root
        } catch ChatError.status(404) {
            guard calls[call.id] === call else { return }
            call.notice = nil
            call.noticeID = nil
        } catch {
            // The next refresh tries again.
        }
    }

    /// Sign-out ends the old account's huddles: rings stop and joined huddles are left.
    func signedOut() {
        for call in Array(calls.values) {
            finish(call, call.phase == .ringing ? .failed : .remoteEnded)
        }
    }

    // MARK: Video

    /// The camera button. The first time, iOS asks for access; without it the huddle goes on and the
    /// huddle screen says how to allow it.
    func setCamera(_ on: Bool) async {
        guard let call = current, call.phase == .connected else { return }
        if on {
            guard camera.available() else { call.problem = CallError.noCamera.errorDescription; return }
            guard await camera.request() else { call.problem = CallError.camera.errorDescription; return }
            guard calls[call.id] === call else { return }
            // Why the camera didn't start before is old news now.
            let cameraProblems: [CallError] = [.camera, .cameraFailed, .cameraSwitch, .noCamera]
            if cameraProblems.map(\.errorDescription).contains(call.problem) { call.problem = nil }
        }
        call.camera.on = on
        await applyCamera(call)
    }

    func flipCamera() async {
        guard let call = current, call.phase == .connected else { return }
        call.camera.facing = call.camera.facing == .front ? .back : .front
        await applyCamera(call)
    }

    /// The app became active, or went to the background: iOS allows the camera only in the foreground,
    /// so it pauses there and comes back, if it was on. The huddle's audio goes on.
    func scene(active: Bool) async {
        self.active = active
        for call in Array(calls.values) where call.camera.background == active {
            call.camera.background = !active
            await applyCamera(call)
        }
    }

    /// Brings the camera in line with `call.camera`, one step at a time. A change made meanwhile is
    /// picked up by the loop that is already running, so the last change wins.
    private func applyCamera(_ call: HuddleCall) async {
        guard !call.applyingCamera else { return }
        call.applyingCamera = true
        defer { call.applyingCamera = false }
        while calls[call.id] === call, call.phase == .connected, let media = call.media {
            let want = call.camera
            if want.live, call.capturing, call.cameraFacing != want.facing {
                do {
                    try await media.switchCamera(to: want.facing)
                    call.cameraFacing = want.facing
                } catch {
                    call.camera.facing = call.cameraFacing
                    call.problem = CallError.cameraSwitch.errorDescription
                }
                continue
            }
            if want.live == call.capturing { return }
            if !want.live {
                // Pausing can't leave the camera on: count it as paused either way.
                try? await media.setCamera(false, facing: want.facing)
                call.capturing = false
                show(media, in: call)
                continue
            }
            do {
                try await media.setCamera(true, facing: want.facing)
            } catch {
                call.camera.on = false
                call.problem = CallError.cameraFailed.errorDescription
                show(media, in: call)
                return
            }
            call.capturing = true
            // The first start opens the wanted camera; a later one resumes the camera it used.
            if !call.cameraPublished { call.cameraFacing = want.facing }
            call.cameraPublished = true
            show(media, in: call)
        }
    }

    /// Who shows which video and whose microphone is off, as the media reports it.
    private func show(_ media: HuddleMedia, in call: HuddleCall) {
        let feeds = VideoFeed.ordered(previous: call.feeds, current: media.feeds)
        if feeds != call.feeds { call.feeds = feeds }
        let silent = media.silent
        if silent != call.silent { call.silent = silent }
    }

    // MARK: PushKit

    /// A VoIP push. iOS requires a CallKit report for every one before PushKit's completion, or it
    /// stops delivering them: report first, then end the call at once if it isn't a ring for this
    /// account. An encrypted ring decrypts first and names its caller at once; one that doesn't
    /// decrypt for the signed-in account is still reported, then ended.
    func incoming(_ info: [AnyHashable: Any], completion: @escaping @Sendable () -> Void) {
        let content = account.pushContent(info) ?? [:]
        let target = NotificationTarget(content)
        let rings = target?.kind == .ring
        let caller = rings ? Ringing.caller(named: content["caller"]) : Ringing.unknownCaller
        let call = HuddleCall(id: UUID(), roomID: target?.conversationID ?? "", incoming: true, receivedAt: now(),
                              phase: .ringing, caller: caller)
        call.camera.background = !active
        let id = call.id
        if let target, rings {
            call.target = target
            call.noticeID = target.messageID
            calls[id] = call
        }
        system.reportIncoming(id, handle: target?.conversationID ?? "Omnichat", caller: call.caller) { [weak self] shown in
            completion()
            // Once CallKit has the call: drop it if CallKit didn't show it (for example during
            // Focus), and end it at once if it isn't a ring. CallKit calls back on the main queue.
            let settle: @MainActor () -> Void = {
                guard let self else { return }
                if !shown { self.stopRinging(id, nil) } else if !rings { self.system.reportEnded(id, reason: .failed) }
            }
            if Thread.isMainThread { MainActor.assumeIsolated(settle) } else { Task { @MainActor in settle() } }
        }
        guard let target, calls[id] === call else { return }
        call.ringing = Task { await ring(call, target) }
    }

    /// A `ring-stop` background push: ends that ring, never a huddle this phone answered.
    /// Returns whether a ring ended.
    func ringStop(_ info: [AnyHashable: Any]) async -> Bool {
        guard let content = account.pushContent(info), let target = NotificationTarget(content),
              target.kind == .ringStop,
              let call = calls.values.first(where: {
                  $0.phase == .ringing && $0.noticeID == target.messageID && $0.roomID == target.conversationID
              }),
              let space = await bind(call, to: target) else { return false }
        // A fresh notice says why, if it comes quickly.
        let wait = timing.ringStopWait
        let reason = await withTaskGroup(of: CallEnd?.self) { group in
            group.addTask { await self.check(call, target: target, in: space) }
            group.addTask {
                try? await Task.sleep(for: wait)
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
        guard calls[call.id] === call, call.phase == .ringing else { return false }
        finish(call, reason ?? .remoteEnded)
        return true
    }

    private func ring(_ call: HuddleCall, _ target: NotificationTarget) async {
        guard let space = await bind(call, to: target) else { return stopRinging(call.id, .failed) }
        if !space.loaded || space.room(target.conversationID) == nil { await space.sync() }
        while calls[call.id] === call, call.phase == .ringing, !Task.isCancelled {
            if let end = await check(call, target: target, in: space) { return stopRinging(call.id, end) }
            let left = timing.ringTimeout - now().timeIntervalSince(call.receivedAt)
            guard left > 0 else { return stopRinging(call.id, .unanswered) }
            try? await Task.sleep(for: min(timing.ringCheck, .seconds(left)))
        }
    }

    /// The ring decisions on a fresh copy of the notice: nil while it should go on ringing.
    private func check(_ call: HuddleCall, target: NotificationTarget, in space: Workspace) async -> CallEnd? {
        let notice: Message?
        do {
            notice = try await space.api.get(ThreadPage.self, "/messages/\(target.messageID)/thread",
                                             query: ThreadLog.Fetch.root.query).root
        } catch ChatError.status(404) {
            notice = nil
        } catch {
            // Unreachable for now: ring on until the timeout.
            return now().timeIntervalSince(call.receivedAt) >= timing.ringTimeout ? .unanswered : nil
        }
        let room = space.room(target.conversationID)
        if let notice, notice.id == target.messageID, call.notice == nil, call.phase == .ringing {
            call.caller = Ringing.caller(of: notice, in: room, name: { space.users[$0]?.name }, title: space.title)
            system.reportCaller(call.id, handle: target.conversationID, caller: call.caller)
        }
        call.notice = notice
        return Ringing.decide(notice: notice, noticeID: target.messageID, conversationID: target.conversationID,
                              room: room, me: space.me.id, receivedAt: call.receivedAt, now: now(),
                              timeout: timing.ringTimeout)
    }

    /// The signed-in workspace a push may act on: same origin and user, with push consent.
    /// Restores the session first when iOS started the app in the background for the push.
    private func bind(_ call: HuddleCall, to target: NotificationTarget) async -> Workspace? {
        let space: Workspace
        if let bound = call.space {
            guard account.workspace === bound else { return nil }
            space = bound
        } else {
            guard let signedIn = await account.signedIn() else { return nil }
            space = signedIn
        }
        guard space.pushToken != nil, target.matches(space.api.session) else { return nil }
        call.space = space
        return space
    }

    /// Ends a call that is still ringing; `reason` nil when CallKit never showed it.
    private func stopRinging(_ id: UUID, _ reason: CallEnd?) {
        guard let call = calls[id], call.phase == .ringing else { return }
        guard let reason else {
            calls[id] = nil
            call.ringing?.cancel()
            return
        }
        finish(call, reason)
    }

    // MARK: CallKit actions

    func performStart(_ id: UUID) -> Bool {
        guard let call = calls[id], !call.incoming, call.phase == .connecting, let space = call.space else { return false }
        system.reportCaller(id, handle: call.roomID, caller: call.caller)
        Task { await connect(call, in: space) }
        return true
    }

    func performAnswer(_ id: UUID) -> Bool {
        guard let call = calls[id], call.incoming, call.phase == .ringing, let target = call.target else { return false }
        call.ringing?.cancel()
        call.ringing = nil
        call.phase = .connecting
        Task {
            guard let space = await bind(call, to: target) else { return finish(call, .failed) }
            // No permission prompt on a locked phone: without access, join muted.
            if !microphone.allowed() {
                call.muted = true
                call.problem = CallError.microphone.errorDescription
            }
            await connect(call, in: space)
        }
        return true
    }

    /// Hang-up from CallKit or the app: Decline while ringing, else leave.
    func performEnd(_ id: UUID) {
        guard let call = calls[id] else { return }
        calls[id] = nil
        call.ringing?.cancel()
        guard call.phase == .ringing else { return hangUp(call) }
        guard let target = call.target else { return }
        Task {
            // Declining also stops the ring on this person's other phones and browser tabs.
            guard let space = await bind(call, to: target) else { return }
            await HuddleProtocol.decline(space.api, notice: target.messageID)
        }
    }

    func performMute(_ id: UUID, muted: Bool) -> Bool {
        guard let call = calls[id], call.phase != .ringing else { return false }
        guard muted || microphone.allowed() else {
            call.problem = CallError.microphone.errorDescription
            return false
        }
        call.muted = muted
        if let media = call.media, call.phase == .connected {
            Task { try? await media.setMicrophone(!muted) }
        }
        return true
    }

    /// CallKit dropped every call, for example after its daemon restarted.
    func systemReset() {
        for call in Array(calls.values) {
            calls[call.id] = nil
            call.ringing?.cancel()
            if call.phase != .ringing { hangUp(call) }
        }
    }

    // MARK: Joining and leaving

    private func connect(_ call: HuddleCall, in space: Workspace) async {
        let media = makeMedia()
        call.media = media
        media.onEvent = { [weak self, weak call] event in
            guard let self, let call, self.calls[call.id] === call else { return }
            switch event {
            case .participants:
                call.participants = call.media?.participants ?? []
                if let media = call.media { self.show(media, in: call) }
            case .media: if let media = call.media { self.show(media, in: call) }
            case .speaking: call.speaking = call.media?.speaking ?? []
            case .disconnected: self.finish(call, .remoteEnded)
            }
        }
        do {
            let grant = try await HuddleProtocol.grant(space.api, room: call.roomID)
            guard calls[call.id] === call else { return await media.disconnect() }
            try await media.connect(url: grant.url, token: grant.token)
            guard calls[call.id] === call else { return await media.disconnect() }
        } catch {
            guard calls[call.id] === call else { return }
            space.notice = (error as? CallError)?.errorDescription ?? (error as? ChatError)?.errorDescription
                ?? CallError.connection.errorDescription
            return finish(call, .failed)
        }
        call.phase = .connected
        call.participants = media.participants
        show(media, in: call)
        if !call.incoming { system.reportConnected(call.id) }
        // Like a phone call, the microphone is on unless iOS doesn't allow it. The camera stays off
        // until the person turns it on.
        if !call.muted {
            do { try await media.setMicrophone(true) } catch {
                call.muted = true
                call.problem = CallError.microphone.errorDescription
            }
        }
        if call.muted, calls[call.id] === call { try? await system.request([.mute(call.id, true)]) }
        do {
            let notice = try await HuddleProtocol.announce(space.api, room: call.roomID, retries: timing.announceRetries)
            guard calls[call.id] === call else { return }
            call.noticeID = notice?.id
            call.notice = notice
        } catch {
            if calls[call.id] === call { call.problem = CallError.announce.errorDescription }
        }
    }

    /// Ends a call that the person didn't hang up here, and tells CallKit why.
    private func finish(_ call: HuddleCall, _ reason: CallEnd) {
        guard calls[call.id] === call else { return }
        calls[call.id] = nil
        call.ringing?.cancel()
        system.reportEnded(call.id, reason: reason)
        if call.phase != .ringing { hangUp(call) }
    }

    private func hangUp(_ call: HuddleCall) {
        let media = call.media, space = call.space, joined = call.phase == .connected
        call.media = nil
        Task {
            await media?.disconnect()
            if joined, let space { await HuddleProtocol.left(space.api, room: call.roomID) }
        }
    }
}
