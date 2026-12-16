import XCTest
@testable import Omnichat

/// How the huddle screen lays out people and videos, and which videos it shows.
final class VideoTests: XCTestCase {
    private let me = "b7f03b66-0981-4611-a959-0fb30d81d62d"
    private let ann = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private let bob = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private let cy = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private let dee = "0b6c3f55-2f0c-4b37-9b7f-3c8f5e8d2a11"
    private let eve = "5d2b0c7e-8f41-4d0a-a6c2-9b1e7f3d4c25"
    private let fay = "a3c1f9d2-6b7e-4f0a-9c3d-2e1b5a7f8c90"

    private func camera(_ id: String) -> VideoFeed { VideoFeed(id: "cam-\(id)", participant: id, source: .camera, local: id == me) }
    private func screen(_ id: String) -> VideoFeed { VideoFeed(id: "screen-\(id)", participant: id, source: .screen) }

    private func grid(_ participants: [String], _ feeds: [VideoFeed] = [], wide: Bool = false)
        -> (tiles: [VideoTile], columns: Int, rows: Int, scrolls: Bool)? {
        guard case let .grid(tiles, columns, rows, scrolls) = VideoStage(me: me, participants: participants, feeds: feeds, wide: wide)
        else { return nil }
        return (tiles, columns, rows, scrolls)
    }

    func testTheCameraStateIsOffAndLiveOnlyInTheForeground() {
        var state = CameraState()
        XCTAssertFalse(state.on)
        XCTAssertEqual(state.facing, .front)
        state.on = true
        XCTAssertTrue(state.live)
        state.background = true
        XCTAssertFalse(state.live, "No camera in the background")
        XCTAssertTrue(state.on, "It comes back")
    }

    func testAGridShowsEveryoneWithTheirCameraOrInitials() throws {
        let alone = try XCTUnwrap(grid([me]))
        XCTAssertEqual(alone.tiles, [VideoTile(participant: me)])
        XCTAssertEqual(alone.columns, 1)
        // Others first, this phone last; without a camera a tile shows initials.
        let pair = try XCTUnwrap(grid([me, ann], [camera(ann)]))
        XCTAssertEqual(pair.tiles, [VideoTile(participant: ann, feed: camera(ann)), VideoTile(participant: me)])
        XCTAssertEqual(pair.columns, 1)
        XCTAssertEqual(pair.rows, 2)
        XCTAssertFalse(pair.scrolls)
        // With this phone's camera on, its tile is the self-view.
        let selfView = try XCTUnwrap(grid([me, ann], [camera(me)]))
        XCTAssertEqual(selfView.tiles.last?.feed?.local, true)
        let four = try XCTUnwrap(grid([me, ann, bob, cy]))
        XCTAssertEqual(four.columns, 2)
        XCTAssertEqual(four.rows, 2)
        let six = try XCTUnwrap(grid([me, ann, bob, cy, dee, eve]))
        XCTAssertEqual(six.rows, 3)
        XCTAssertFalse(six.scrolls)
        // Beyond three rows the grid scrolls, and tiles out of view pause.
        let seven = try XCTUnwrap(grid([me, ann, bob, cy, dee, eve, fay]))
        XCTAssertEqual(seven.rows, 4)
        XCTAssertTrue(seven.scrolls)
        // A wide screen uses more columns and two rows.
        XCTAssertEqual(try XCTUnwrap(grid([me, ann], wide: true)).columns, 2)
        let wide = try XCTUnwrap(grid([me, ann, bob, cy, dee], wide: true))
        XCTAssertEqual(wide.columns, 3)
        XCTAssertFalse(wide.scrolls)
        XCTAssertTrue(try XCTUnwrap(grid([me, ann, bob, cy, dee, eve, fay], wide: true)).scrolls)
        // Someone whose video arrived before the participant list is still shown.
        XCTAssertEqual(try XCTUnwrap(grid([me], [camera(ann)])).tiles.map(\.participant), [ann, me])
    }

    func testASharedScreenTakesTheFocusWithEveryoneInTheStrip() throws {
        guard case let .focus(focus, strip) = VideoStage(me: me, participants: [me, ann, bob], feeds: [camera(ann), screen(bob)])
        else { return XCTFail("Focus") }
        XCTAssertEqual(focus, VideoTile(participant: bob, feed: screen(bob)))
        XCTAssertTrue(focus.screen)
        XCTAssertEqual(strip, [VideoTile(participant: ann, feed: camera(ann)), VideoTile(participant: bob), VideoTile(participant: me)])
        // The newest screen is in focus; the other screen joins the strip.
        guard case let .focus(newest, rest) = VideoStage(me: me, participants: [me, ann, bob], feeds: [screen(ann), screen(bob)])
        else { return XCTFail("Focus") }
        XCTAssertEqual(newest.participant, bob)
        XCTAssertEqual(rest.map(\.id), ["person:\(ann)", "person:\(bob)", "person:\(me)", "screen:screen-\(ann)"])
        XCTAssertNotEqual(VideoTile(participant: bob).id, VideoTile(participant: bob, feed: screen(bob)).id)
        XCTAssertEqual(VideoTile(participant: ann).id, VideoTile(participant: ann, feed: camera(ann)).id)
    }

    func testFeedsKeepTheOrderTheyAppeared() {
        let first = VideoFeed.ordered(previous: [], current: [camera(ann), camera(me)])
        XCTAssertEqual(first.map(\.id), ["cam-\(ann)", "cam-\(me)"])
        // A new video comes last; ones that stopped showing drop out.
        let second = VideoFeed.ordered(previous: first, current: [screen(bob), camera(ann)])
        XCTAssertEqual(second.map(\.id), ["cam-\(ann)", "screen-\(bob)"])
        // Twice the same track, or an identity that isn't a user, shows nothing more.
        XCTAssertEqual(VideoFeed.ordered(previous: [], current: [camera(ann), camera(ann)]).count, 1)
        XCTAssertTrue(VideoFeed.ordered(previous: [], current: [VideoFeed(id: "x", participant: "agent-1", source: .camera)]).isEmpty)
    }

    func testReceivesAllSoundAndTheVideoOfCamerasAndScreens() {
        XCTAssertTrue(LiveKitMedia.receives(.audio, .microphone))
        XCTAssertTrue(LiveKitMedia.receives(.audio, .screenShareAudio))
        XCTAssertTrue(LiveKitMedia.receives(.video, .camera))
        XCTAssertTrue(LiveKitMedia.receives(.video, .screenShareVideo))
        XCTAssertFalse(LiveKitMedia.receives(.video, .unknown))
    }
}
