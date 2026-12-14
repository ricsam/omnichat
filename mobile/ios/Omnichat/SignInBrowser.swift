import AuthenticationServices
import UIKit

/// A fresh presentation context and continuation for each tap. No global URL handler:
/// only the active system browser session can return a callback to this sign-in.
@MainActor
final class SignInBrowser: NSObject, ASWebAuthenticationPresentationContextProviding {
    private let window: UIWindow
    private var session: ASWebAuthenticationSession?
    private var pending: CheckedContinuation<BrowserCallback, Error>?
    private var timer: Task<Void, Never>?

    private init(window: UIWindow) { self.window = window }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }

    static func open(_ url: URL, until deadline: ContinuousClock.Instant) async throws -> BrowserCallback {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let window = scenes.first(where: { $0.activationState == .foregroundActive })?.keyWindow else {
            throw OIDCError.unavailable
        }
        let browser = SignInBrowser(window: window)
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                browser.start(url, deadline: deadline, continuation: continuation)
            }
        } onCancel: {
            Task { @MainActor in browser.finish(.failure(CancellationError()), cancel: true) }
        }
    }

    private func start(_ url: URL, deadline: ContinuousClock.Instant,
                       continuation: CheckedContinuation<BrowserCallback, Error>) {
        pending = continuation
        let session = ASWebAuthenticationSession(url: url, callback: .customScheme(OIDCAttempt.scheme)) {
            [weak self] callback, error in
            let result: Result<BrowserCallback, Error>
            if let callback, error == nil {
                result = .success(BrowserCallback(url: callback))
            } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                result = .failure(CancellationError())
            } else {
                result = .failure(OIDCError.unavailable)
            }
            Task { @MainActor in self?.finish(result) }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = true
        self.session = session
        guard session.start() else { finish(.failure(OIDCError.unavailable)); return }
        timer = Task { [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            self?.finish(.failure(OIDCError.timedOut), cancel: true)
        }
    }

    private func finish(_ result: Result<BrowserCallback, Error>, cancel: Bool = false) {
        guard let pending else { return }
        self.pending = nil
        timer?.cancel()
        if cancel { session?.cancel() }
        session = nil
        pending.resume(with: result)
    }
}
