import AppKit

/// INFO: `page` is the PageWindow. Write every AppKit selector with `(_:)`: `NSText.copy` alone is NSObject's copy, which
/// crashes the app.
/// REASON: Copy, paste and the other shortcuts work in a web view only when the menu bar has these items.
func mainMenu(page: AnyObject) -> NSMenu {
  let pageItem = { (title: String, action: Selector, key: String) -> NSMenuItem in
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.target = page
    return item
  }
  let redo = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
  let menus: [(String, [NSMenuItem])] = [
    ("use-code-cli", [
      NSMenuItem(title: "About use-code-cli", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""), .separator(),
      NSMenuItem(title: "Hide", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"), .separator(),
      NSMenuItem(title: "Quit (Server Keeps Running)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"),
    ]),
    ("Edit", [
      NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"), redo, .separator(),
      NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"),
      NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"),
      NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"),
      NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"),
    ]),
    ("View", [
      pageItem("Reload", #selector(PageWindow.reload), "r"), pageItem("Zoom In", #selector(PageWindow.zoomIn), "+"),
      pageItem("Zoom Out", #selector(PageWindow.zoomOut), "-"), pageItem("Actual Size", #selector(PageWindow.zoomReset), "0"),
    ]),
    ("Window", [
      NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"),
      NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"),
    ]),
  ]
  let bar = NSMenu()
  for (title, items) in menus {
    let menu = NSMenu(title: title)
    menu.items = items
    let parent = NSMenuItem()
    parent.submenu = menu
    bar.addItem(parent)
  }
  return bar
}
