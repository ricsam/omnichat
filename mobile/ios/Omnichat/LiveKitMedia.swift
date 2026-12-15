import AVFAudio
import AVFoundation
import LiveKit
import SwiftUI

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

    /// With the camera on, the phone is in front of you rather than at your ear: sound that plays from
    /// the receiver moves to the speaker, as in other video calls. Headsets and Bluetooth stay.
    static func preferSpeaker() {
        let session = AVAudioSession.sharedInstance()
        guard session.currentRoute.outputs.contains(where: { $0.portType == .builtInReceiver }) else { return }
        try? session.overrideOutputAudioPort(.speaker)
    }
}

/// One LiveKit room for one huddle: the microphone and, once turned on, the camera out; everyone's
/// audio, cameras and shared screens in. Video only flows for tiles on screen (adaptive stream), and
/// this phone sends only the video layers someone watches (dynacast).
@MainActor
final class LiveKitMedia: NSObject, HuddleMedia, RoomDelegate {
    // The coordinator pauses the camera in the background itself (`CallCoordinator.scene`).
    private let room = Room(roomOptions: RoomOptions(adaptiveStream: true, dynacast: true,
                                                     suspendLocalVideoTracksInBackground: false))
    var onEvent: ((MediaEvent) -> Void)?

    override init() {
        super.init()
        room.add(delegate: self)
    }

    var participants: [String] {
        let local = room.localParticipant.identity.map { [$0.stringValue] } ?? []
        return local + room.remoteParticipants.keys.map(\.stringValue).sorted()
    }

    var feeds: [VideoFeed] {
        var feeds: [VideoFeed] = []
        if let me = room.localParticipant.identity?.stringValue, let camera = localCamera, camera.track != nil, !camera.isMuted {
            feeds.append(VideoFeed(id: "local:\(camera.sid.stringValue)", participant: me, source: .camera, local: true))
        }
        for (identity, participant) in room.remoteParticipants {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values {
                guard publication.kind == .video, let source = Self.source(publication.source),
                      publication.track is VideoTrack, !publication.isMuted else { continue }
                feeds.append(VideoFeed(id: publication.sid.stringValue, participant: identity.stringValue, source: source))
            }
        }
        return feeds
    }

    var silent: Set<String> {
        Set(room.remoteParticipants.compactMap { identity, participant in
            let microphone = participant.trackPublications.values.first { $0.source == .microphone }
            return microphone.map(\.isMuted) == false ? nil : identity.stringValue
        })
    }

    var speaking: Set<String> {
        var ids = Set(room.remoteParticipants.values.filter(\.isSpeaking).compactMap { $0.identity?.stringValue })
        if room.localParticipant.isSpeaking, let me = room.localParticipant.identity?.stringValue { ids.insert(me) }
        return ids
    }

    private var localCamera: LocalTrackPublication? {
        room.localParticipant.trackPublications.values.first { $0.source == .camera } as? LocalTrackPublication
    }

    func connect(url: URL, token: String) async throws {
        CallAudio.prepare()
        try await room.connect(url: url.absoluteString, token: token,
                               connectOptions: ConnectOptions(autoSubscribe: false))
        for participant in room.remoteParticipants.values {
            for case let publication as RemoteTrackPublication in participant.trackPublications.values {
                Self.receive(publication)
            }
        }
    }

    func setMicrophone(_ enabled: Bool) async throws {
        try await room.localParticipant.setMicrophone(enabled: enabled)
    }

    func setCamera(_ enabled: Bool, facing: CameraState.Facing) async throws {
        let options = CameraCaptureOptions(position: facing == .front ? .front : .back)
        try await room.localParticipant.setCamera(enabled: enabled, captureOptions: options)
        if enabled { CallAudio.preferSpeaker() }
        onEvent?(.media)
    }

    func switchCamera(to facing: CameraState.Facing) async throws {
        guard let capturer = (localCamera?.track as? LocalVideoTrack)?.capturer as? CameraCapturer else {
            throw CallError.cameraSwitch
        }
        try await capturer.set(cameraPosition: facing == .front ? .front : .back)
    }

    /// Fills a camera's tile (cropped), fits a shared screen whole. This phone's front camera is
    /// mirrored for you only, never for others.
    func view(_ feed: VideoFeed) -> AnyView? {
        let track: Track? = if feed.local {
            localCamera?.track
        } else {
            room.remoteParticipants[Participant.Identity(from: feed.participant)]?.trackPublications.values
                .first { $0.sid.stringValue == feed.id }?.track
        }
        guard let video = track as? VideoTrack else { return nil }
        return AnyView(SwiftUIVideoView(video, layoutMode: feed.source == .screen ? .fit : .fill, mirrorMode: .auto))
    }

    func disconnect() async {
        onEvent = nil
        await room.disconnect()
    }

    private nonisolated static func source(_ source: Track.Source) -> VideoFeed.Source? {
        switch source {
        case .camera: .camera
        case .screenShareVideo: .screen
        default: nil
        }
    }

    /// Everyone's sound (microphone and a shared screen's), and the video of cameras and shared screens.
    /// Adaptive stream pauses the video of tiles that aren't on screen.
    nonisolated static func receives(_ kind: Track.Kind, _ source: Track.Source) -> Bool {
        kind == .audio || (kind == .video && Self.source(source) != nil)
    }

    private nonisolated static func receive(_ publication: RemoteTrackPublication) {
        guard receives(publication.kind, publication.source) else { return }
        Task { try? await publication.set(subscribed: true) }
    }

    private nonisolated func changed(_ event: MediaEvent) {
        Task { @MainActor in self.onEvent?(event) }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didPublishTrack publication: RemoteTrackPublication) {
        Self.receive(publication)
        changed(.media)
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didUnpublishTrack publication: RemoteTrackPublication) {
        changed(.media)
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        changed(.media)
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        changed(.media)
    }

    nonisolated func room(_ room: Room, participant: Participant, trackPublication: TrackPublication, didUpdateIsMuted isMuted: Bool) {
        changed(.media)
    }

    nonisolated func room(_ room: Room, participant: LocalParticipant, didPublishTrack publication: LocalTrackPublication) {
        changed(.media)
    }

    nonisolated func room(_ room: Room, participant: LocalParticipant, didUnpublishTrack publication: LocalTrackPublication) {
        changed(.media)
    }

    nonisolated func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        changed(.speaking)
    }

    nonisolated func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        changed(.participants)
    }

    nonisolated func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        changed(.participants)
    }

    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        changed(.disconnected)
    }
}
