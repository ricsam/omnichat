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
                if let team = space.team {
                    LabeledContent("Workspace", value: team.name)
                    if let role = team.roleLabel(for: space.me.id) { LabeledContent("Your role", value: role) }
                } else if space.teams == nil {
                    LabeledContent("Workspace", value: space.config.name)
                }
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
                let mode = account.pushMode(space.config)
                if mode != .none || space.pushToken != nil {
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
                    }
                    if mode != .none, !account.registering {
                        Text(Self.explanation(mode, rings: space.config.push?.rings == true, origin: space.api.session.origin))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    #else
                    Text("Push is not configured in this build.").foregroundStyle(.secondary)
                    #endif
                } else {
                    Text("This server can’t send push notifications to this app.").foregroundStyle(.secondary)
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

    /// What turning push on sends where, for each way the server delivers.
    static func explanation(_ mode: PushMode, rings: Bool, origin: String) -> String {
        let ring = rings ? " Huddles in direct messages ring this phone." : ""
        switch mode {
        case .relay(let relay, _):
            let host = URLComponents(string: relay.url)?.host ?? relay.url
            return "Notifications from \(origin) go through the Omnichat push relay (\(host)), and Apple delivers them. "
                + "Their content is encrypted for this device: the relay and Apple can’t read it." + ring
        case .direct:
            return (rings ? "Sends this device’s APNs and PushKit tokens to \(origin), " : "Sends this device’s APNs token to \(origin), ")
                + "which encrypts notifications for this device." + ring
        case .legacy, .none:
            return (rings ? "Sends this device’s APNs and PushKit tokens to \(origin) for this account."
                          : "Sends this device’s APNs token to \(origin) for this account.") + ring
        }
    }

    private func quiet(_ date: Date?) {
        Task {
            do { try await space.quiet(until: date) }
            catch { space.notice = error.localizedDescription }
        }
    }
}
