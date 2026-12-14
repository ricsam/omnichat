import SwiftUI

struct AccountView: View {
    let space: Workspace
    let account: Account
    @State private var confirm = false
    @State private var changeServer = false

    var body: some View {
        Form {
            Section {
                HStack(spacing: 12) {
                    Avatar(user: space.me, size: 56)
                    VStack(alignment: .leading) {
                        Text(space.me.name).font(.headline)
                        Text(space.me.email).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                LabeledContent("Workspace", value: space.config.name)
                Label(space.api.session.origin, systemImage: "server.rack").font(.footnote.monospaced()).textSelection(.enabled)
            }
            Section("Notifications") {
                if let until = space.dndUntil, until > Date.now {
                    Text("Paused until \(until.formatted(date: .abbreviated, time: .shortened))")
                    Button("Resume notifications") { quiet(nil) }
                } else {
                    Menu("Do not disturb", systemImage: "moon") {
                        Button("For 1 hour") { quiet(.now.addingTimeInterval(3600)) }
                        Button("For 8 hours") { quiet(.now.addingTimeInterval(28800)) }
                        Button("For 1 day") { quiet(.now.addingTimeInterval(86400)) }
                    }
                }
                if space.config.push?.ios == true || space.pushToken != nil {
                    #if OMNICHAT_PUSH
                    if account.registering {
                        ProgressView("Updating notifications…")
                    } else if space.pushToken != nil {
                        Button("Disable push on this device", systemImage: "bell.slash") {
                            Task { await account.disablePush(space) }
                        }
                    } else {
                        Button("Enable push on this device", systemImage: "bell.badge") {
                            Task { await account.register(space, requestPermission: true) }
                        }
                        Text(space.config.push?.rings == true
                             ? "Sends this device’s APNs and PushKit tokens to \(space.api.session.origin) for this account. Huddles in direct messages ring this phone."
                             : "Sends this device’s APNs token to \(space.api.session.origin) for this account.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    #else
                    Text("Push is not configured in this build.").foregroundStyle(.secondary)
                    #endif
                } else {
                    Text("This server does not offer iOS push notifications.").foregroundStyle(.secondary)
                }
            }
            Section {
                Button("Change server", systemImage: "arrow.triangle.2.circlepath") { changeServer = true; confirm = true }
                Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                    changeServer = false; confirm = true
                }
            }
        }
        .confirmationDialog("Sign out and clear drafts?", isPresented: $confirm, titleVisibility: .visible) {
            Button(changeServer ? "Sign out and change server" : "Sign out", role: .destructive) {
                Task { await account.logout(switchServer: changeServer) }
            }
        }
    }

    private func quiet(_ date: Date?) {
        Task {
            do { try await space.quiet(until: date) }
            catch { space.notice = error.localizedDescription }
        }
    }
}
