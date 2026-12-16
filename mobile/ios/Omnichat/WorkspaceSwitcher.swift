import SwiftUI

/// The inbox title on a server with workspaces: the current workspace, with a menu that switches to
/// another of mine, showing its mentions or an unread dot, or joins an open one.
struct WorkspaceMenu: View {
    let space: Workspace

    var body: some View {
        let name = space.inboxTitle
        let elsewhere = space.activityElsewhere
        Menu {
            Section {
                ForEach(space.teams ?? []) { team in
                    Button { space.select(team.id) } label: { item(team) }
                }
            }
            if !space.joinable.isEmpty {
                Section {
                    ForEach(space.joinable) { team in
                        Button("Join \(team.name)", systemImage: "plus") { Task { await space.join(team) } }
                    }
                }
                .disabled(space.joiningTeam)
            }
        } label: {
            HStack(spacing: 5) {
                Text(name).font(.headline).foregroundStyle(Color.ink).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption.bold()).foregroundStyle(.secondary)
                if elsewhere {
                    Circle().fill(Color.iris).frame(width: 8, height: 8)
                }
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Switch workspace")
        .accessibilityValue(elsewhere ? "\(name), unread messages in other workspaces" : name)
    }

    /// The current workspace has a checkmark, the others their mentions, else a dot for unread messages.
    @ViewBuilder private func item(_ team: Team) -> some View {
        let activity = space.activity(team.id)
        if team.id == space.team?.id {
            Label(team.name, systemImage: "checkmark")
                .accessibilityLabel("\(team.name), current workspace")
        } else if activity.mentions > 0 {
            Text(team.name)
            Text(activity.mentions == 1 ? "1 mention" : "\(activity.mentions) mentions")
        } else if activity.unread {
            Label(team.name, systemImage: "circlebadge.fill")
                .accessibilityLabel("\(team.name), unread messages")
        } else {
            Text(team.name)
        }
    }
}

/// The inbox of someone in none of a server's workspaces, for example after being removed from the
/// last one: the workspaces they may join.
struct NoWorkspace: View {
    let space: Workspace

    var body: some View {
        Section {
            ContentUnavailableView {
                Label("You're not in a workspace yet", systemImage: "building.2")
            } description: {
                Text(space.joinable.isEmpty
                     ? "Ask an owner or admin of a workspace on this server to add you."
                     : "Join a workspace to start chatting.")
            }
            .listRowBackground(Color.clear)
        }
        if !space.joinable.isEmpty {
            Section("Workspaces you can join") {
                ForEach(space.joinable) { team in
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(team.name).fontWeight(.medium).foregroundStyle(Color.ink)
                            if let description = team.description?.trimmed, !description.isEmpty {
                                Text(description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                            if let count = team.memberCount {
                                Text(count == 1 ? "1 member" : "\(count) members")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                        Button("Join") { Task { await space.join(team) } }
                            .buttonStyle(.borderedProminent).tint(Color.iris)
                            .accessibilityLabel("Join \(team.name)")
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(Color.card)
                }
            }
            .disabled(space.joiningTeam)
        }
    }
}
