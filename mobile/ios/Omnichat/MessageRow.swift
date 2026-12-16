import SwiftUI

/// Replying happens in threads: `thread` opens the message's thread.
enum MessageAction {
    case thread, jump(String), save, pin, react(String)
}

struct MessageRow: View {
    let space: Workspace
    let message: Message
    /// A short remark above the content, such as where else a thread reply was sent.
    var note: String? = nil
    /// The root of the thread this row is shown in: no thread links there, and no quote of the root.
    var thread: String? = nil
    let action: (MessageAction) -> Void

    /// Archived channels are read-only: their history can be read, threads included, and saved.
    private var archived: Bool { space.room(message.conversationId)?.isArchived == true }
    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Avatar(user: message.author, size: 36)
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Text(message.author.name).font(.subheadline.bold()).lineLimit(1)
                    if let date = message.createdAt.apiDate {
                        Text(date, format: .dateTime.month(.abbreviated).day().hour().minute())
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    if message.pinned == true { Image(systemName: "pin.fill").font(.caption).foregroundStyle(Color.iris) }
                    if space.saved.contains(message.id) { Image(systemName: "bookmark.fill").font(.caption).foregroundStyle(Color.iris) }
                    Menu("Message actions", systemImage: "ellipsis") { actions }
                        .labelStyle(.iconOnly).frame(minWidth: 36, minHeight: 28)
                }
                if let note {
                    Label(note, systemImage: "arrow.turn.down.right")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let preview = message.replyTo, preview.id != thread {
                    Button { action(.jump(preview.id)) } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Label(preview.authorName, systemImage: "arrowshape.turn.up.left.fill")
                                .font(.caption.bold()).lineLimit(1)
                            Text(preview.excerpt.displayMentions).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).padding(10)
                        .background(Color.soft, in: RoundedRectangle(cornerRadius: 10))
                    }
                }
                if let state = message.huddleState {
                    HuddleCard(space: space, message: message, state: state,
                               chat: thread == nil ? { action(.thread) } : nil)
                } else if !message.markdown.isEmpty {
                    Text(verbatim: message.markdown.displayMentions).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                if message.editedAt != nil { Text("Edited").font(.caption2).foregroundStyle(.secondary) }
                if message.giphyId != nil { Label("GIF · Open on web", systemImage: "photo").font(.footnote) }
                ForEach(message.attachments.indices, id: \.self) { i in
                    Label(message.attachments[i].name, systemImage: "paperclip").font(.footnote).foregroundStyle(.secondary)
                }
                // A huddle card offers its chat itself.
                if thread == nil, message.huddleState == nil, let count = message.replyCount, count > 0 {
                    Button { action(.thread) } label: {
                        Label("\(count) \(count == 1 ? "reply" : "replies")", systemImage: "bubble.left.and.bubble.right")
                            .font(.footnote.bold()).foregroundStyle(Color.iris)
                            .frame(minHeight: 32)
                    }
                    .accessibilityHint("Opens the thread")
                }
                if !message.reactions.isEmpty {
                    ScrollView(.horizontal) {
                        HStack {
                            ForEach(message.reactions, id: \.emoji) { reaction in
                                let mine = reaction.userIds.contains(space.me.id)
                                Button("\(reaction.emoji) \(reaction.userIds.count)") { action(.react(reaction.emoji)) }
                                    .font(.subheadline).padding(.vertical, 6).padding(.horizontal, 10)
                                    .foregroundStyle(mine ? Color.iris : .ink)
                                    .background(mine ? Color.selected : .soft, in: Capsule())
                                    .disabled(archived)
                            }
                        }
                    }.scrollIndicators(.hidden)
                }
            }
        }
        .padding(.horizontal).padding(.vertical, 10)
        .contentShape(Rectangle())
        .contextMenu { actions }
    }

    @ViewBuilder private var actions: some View {
        if thread == nil, !archived {
            Button("Reply in thread", systemImage: "bubble.left.and.bubble.right") { action(.thread) }
        }
        if !archived {
            Menu("React", systemImage: "face.smiling") {
                ForEach(["👍", "❤️", "🎉", "😂", "👀", "🙏"], id: \.self) { symbol in
                    Button(symbol) { action(.react(symbol)) }
                }
            }
        }
        Button(space.saved.contains(message.id) ? "Remove from saved" : "Save", systemImage: "bookmark") { action(.save) }
        if !archived {
            Button(message.pinned == true ? "Unpin" : "Pin", systemImage: "pin") { action(.pin) }
        }
    }
}
