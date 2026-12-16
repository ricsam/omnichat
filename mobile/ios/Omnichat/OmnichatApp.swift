import SwiftUI

@main
struct OmnichatApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView(account: delegate.account)
                .environment(delegate.calls)
                .tint(.iris)
                .task { await delegate.account.restore() }
        }
        .onChange(of: phase) { _, phase in
            // Launch registers push itself; returning to the foreground refreshes it when due.
            if phase == .active { Task { await delegate.account.foreground() } }
            // A huddle's camera pauses in the background and comes back in the foreground.
            if phase == .active || phase == .background {
                Task { await delegate.calls.scene(active: phase == .active) }
            }
        }
    }
}

private struct RootView: View {
    let account: Account
    var body: some View {
        if let workspace = account.workspace {
            InboxView(space: workspace, account: account).id(workspace.id)
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    Image("Wordmark").resizable().aspectRatio(contentMode: .fit)
                        .frame(width: 166).accessibilityLabel("Omnichat")
                    Image("Coast").resizable().aspectRatio(contentMode: .fit)
                        .clipShape(RoundedRectangle(cornerRadius: 20)).accessibilityHidden(true)
                    if account.restoring {
                        if let error = account.error {
                            WarningText(message: error)
                            Button("Try again") { Task { await account.restore() } }.buttonStyle(ActionStyle())
                            Button("Sign out and change server") { Task { await account.logout(switchServer: true) } }
                        } else {
                            ProgressView("Restoring session…").frame(maxWidth: .infinity)
                        }
                    } else if let server = account.transport?.server, let config = account.config {
                        SignIn(account: account, server: server, config: config).id(server.origin)
                    } else {
                        ServerPicker(account: account)
                    }
                }
                .disabled(account.busy)
                .frame(maxWidth: 450)
                .padding(24)
                .padding(.top, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Color.rail.ignoresSafeArea())
        }
    }
}

private struct ServerPicker: View {
    let account: Account
    @State private var address = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Find your workspace").font(.title.bold()).foregroundStyle(Color.ink)
            Text("Enter the server address your team uses for Omnichat.").foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 8) {
                Text("Server address").font(.subheadline.weight(.semibold))
                TextField("https://chat.example.org", text: $address)
                    .keyboardType(.URL).textContentType(.URL)
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
                    .submitLabel(.continue).onSubmit(connect)
                    .padding().background(Color.card, in: RoundedRectangle(cornerRadius: 12))
            }
            if let error = account.error { WarningText(message: error) }
            Button(action: connect) {
                if account.busy { ProgressView().tint(Color.onIris) }
                else { Label("Continue", systemImage: "arrow.right") }
            }
            .buttonStyle(ActionStyle()).disabled(address.trimmed.isEmpty)
            Label("Use a server you trust. Your account and messages live there.", systemImage: "lock.shield")
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func connect() { Task { await account.connect(address) } }
}

private struct SignIn: View {
    let account: Account
    let server: Server
    let config: PublicConfig
    @State private var email = ""
    @State private var password = ""
    @FocusState private var passwordFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Welcome back").font(.title.bold()).foregroundStyle(Color.ink)
            VStack(alignment: .leading, spacing: 6) {
                Text(config.name).font(.headline).lineLimit(2)
                Label(server.origin, systemImage: server.secure ? "lock.fill" : "exclamationmark.triangle")
                    .font(.subheadline.monospaced()).textSelection(.enabled)
                    .foregroundStyle(server.secure ? Color.secondary : .danger)
            }
            if let error = account.error { WarningText(message: error) }
            providerButtons
            VStack(spacing: 0) {
                TextField("Email address", text: $email)
                    .keyboardType(.emailAddress).textContentType(.username)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.next).onSubmit { passwordFocused = true }.padding()
                Divider().padding(.leading)
                SecureField("Password", text: $password)
                    .textContentType(.password).focused($passwordFocused)
                    .submitLabel(.go).onSubmit(login).padding()
            }
            .background(Color.card, in: RoundedRectangle(cornerRadius: 12))
            Button(action: login) {
                if account.busy && account.pendingProviderID == nil { ProgressView().tint(Color.onIris) }
                else { Label("Sign in", systemImage: "arrow.right") }
            }
            .buttonStyle(ActionStyle()).disabled(email.trimmed.isEmpty || password.isEmpty)
            Button("Change server", systemImage: "server.rack") { account.selectServer() }
                .frame(maxWidth: .infinity, minHeight: 44)
        }
    }

    @ViewBuilder private var providerButtons: some View {
        let providers = config.signInProviders
        if !providers.isEmpty {
            ForEach(providers) { provider in
                Button {
                    passwordFocused = false
                    password = ""
                    Task { await account.login(providerID: provider.id) }
                } label: {
                    HStack {
                        if account.pendingProviderID == provider.id { ProgressView() }
                        else { Image(systemName: "key.horizontal.fill") }
                        Text("Continue with \(provider.label)").font(.headline)
                    }
                    .padding(.horizontal).frame(maxWidth: .infinity, minHeight: 50)
                    .background(Color.card, in: RoundedRectangle(cornerRadius: 12))
                }
                .accessibilityHint("Opens the system browser to sign in")
            }
            HStack {
                Rectangle().frame(height: 1)
                Text("or sign in with email").font(.footnote).fixedSize()
                Rectangle().frame(height: 1)
            }.foregroundStyle(.secondary)
        } else if config.mobileOidc != true, config.providers?.isEmpty == false {
            Label("Ask your administrator to upgrade Omnichat for mobile single sign-on. You can still use a local account.",
                  systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func login() {
        guard !email.trimmed.isEmpty, !password.isEmpty else { return }
        Task { await account.login(email: email, password: password) }
    }
}
