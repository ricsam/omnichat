import SwiftUI

struct MessageBrowser: View {
    let space: Workspace
    let panel: Panel
    @State private var query = ""
    @State private var matches: [Message] = []
    @State private var more = false
    @State private var busy = false
    @State private var error: String?
    @State private var request = UUID()

    var body: some View {
        List {
            if panel == .search {
                TextField(space.team.map { "Search \($0.name)" } ?? "Search all conversations", text: $query)
                    .submitLabel(.search).autocorrectionDisabled()
            }
            if let error { WarningText(message: error) }
            ForEach(matches) { message in
                // A reply kept in its thread opens there, at the reply.
                Button { space.open(message) } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        if let room = space.room(message.conversationId) {
                            Text(space.title(room)).font(.caption.bold()).foregroundStyle(Color.iris)
                        }
                        Text(message.author.name).font(.headline).foregroundStyle(Color.ink)
                        Text(message.displayText).font(.callout).lineLimit(4).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
                }
            }
            if busy {
                ProgressView().frame(maxWidth: .infinity)
            } else if more {
                Button("Show more") { Task { await fetch(older: true) } }
            } else if matches.isEmpty && error == nil && (panel != .search || !query.trimmed.isEmpty) {
                ContentUnavailableView("No messages", systemImage: "text.bubble")
            }
        }
        .task(id: query) { await fetch(older: false) }
    }

    private func fetch(older: Bool) async {
        let id = UUID()
        request = id
        error = nil
        if !older { matches = []; more = false }
        busy = true
        defer { if request == id { busy = false } }
        do {
            if panel == .search {
                guard !query.trimmed.isEmpty else { return }
                try await Task.sleep(for: .milliseconds(350))
            }
            // Search and saved messages stay in the current workspace.
            guard let page = try await space.browse(panel, text: query, before: older ? matches.last?.id : nil),
                  request == id, !Task.isCancelled else { return }
            matches += page.messages
            more = page.hasMore
        } catch {
            if request == id, !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
}
