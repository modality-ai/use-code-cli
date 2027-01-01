import AppKit
import WebKit

/// INFO: The one app window: the server's pages, or a short text while there is no server to show.
final class PageWindow: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
  let window: NSWindow
  private let web: WKWebView
  private let message = NSTextField(wrappingLabelWithString: "")
  private let log = NSTextView()
  private let logArea = NSScrollView()
  private let buttonRow = NSStackView()
  private let panel = NSStackView()
  private var server: URL?
  private var actions: [() -> Void] = []
  /// INFO: Gets a new session when the server shows its login page.
  var onSignedOut: (() -> Void)?
  /// INFO: The Notifications page asks for "status", "on" or "off" (src/web/my/notifications/mac-app.ts).
  var onNotificationRequest: ((String, @escaping ([String: Any]) -> Void) -> Void)?
  private var lastSignIn = Date.distantPast
  /// INFO: The path of a notification that was clicked while no page was open; it opens with the next page.
  private var pendingPage: String?

  override init() {
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    let configuration = WKWebViewConfiguration()
    configuration.preferences.isElementFullscreenEnabled = true
    web = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    window.title = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "use-code-cli"
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 380, height: 480)
    window.center()
    window.setFrameAutosaveName("main")
    web.navigationDelegate = self
    web.uiDelegate = self
    web.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "notifications")
    web.allowsBackForwardNavigationGestures = true
    message.alignment = .center
    message.isSelectable = true
    message.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    log.isEditable = false
    log.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
    log.textContainerInset = NSSize(width: 6, height: 6)
    log.autoresizingMask = [.width]
    logArea.documentView = log
    logArea.hasVerticalScroller = true
    logArea.borderType = .lineBorder
    buttonRow.spacing = 12
    panel.orientation = .vertical
    panel.spacing = 16
    panel.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
    for view in [message, logArea, buttonRow] { panel.addArrangedSubview(view) }
    let content = NSView()
    for view in [web, panel] as [NSView] {
      view.translatesAutoresizingMaskIntoConstraints = false
      content.addSubview(view)
    }
    // INFO: The texts follow the window up to 640 points, and the log gives way when the window is low.
    let fill = panel.widthAnchor.constraint(equalTo: content.widthAnchor)
    let logHeight = logArea.heightAnchor.constraint(equalToConstant: 220)
    // REASON: A stronger rule would change the size of the window to fit the text.
    for constraint in [fill, logHeight] { constraint.priority = .init(NSLayoutConstraint.Priority.dragThatCannotResizeWindow.rawValue - 1) }
    NSLayoutConstraint.activate([
      web.topAnchor.constraint(equalTo: content.topAnchor), web.bottomAnchor.constraint(equalTo: content.bottomAnchor),
      web.leadingAnchor.constraint(equalTo: content.leadingAnchor), web.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      panel.centerXAnchor.constraint(equalTo: content.centerXAnchor), panel.centerYAnchor.constraint(equalTo: content.centerYAnchor),
      panel.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor), panel.heightAnchor.constraint(lessThanOrEqualTo: content.heightAnchor),
      fill, panel.widthAnchor.constraint(lessThanOrEqualToConstant: 640),
      message.widthAnchor.constraint(equalTo: panel.widthAnchor, constant: -48),
      logArea.widthAnchor.constraint(equalTo: panel.widthAnchor, constant: -48), logHeight, logArea.heightAnchor.constraint(greaterThanOrEqualToConstant: 80),
    ])
    window.contentView = content
    show(text: "Starting the server…")
  }

  var isShowingPage: Bool { !web.isHidden }

  func bringToFront() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  /// INFO: Shows a text in place of the page, with a log below it and a button per action.
  func show(text: String, log details: String? = nil, buttons: [(title: String, action: () -> Void)] = []) {
    message.stringValue = text
    log.string = details ?? ""
    logArea.isHidden = details == nil
    actions = buttons.map(\.action)
    buttonRow.setViews(buttons.enumerated().map { index, entry in
      let button = NSButton(title: entry.title, target: self, action: #selector(pressButton))
      button.tag = index
      if index == 0 { button.keyEquivalent = "\r" }
      return button
    }, in: .center)
    // INFO: The last lines of a log say what went wrong.
    log.scrollToEndOfDocument(nil)
    web.isHidden = true
    panel.isHidden = false
  }

  /// INFO: Opens the sessions page, or keeps the current page when it already comes from this server.
  func open(_ url: URL, token: String?) {
    let isSameServer = server == url && isShowingPage && web.url.map { isSameSite($0, as: url) } == true
    server = url
    signIn(at: url, token: token) { [self] in
      panel.isHidden = true
      web.isHidden = false
      if !isSameServer { web.load(URLRequest(url: url.appendingPathComponent("my/sessions"))) }
      if let path = pendingPage {
        pendingPage = nil
        openPage(path)
      }
    }
  }

  /// INFO: Opens a page of the server by its path, as a clicked notification does.
  func openPage(_ path: String) {
    bringToFront()
    guard isShowingPage, let server else {
      pendingPage = path
      return
    }
    guard let url = URL(string: path, relativeTo: server)?.absoluteURL else { return }
    switch linkTarget(for: url, server: server) {
    case .app: web.load(URLRequest(url: url))
    case .browser: NSWorkspace.shared.open(url)
    case .blocked: break
    }
  }

  /// REASON: Only a loopback address gets the cookie, so no other computer can receive the session. It has no expiry
  /// date, because WebKit writes cookies with one to disk.
  private func signIn(at url: URL, token: String?, then done: @escaping () -> Void) {
    guard let token, isLoopback(url), let host = url.host,
      let cookie = HTTPCookie(properties: [
        .name: "session", .value: token, .domain: host, .path: "/",
        .sameSitePolicy: HTTPCookieStringPolicy.sameSiteLax, HTTPCookiePropertyKey("HttpOnly"): "TRUE",
      ])
    else { return done() }
    lastSignIn = Date()
    web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie, completionHandler: done)
  }

  func renewSession(token: String?) {
    guard let server else { return }
    signIn(at: server, token: token) { [self] in web.load(URLRequest(url: server.appendingPathComponent("my/sessions"))) }
  }

  @objc func reload() { web.reload() }
  @objc func zoomIn() { web.pageZoom = min(web.pageZoom + 0.1, 3) }
  @objc func zoomOut() { web.pageZoom = max(web.pageZoom - 0.1, 0.5) }
  @objc func zoomReset() { web.pageZoom = 1 }
  @objc private func pressButton(_ button: NSButton) { actions[button.tag]() }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
    // REASON: A frame can show another site, which must not change the app's settings.
    guard message.frameInfo.isMainFrame, let server, let url = message.frameInfo.request.url, isSameSite(url, as: server),
      let action = message.body as? String, let onNotificationRequest
    else { return replyHandler(nil, "not allowed") }
    onNotificationRequest(action) { replyHandler($0, nil) }
  }

  // MARK: Links

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    // INFO: A frame inside a page may show another site; only the page itself decides where the window goes.
    if let frame = action.targetFrame, !frame.isMainFrame { return decisionHandler(.allow) }
    switch linkTarget(for: url, server: server) {
    case .app:
      decisionHandler(.allow)
    case .browser:
      NSWorkspace.shared.open(url)
      decisionHandler(.cancel)
    case .blocked:
      decisionHandler(.cancel)
    }
  }

  /// INFO: Called for links that ask for a new tab or window. The app has one window.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    guard let url = action.request.url else { return nil }
    switch linkTarget(for: url, server: server) {
    case .app: webView.load(action.request)
    case .browser: NSWorkspace.shared.open(url)
    case .blocked: break
    }
    return nil
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    // REASON: The session lasts 7 days and this window can stay open longer. The wait stops a loop when the server
    // does not accept the new session.
    guard let path = webView.url?.path, ["/login", "/passkey"].contains(path), Date().timeIntervalSince(lastSignIn) > 30 else { return }
    onSignedOut?()
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let code = (error as NSError).code
    // INFO: A link that went to the browser also ends here, as a cancelled load (102, or -999).
    guard code != 102, code != NSURLErrorCancelled else { return }
    show(text: "The page did not load: \(error.localizedDescription)", buttons: [("Try Again", { [self] in
      panel.isHidden = true
      web.isHidden = false
      if let server { web.load(URLRequest(url: server.appendingPathComponent("my/sessions"))) }
    })])
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    answer(challenge, for: server, completionHandler)
  }

  // MARK: Dialogs
  // REASON: WKWebView shows none of these by itself.

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage text: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let alert = NSAlert()
    alert.messageText = text
    alert.beginSheetModal(for: window) { _ in completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage text: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = text
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
  }
}
