import AppKit

/// INFO: What to say about the folder that the app was opened from.
enum MoveAdvice: Equatable {
  case stay
  case offer(URL)
}

/// INFO: `isWritable` tells whether this user can add an app to a folder. The first such folder is offered.
func moveAdvice(app: URL, folders: [URL], isWritable: (URL) -> Bool) -> MoveAdvice {
  let parent = app.resolvingSymlinksInPath().deletingLastPathComponent().path + "/"
  // INFO: A folder inside Applications is also fine.
  if folders.contains(where: { parent.hasPrefix($0.resolvingSymlinksInPath().path + "/") }) { return .stay }
  guard let folder = folders.first(where: isWritable) else { return .stay }
  return .offer(folder.appendingPathComponent(app.lastPathComponent))
}

/// REASON: System Settings lists an app for screenshots only when it is in an Applications folder, and the link of the
/// command line tool breaks when the app moves later.
enum MoveApp {
  private static let files = FileManager.default

  /// INFO: Offers to move the app. `stay` is called when this copy should go on.
  static func offer(then stay: @escaping () -> Void) {
    let app = Bundle.main.bundleURL
    let folders = [URL(fileURLWithPath: "/Applications"), files.homeDirectoryForCurrentUser.appendingPathComponent("Applications")]
    guard case .offer(let target) = moveAdvice(app: app, folders: folders, isWritable: { files.isWritableFile(atPath: $0.path) }) else { return stay() }
    let place = target.deletingLastPathComponent().path
    let alert = NSAlert()
    alert.messageText = "Move this app to the Applications folder?"
    alert.informativeText = "The app is open from \(app.deletingLastPathComponent().path). Screenshots and the command line tool need it in \(place)."

    let other = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
      .first { $0.bundleURL?.resolvingSymlinksInPath() == target.resolvingSymlinksInPath() }
    if let other {
      alert.messageText = "This app is already open from the Applications folder."
      alert.informativeText = "To replace it with the copy that you just opened, quit it first and open this copy again."
      alert.addButton(withTitle: "Show the Open App")
      alert.addButton(withTitle: "Use This Copy Anyway")
      guard alert.runModal() == .alertFirstButtonReturn else { return stay() }
      other.activate()
      return NSApp.terminate(nil)
    }
    if files.fileExists(atPath: target.path) {
      alert.messageText = "Replace the app in the Applications folder?"
      alert.informativeText = "\(place) already has version \(version(of: target)), from \(date(of: target)). This copy is version \(version(of: app)), from \(date(of: app)). The one in Applications goes to the Trash."
      alert.addButton(withTitle: "Replace")
    } else {
      alert.addButton(withTitle: "Move to Applications")
    }
    alert.addButton(withTitle: "Not Now")
    guard alert.runModal() == .alertFirstButtonReturn else { return stay() }
    do {
      try move(app, to: target)
    } catch {
      let failure = NSAlert()
      failure.messageText = "The app was not moved."
      failure.informativeText = "\(error.localizedDescription)\n\nYou can drag it to \(place) in the Finder."
      failure.runModal()
      return stay()
    }
    let options = NSWorkspace.OpenConfiguration()
    options.createsNewApplicationInstance = true
    // REASON: The new copy must use the same home folder as this one.
    if let home = ProcessInfo.processInfo.environment["HOME"] { options.environment = ["HOME": home] }
    NSWorkspace.shared.openApplication(at: target, configuration: options) { _, error in
      DispatchQueue.main.async {
        if let error {
          let failure = NSAlert()
          failure.messageText = "The app was moved, but it did not open."
          failure.informativeText = "\(error.localizedDescription)\n\nOpen it from \(place) in the Finder."
          failure.runModal()
        }
        NSApp.terminate(nil)
      }
    }
  }

  /// REASON: The copy is complete before an app that is already there goes away, so a full disk loses nothing.
  static func move(_ app: URL, to target: URL) throws {
    let fresh = target.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).app")
    do {
      try files.copyItem(at: app, to: fresh)
      if files.fileExists(atPath: target.path) { try files.trashItem(at: target, resultingItemURL: nil) }
      try files.moveItem(at: fresh, to: target)
    } catch {
      try? files.removeItem(at: fresh)
      throw error
    }
    // INFO: A disk image or a folder without write access keeps its copy.
    try? files.trashItem(at: app, resultingItemURL: nil)
  }

  private static func version(of app: URL) -> String {
    Bundle(url: app)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
  }

  private static func date(of app: URL) -> String {
    let info = app.appendingPathComponent("Contents/Info.plist").path
    guard let date = (try? files.attributesOfItem(atPath: info))?[.modificationDate] as? Date else { return "an unknown date" }
    return DateFormatter.localizedString(from: date, dateStyle: .medium, timeStyle: .short)
  }
}
