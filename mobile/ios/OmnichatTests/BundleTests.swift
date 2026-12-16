import Darwin
import MachO
import XCTest

/// TestFlight 1.1 (4) quit at launch on iPhone with "Library not loaded:
/// @rpath/LiveKitWebRTC.framework/LiveKitWebRTC": the executable had no @executable_path/Frameworks
/// runpath. Xcode runs and `xcodebuild test` put the build folder on DYLD_FRAMEWORK_PATH, so the app
/// still launched there and a runtime check passes regardless. This checks what dyld does on a phone:
/// every @rpath dependency of the app's own images resolves, through their runpaths, inside the app.
final class BundleTests: XCTestCase {
    func testEveryRpathDependencyResolvesInsideTheApp() throws {
        let app = try XCTUnwrap(realPath(Bundle.main.bundlePath))
        let executable = try XCTUnwrap(Bundle.main.executablePath.flatMap(realPath))
        // The executable, and Omnichat.debug.dylib in Debug builds that have one. Embedded frameworks and
        // the injected test bundle (PlugIns/) carry their own runpaths.
        var images: [(path: String, commands: LoadCommands)] = []
        for index in 0..<_dyld_image_count() {
            guard let name = _dyld_get_image_name(index), let header = _dyld_get_image_header(index),
                  let path = realPath(String(cString: name)), path.hasPrefix(app + "/"),
                  !path.hasPrefix(app + "/Frameworks/"), !path.hasPrefix(app + "/PlugIns/") else { continue }
            XCTAssertEqual(header.pointee.magic, 0xFEED_FACF, "\(path) isn't a 64-bit Mach-O image")
            images.append((path, LoadCommands(header)))
        }
        let main = try XCTUnwrap(images.first { $0.path == executable }, "The executable isn't a loaded image")
        var checked: [String] = []
        for image in images {
            // dyld searches the image's own runpaths, then those of the executable that loaded it.
            let rpaths = image.commands.rpaths.map { ($0, image.path) }
                + (image.path == main.path ? [] : main.commands.rpaths.map { ($0, main.path) })
            for dependency in image.commands.dependencies where dependency.hasPrefix("@rpath/") {
                checked.append(dependency)
                let resolved = rpaths.lazy.compactMap { rpath, loader in
                    realPath(expand(rpath, loader: loader, executable: executable) + dependency.dropFirst("@rpath".count))
                }.first
                let name = image.path.dropFirst(app.count + 1)
                XCTAssertNotNil(resolved, "\(dependency), loaded by \(name), isn't found through runpaths \(rpaths.map(\.0))")
                if let resolved {
                    XCTAssertTrue(resolved.hasPrefix(app + "/"), "\(dependency), loaded by \(name), resolves outside the app")
                }
            }
        }
        XCTAssertTrue(checked.contains { $0.hasPrefix("@rpath/LiveKitWebRTC.framework/") },
                      "LiveKitWebRTC should be among the checked dependencies: \(checked)")
    }
}

private func realPath(_ path: String) -> String? {
    guard let resolved = realpath(path, nil) else { return nil }
    defer { free(resolved) }
    return String(cString: resolved)
}

/// The prefixes dyld substitutes in a runpath.
private func expand(_ rpath: String, loader: String, executable: String) -> String {
    for (token, file) in [("@executable_path", executable), ("@loader_path", loader)] where rpath.hasPrefix(token) {
        return (file as NSString).deletingLastPathComponent + rpath.dropFirst(token.count)
    }
    return rpath
}

/// LC_RPATH, and the dylib loads that must succeed (LC_LOAD_DYLIB, LC_LOAD_UPWARD_DYLIB, LC_REEXPORT_DYLIB).
private struct LoadCommands {
    var rpaths: [String] = []
    var dependencies: [String] = []

    init(_ header: UnsafePointer<mach_header>) {
        var command = UnsafeRawPointer(header) + MemoryLayout<mach_header_64>.size
        for _ in 0..<header.pointee.ncmds {
            let load = command.load(as: load_command.self)
            let at = command
            func string(_ offset: UInt32) -> String { String(cString: (at + Int(offset)).assumingMemoryBound(to: CChar.self)) }
            switch load.cmd {
            case 0x8000_001C: rpaths.append(string(command.load(as: rpath_command.self).path.offset))
            case 0xC, 0x8000_0023, 0x8000_001F: dependencies.append(string(command.load(as: dylib_command.self).dylib.name.offset))
            default: break
            }
            command += Int(load.cmdsize)
        }
    }
}
