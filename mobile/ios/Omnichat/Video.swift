import AVFoundation
import Foundation

/// This phone's camera in a huddle. It is off when joining, also after answering a ring, and on only
/// once the person turns it on. iOS doesn't let apps use the camera in the background, so it pauses
/// there and comes back when the app is active again, if it was on.
struct CameraState: Equatable, Sendable {
    enum Facing: Sendable { case front, back }

    /// The person turned the camera on and hasn't turned it off.
    var on = false
    var facing = Facing.front
    /// The app is in the background.
    var background = false

    /// Whether the camera should be capturing now.
    var live: Bool { on && !background }
}

/// Camera access, which tests replace.
struct Camera: Sendable {
    /// Whether the device has a camera (the Simulator has none).
    var available: @MainActor @Sendable () -> Bool
    /// Whether it has a front and a back camera to switch between.
    var flips: @MainActor @Sendable () -> Bool
    /// Asks if iOS never asked (only in the foreground), then says whether the app may use the camera.
    var request: @MainActor @Sendable () async -> Bool

    static let system = Camera(
        available: { AVCaptureDevice.default(for: .video) != nil },
        flips: {
            let devices = AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInWideAngleCamera], mediaType: .video,
                                                           position: .unspecified).devices
            return devices.contains { $0.position == .front } && devices.contains { $0.position == .back }
        },
        request: {
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: true
            case .notDetermined: await AVCaptureDevice.requestAccess(for: .video)
            default: false
            }
        })
}

/// A video to show: someone's camera or a shared screen. `id` is unique to one LiveKit track.
struct VideoFeed: Hashable, Identifiable, Sendable {
    enum Source: Sendable { case camera, screen }

    let id: String
    /// The user ID of the person who shows it.
    let participant: String
    let source: Source
    /// This phone's camera.
    var local = false

    /// The feeds to show, in the order they appeared: those that still show keep their place and new
    /// ones come last, which puts a newly shared screen in focus.
    static func ordered(previous: [VideoFeed], current: [VideoFeed]) -> [VideoFeed] {
        var seen = Set<String>()
        let now = current.filter { UUID(uuidString: $0.participant) != nil && seen.insert($0.id).inserted }
        let kept = previous.filter(now.contains)
        return kept + now.filter { !kept.contains($0) }
    }
}

/// A tile on the huddle screen: someone's camera, or their initials while it is off, or a shared screen.
struct VideoTile: Hashable, Identifiable, Sendable {
    let participant: String
    var feed: VideoFeed?

    var screen: Bool { feed?.source == .screen }
    /// Stable while the tile shows the same person or screen.
    var id: String { screen ? "screen:\(feed?.id ?? "")" : "person:\(participant)" }
}

/// How the huddle screen shows a huddle: a tile for each person (others first, in the order they
/// joined, then this phone), with their camera or their initials; a shared screen takes the focus with
/// everyone in a strip, like the web client.
enum VideoStage: Equatable, Sendable {
    /// Everyone in a grid `columns` wide. Beyond the rows that fit it scrolls, and tiles out of view
    /// pause their video.
    case grid([VideoTile], columns: Int, rows: Int, scrolls: Bool)
    /// The newest shared screen in focus, everyone else in a strip under it.
    case focus(VideoTile, strip: [VideoTile])

    /// A portrait phone shows up to three rows of tiles, one column for two people. A wide screen shows
    /// two rows.
    static func columns(_ count: Int, wide: Bool) -> Int {
        if count <= 1 { return 1 }
        if wide { return count <= 4 ? 2 : 3 }
        return count <= 2 ? 1 : 2
    }

    init(me: String, participants: [String], feeds: [VideoFeed], wide: Bool = false) {
        var seen = Set<String>()
        let ids = (participants + feeds.map(\.participant)).filter { seen.insert($0).inserted }
        let people = ids.filter { $0 != me } + ids.filter { $0 == me }
        let tiles = people.map { id in
            VideoTile(participant: id, feed: feeds.first { $0.participant == id && $0.source == .camera })
        }
        let screens = feeds.filter { $0.source == .screen }
        if let focus = screens.last {
            self = .focus(VideoTile(participant: focus.participant, feed: focus),
                          strip: tiles + screens.dropLast().map { VideoTile(participant: $0.participant, feed: $0) })
            return
        }
        let columns = Self.columns(tiles.count, wide: wide)
        let rows = (tiles.count + columns - 1) / columns
        self = .grid(tiles, columns: columns, rows: rows, scrolls: rows > (wide ? 2 : 3))
    }
}
