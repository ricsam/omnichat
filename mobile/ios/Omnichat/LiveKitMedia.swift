import AVFAudio
import LiveKit

/// CallKit owns the audio session during huddles (LiveKit's CallKit guidance): LiveKit never
/// configures or activates it, and its audio engine runs only while CallKit's session is active.
@MainActor
enum CallAudio {
    private static var prepared = false

    /// Before connecting a room, and before CallKit activates the session.
    static func prepare() {
        guard !prepared else { return }
        prepared = true
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        try? AudioManager.shared.setEngineAvailability(.none)
    }

    static func activated(_ session: AVAudioSession) {
        prepare()
        try? session.setCategory(.playAndRecord, mode: .voiceChat)
        do {
            try AudioManager.shared.setEngineAvailability(.default)
        } catch {
            // Without microphone access, still play the others.
            try? AudioManager.shared.setEngineAvailability(.init(isInputAvailable: false, isOutputAvailable: true))
        }
    }

    static func deactivated() {
        try? AudioManager.shared.setEngineAvailability(.none)
    }
}

/// One LiveKit room for one huddle: the microphone out, everyone's audio in, no video.
@MainActor
final class LiveKitMedia: NSObject, HuddleMedia, RoomDelegate {
    private let room = Room()
    var onEvent: ((MediaEvent) -> Void)?

    override init() {
        super.init()
        room.add(delegate: self)
    }

    var participants: [String] {
        let local = room.localParticipant.identity.map { [$0.stringValue] } ?? []
        return local + room.remoteParticipants.keys.map(\.stringValue).sorted()
    }

    func connect(url: URL, token: String) async throws {
        CallAudio.prepare()
        try await room.connect(url: url.absoluteString, token: token,
                               connectOptions: ConnectOptions(autoSubscribe: false))
        for participant in room.remoteParticipants.values {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values {
                Self.listen(to: publication)
            }
        }
    }

    func setMicrophone(_ enabled: Bool) async throws {
        try await room.localParticipant.setMicrophone(enabled: enabled)
    }

    func disconnect() async {
        onEvent = nil
        await room.disconnect()
    }

    /// Subscribes to audio only: video and screen sharing stay in the browser.
    private nonisolated static func listen(to publication: RemoteTrackPublication) {
        guard publication.kind == .audio else { return }
        Task { try? await publication.set(subscribed: true) }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didPublishTrack publication: RemoteTrackPublication) {
        Self.listen(to: publication)
    }

    nonisolated func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        Task { @MainActor in self.onEvent?(.participants) }
    }

    nonisolated func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        Task { @MainActor in self.onEvent?(.participants) }
    }

    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor in self.onEvent?(.disconnected) }
    }
}
