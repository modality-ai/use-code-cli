import AppKit

private let statusInterval: TimeInterval = 30
private let askedForScreenKey = "askedForScreenRecording"

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private let server = Server()
  private lazy var page = PageWindow()
  private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
  private let statusLine = NSMenuItem(title: "Server: starting…", action: nil, keyEquivalent: "")
  private lazy var loginItem = item("Start at Login", #selector(toggleLogin))
  private lazy var serverItem = item("Stop Server", #selector(toggleServer))
  private lazy var tunnelItem = item("Stop Tunnel…", #selector(stopTunnel))
  private lazy var screenItem = item("Allow Screenshots (Screen Recording)…", #selector(requestScreenRecording))
  private lazy var notifyItem = item("Show Notifications on This Mac", #selector(toggleNotifications))
  private lazy var notifier = Notifier(server: server) { [unowned self] in page.openPage($0) }
  private var state = ServerState(state: "starting")
  private var skipsSetup = false
  private var isBusy = false

  private func item(_ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.target = self
    return item
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.mainMenu = mainMenu(page: page)
    let image = NSImage(named: "MenuBar")
    image?.isTemplate = true
    image?.accessibilityDescription = "use-code-cli"
    statusItem.button?.image = image
    statusItem.menu = statusMenu()
    page.onSignedOut = { [self] in server.session { self.page.renewSession(token: $0) } }
    page.onNotificationRequest = { [self] action, reply in
      let answer = { [self] in notifier.permission { reply(["on": self.notifier.isOn, "permission": $0]) } }
      switch action {
      case "on", "off": notifier.turn(on: action == "on", then: answer)
      default: answer()
      }
    }
    // REASON: macOS delivers the click that opened the app only to a handler that is set before this function returns.
    _ = notifier
    MoveApp.offer { [self] in begin() }
  }

  private func begin() {
    page.bringToFront()
    start()
    Timer.scheduledTimer(withTimeInterval: statusInterval, repeats: true) { [weak self] _ in self?.refresh() }
  }

  /// INFO: Closing the window or quitting leaves the server running; macOS owns it.
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    openWindow()
    return false
  }

  // MARK: Server

  private func start(port: Int? = nil) {
    guard !isBusy else { return }
    isBusy = true
    page.show(text: "Starting the server…")
    server.run(["start"] + (port.map { [String($0)] } ?? [])) { [self] in
      isBusy = false
      apply($0)
      showState()
    }
  }

  private func refresh() {
    guard !isBusy else { return }
    server.run(["status"]) { [self] in
      guard !isBusy else { return }
      let before = state
      apply(state.replaced(by: $0))
      // INFO: A page that is open stays; only a server at another address needs a new one.
      // REASON: The setup screen stays as it is until something changes, because a person may be reading it.
      let isWaitingForSetup = before.state == "running" && before.agentMissing == true && state.agentMissing == true
      if state.state == "running", state.url != before.url || (!page.isShowingPage && !isWaitingForSetup) { showState() }
      if state.state == "failing" { showState() }
    }
  }

  private func apply(_ new: ServerState) {
    state = new
    notifier.address = new.state == "running" ? new.url.flatMap(URL.init) : nil
    let isOwned = new.owned == true
    let port = new.url.flatMap(URL.init)?.port.map { " on port \($0)" } ?? ""
    switch new.state {
    case "running": statusLine.title = isOwned ? "Server: running\(port)" : "Server: running\(port), started outside the app"
    case "starting": statusLine.title = "Server: starting…"
    case "stopped": statusLine.title = "Server: stopped"
    case "port-in-use": statusLine.title = "Server: port \(new.port ?? 0) is in use"
    case "test-build": statusLine.title = "Server: not started (test build)"
    default: statusLine.title = "Server: not working"
    }
    let isRunning = new.state == "running"
    loginItem.isEnabled = isOwned || new.startAtLogin == true
    loginItem.state = new.startAtLogin == true ? .on : .off
    serverItem.title = ["running", "starting", "failing"].contains(new.state) ? "Stop Server…" : "Start Server"
    // INFO: The app never stops a server that it did not start.
    serverItem.isEnabled = !isRunning || isOwned
    tunnelItem.isEnabled = new.tunnel == true
  }

  private func showState() {
    switch state.state {
    case "running" where state.agentMissing == true && !skipsSetup:
      showSetup()
    case "running":
      guard let url = state.url.flatMap(URL.init) else { return }
      server.session { [self] in page.open(url, token: $0) }
      askForScreenRecordingOnce()
    case "port-in-use":
      let port = state.port ?? 0, free = state.freePort ?? 0
      page.show(text: "Another program is already using port \(port). use-code-cli can use port \(free) instead.",
                buttons: [("Use Port \(free)", { [self] in start(port: free) }), ("Try Port \(port) Again", { [self] in start() })])
    case "failing":
      page.show(text: "The server could not stay running. Try again, or send the details below to someone who can help.",
                log: "\(state.log ?? "")\n\nLog file: \(state.logPath ?? "")", buttons: [("Try Again", { [self] in start() })])
    case "stopped":
      page.show(text: "The server is stopped. Your sessions are not affected. Start the server to see them here.",
                buttons: [("Start Server", { [self] in start() })])
    case "starting":
      page.show(text: "Starting the server…")
    case "test-build":
      page.show(text: state.message ?? "")
    default:
      page.show(text: state.message ?? "Something went wrong.", buttons: [("Try Again", { [self] in start() })])
    }
  }

  // MARK: claude

  private func showSetup(problem: String? = nil) {
    let text = state.agentBin.map {
      "Your settings use \"\($0)\" to start Claude Code, but it was not found.\n\nMake it work again and choose Check Again, or choose the file named claude. Choosing a file replaces this setting."
    } ?? "use-code-cli needs Claude Code, but did not find it on this Mac.\n\nInstall Claude Code and choose Check Again. If it is already installed, choose its file, which is named claude."
    page.show(text: problem.map { "\($0)\n\n\(text)" } ?? text, buttons: [
      ("Check Again", { [self] in setUp(["check"], failure: "It was still not found.") }),
      ("Choose File…", { [self] in chooseAgent() }),
      ("Not Now", { [self] in
        skipsSetup = true
        showState()
      }),
    ])
  }

  private func chooseAgent() {
    let current = state.agentBin
    if let current {
      let alert = NSAlert()
      alert.messageText = "Replace \"\(current)\"?"
      alert.informativeText = "Your settings use \"\(current)\" to start Claude Code. The file that you choose next replaces it for all projects without their own setting."
      alert.addButton(withTitle: "Choose File…")
      alert.addButton(withTitle: "Cancel")
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    let panel = NSOpenPanel()
    panel.message = "Choose the file named claude."
    // REASON: claude is usually in ~/.local/bin, and the Finder hides such a folder.
    panel.showsHiddenFiles = true
    panel.beginSheetModal(for: page.window) { [self] in
      if $0 == .OK, let file = panel.url { setUp(["use", file.path] + (current.map { [$0] } ?? []), failure: "This file does not work as claude.") }
    }
  }

  private func setUp(_ arguments: [String], failure: String) {
    guard !isBusy else { return }
    isBusy = true
    page.show(text: "Checking…")
    server.run(["agent"] + arguments) { [self] in
      isBusy = false
      // INFO: The server still runs when a file was refused, so its state stays.
      if $0.state == "error" { return showSetup(problem: $0.message) }
      apply($0)
      if $0.agentMissing == true { showSetup(problem: failure) } else { showState() }
    }
  }

  // MARK: Screen Recording

  /// REASON: macOS lists an app under Screen & System Audio Recording only after the app itself asks. A capture by the
  /// background server does not add it. macOS shows its question once, and the user turns the switch on.
  private func askForScreenRecordingOnce() {
    guard !CGPreflightScreenCaptureAccess(), !UserDefaults.standard.bool(forKey: askedForScreenKey) else { return }
    UserDefaults.standard.set(true, forKey: askedForScreenKey)
    CGRequestScreenCaptureAccess()
  }

  @objc private func requestScreenRecording() {
    if !CGRequestScreenCaptureAccess(), let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
      NSWorkspace.shared.open(url)
    }
  }

  // MARK: Menu actions

  @objc private func openWindow() {
    page.bringToFront()
    if !page.isShowingPage, state.state != "stopped" { start() }
  }

  @objc private func toggleLogin() {
    server.run(["login", loginItem.state == .on ? "off" : "on"]) { [self] in
      // INFO: The server state is still right when the switch could not be changed.
      if $0.state == "error" { return tell($0.message, title: "Start at Login was not changed") }
      apply($0)
    }
  }

  @objc private func toggleServer() {
    guard ["running", "starting", "failing"].contains(state.state) else { return start() }
    guard !isBusy else { return }
    let alert = NSAlert()
    alert.messageText = "Stop the server?"
    let hasTunnel = state.tunnel == true
    alert.informativeText = "You can then no longer reach use-code-cli from your phone or a browser. Your sessions are not affected."
      + (hasTunnel ? "\n\nThe tunnel can stay open, so that its address works again after the next start. Until then, another program that uses the same port could be reached through it." : "")
    alert.addButton(withTitle: "Stop Server")
    if hasTunnel { alert.addButton(withTitle: "Stop Server and Tunnel") }
    alert.addButton(withTitle: "Cancel")
    NSApp.activate(ignoringOtherApps: true)
    let answer = alert.runModal()
    let stopsTunnel = hasTunnel && answer == .alertSecondButtonReturn
    guard answer == .alertFirstButtonReturn || stopsTunnel, !isBusy else { return }
    isBusy = true
    server.run(["stop"]) { [self] in
      isBusy = false
      apply($0)
      showState()
      if stopsTunnel { endTunnel() }
    }
  }

  @objc private func stopTunnel() {
    let alert = NSAlert()
    alert.messageText = "Stop the tunnel?"
    alert.informativeText = "Its public address then no longer works. To open a tunnel again, use the Tunnel page. A quick tunnel gets a new address. A named tunnel also opens again when the server restarts."
    alert.addButton(withTitle: "Stop Tunnel")
    alert.addButton(withTitle: "Cancel")
    NSApp.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn { endTunnel() }
  }

  private func endTunnel() {
    server.run(["tunnel", "stop"]) { [self] in
      // INFO: The server state is still right when the tunnel could not be stopped.
      if $0.state == "error" { return tell($0.message, title: "The tunnel was not stopped") }
      guard !isBusy else { return }
      apply($0)
    }
  }

  @objc private func toggleNotifications() { notifier.turn(on: !notifier.isOn) {} }

  /// INFO: The server part makes the plan and its text; this only asks.
  @objc private func installCommandLineTool() {
    server.run(["cli", "plan"]) { [self] plan in
      guard plan.kind == "create" || plan.kind == "replace" else { return tell(plan.message) }
      let alert = NSAlert()
      alert.messageText = "Install Command Line Tool"
      alert.informativeText = plan.message ?? ""
      alert.addButton(withTitle: plan.kind == "replace" ? "Replace" : "Install")
      alert.addButton(withTitle: "Cancel")
      NSApp.activate(ignoringOtherApps: true)
      guard alert.runModal() == .alertFirstButtonReturn else { return }
      server.run(["cli", "install"] + (plan.current.map { [$0] } ?? [])) { [self] in tell($0.message) }
    }
  }

  private func tell(_ text: String?, title: String = "Command Line Tool") {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text ?? "Something went wrong."
    NSApp.activate(ignoringOtherApps: true)
    alert.runModal()
  }

  func menuWillOpen(_ menu: NSMenu) {
    notifyItem.state = notifier.isOn ? .on : .off
    screenItem.isHidden = CGPreflightScreenCaptureAccess()
    refresh()
  }

  private func statusMenu() -> NSMenu {
    let menu = NSMenu()
    menu.autoenablesItems = false
    menu.delegate = self
    statusLine.isEnabled = false
    notifyItem.toolTip = "Works while this app is open. After you quit it, notifications still go to the phones and browsers that you turned them on for. A browser on this Mac with notifications turned on shows them a second time."
    menu.items = [
      item("Open", #selector(openWindow)), .separator(),
      statusLine, loginItem, serverItem, tunnelItem, .separator(),
      notifyItem, screenItem, item("Install Command Line Tool…", #selector(installCommandLineTool)), .separator(),
      NSMenuItem(title: "Quit (Server Keeps Running)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: ""),
    ]
    return menu
  }
}
