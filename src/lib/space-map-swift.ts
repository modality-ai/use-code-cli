/**
 * The ONLY use of private SkyLight symbols in the window capture: which Spaces
 * (ManagedSpaceIDs) a window is on. com.apple.spaces' "Space Properties"
 * window lists are stale (a window on Space 2 was missing there), and no public
 * API answers this. If macOS renames or removes these symbols, this is the one
 * place to fix: the helper then reports `mappingError` instead of guessing.
 *
 * Swift source, compiled together with SEE_WINDOWS_MAIN_SWIFT
 * (lib/desktop-windows.ts) into the see-windows helper.
 */
export const SPACE_MAP_SWIFT = `import Foundation

/// Which Spaces a window is on, via SkyLight (private, read-only).
struct SpaceMap {
  private typealias MainConnection = @convention(c) () -> Int32
  private typealias SpacesForWindows = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
  private let connection: Int32
  private let copySpaces: SpacesForWindows?
  /// Why the mapping is unavailable, in plain English; nil when it works.
  let error: String?

  init() {
    guard let lib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW) else {
      connection = 0; copySpaces = nil; error = "SkyLight could not be loaded on this macOS"; return
    }
    guard let main = dlsym(lib, "SLSMainConnectionID"), let copy = dlsym(lib, "SLSCopySpacesForWindows") else {
      connection = 0; copySpaces = nil; error = "SLSCopySpacesForWindows is not available on this macOS"; return
    }
    connection = unsafeBitCast(main, to: MainConnection.self)()
    copySpaces = unsafeBitCast(copy, to: SpacesForWindows.self)
    error = nil
  }

  /// The window's ManagedSpaceIDs (7 = all Space kinds), or nil when the mapping is unavailable.
  func spaces(forWindow id: Int) -> [Int]? {
    guard let copySpaces else { return nil }
    return copySpaces(connection, 7, [id] as CFArray)?.takeRetainedValue() as? [Int] ?? []
  }
}
`;
