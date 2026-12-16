import AVFAudio
import CallKit

/// A change the app asks CallKit for. CallKit then performs it through the coordinator, which keeps
/// the system call screen, the lock screen and the app in step.
enum CallRequest: Equatable, Sendable {
    case start(UUID, handle: String)
    case answer(UUID)
    case end(UUID)
    case mute(UUID, Bool)
}

/// What the coordinator needs from CallKit. Tests use a fake.
@MainActor
protocol CallSystem: AnyObject {
    /// Must be called for every VoIP push before PushKit's completion. `completion` says whether
    /// CallKit shows the call (it doesn't for a blocked caller or Focus, for example).
    func reportIncoming(_ id: UUID, handle: String, caller: String, completion: @escaping @Sendable (Bool) -> Void)
    func reportCaller(_ id: UUID, handle: String, caller: String)
    /// An outgoing call connected (CallKit already knows it is connecting).
    func reportConnected(_ id: UUID)
    /// A call that ended without the person hanging up on this phone.
    func reportEnded(_ id: UUID, reason: CallEnd)
    func request(_ requests: [CallRequest]) async throws
}

@MainActor
final class CallKitSystem: NSObject, CallSystem, @preconcurrency CXProviderDelegate {
    private let provider: CXProvider
    private let controller = CXCallController(queue: .main)
    weak var coordinator: CallCoordinator?

    override init() {
        let configuration = CXProviderConfiguration()
        // Huddles ring and start as audio calls; video is turned on in the app after joining.
        configuration.supportsVideo = false
        configuration.maximumCallGroups = 1
        configuration.maximumCallsPerCallGroup = 1
        configuration.supportedHandleTypes = [.generic]
        configuration.includesCallsInRecents = false
        configuration.ringtoneSound = "huddle-ring.caf"
        provider = CXProvider(configuration: configuration)
        super.init()
        provider.setDelegate(self, queue: nil)
    }

    private static func update(handle: String, caller: String) -> CXCallUpdate {
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: handle)
        update.localizedCallerName = caller
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = false
        return update
    }

    func reportIncoming(_ id: UUID, handle: String, caller: String, completion: @escaping @Sendable (Bool) -> Void) {
        provider.reportNewIncomingCall(with: id, update: Self.update(handle: handle, caller: caller)) { error in
            completion(error == nil)
        }
    }

    func reportCaller(_ id: UUID, handle: String, caller: String) {
        provider.reportCall(with: id, updated: Self.update(handle: handle, caller: caller))
    }

    func reportConnected(_ id: UUID) {
        provider.reportOutgoingCall(with: id, connectedAt: nil)
    }

    func reportEnded(_ id: UUID, reason: CallEnd) {
        let ended: CXCallEndedReason = switch reason {
        case .remoteEnded: .remoteEnded
        case .answeredElsewhere: .answeredElsewhere
        case .declinedElsewhere: .declinedElsewhere
        case .unanswered: .unanswered
        case .failed: .failed
        }
        provider.reportCall(with: id, endedAt: nil, reason: ended)
    }

    func request(_ requests: [CallRequest]) async throws {
        let actions: [CXAction] = requests.map { request in
            switch request {
            case .start(let id, let handle):
                let action = CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: handle))
                action.isVideo = false
                return action
            case .answer(let id): return CXAnswerCallAction(call: id)
            case .end(let id): return CXEndCallAction(call: id)
            case .mute(let id, let muted): return CXSetMutedCallAction(call: id, muted: muted)
            }
        }
        try await controller.request(CXTransaction(actions: actions))
    }

    // MARK: CXProviderDelegate, called on the main queue (the delegate queue is nil).

    func providerDidReset(_ provider: CXProvider) {
        coordinator?.systemReset()
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard coordinator?.performStart(action.callUUID) == true else { return action.fail() }
        provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: nil)
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        coordinator?.performAnswer(action.callUUID) == true ? action.fulfill() : action.fail()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        coordinator?.performEnd(action.callUUID)
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        coordinator?.performMute(action.callUUID, muted: action.isMuted) == true ? action.fulfill() : action.fail()
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        CallAudio.activated(audioSession)
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        CallAudio.deactivated()
    }
}
