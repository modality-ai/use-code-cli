import AppKit
import UserNotifications

/// INFO: One record of /my/api/push/inbox, which holds every notification that use-code-cli sends.
struct InboxItem: Decodable {
  var id: String
  var title: String
  var body: String?
  var url: String?
  var createdAt: Double
  var readAt: Double?
}

private struct InboxPage: Decodable {
  struct Contents: Decodable { var items: [InboxItem] }
  var data: Contents
}

/// INFO: The unread items that arrived after `last`, oldest first. An answer in another form gives none, so a server
/// of a version without the inbox causes no error.
func newItems(in answer: Data, after last: Double) -> [InboxItem] {
  guard let page = try? JSONDecoder().decode(InboxPage.self, from: answer) else { return [] }
  return page.data.items.filter { $0.createdAt > last && $0.readAt == nil }.sorted { $0.createdAt < $1.createdAt }
}

/// INFO: Shows use-code-cli notifications as Mac notifications while the app runs.
final class Notifier: NSObject, UNUserNotificationCenterDelegate, URLSessionTaskDelegate {
  private static let interval: TimeInterval = 10
  private static let offKey = "notificationsOff"
  private let server: Server
  private let openPage: (String) -> Void
  private lazy var connection = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)
  private var token: String?
  private var isAsking = false
  /// INFO: Only what arrives from now on is shown.
  private var last = Date().timeIntervalSince1970 * 1000
  /// INFO: The server to ask; nil while none runs.
  var address: URL?

  init(server: Server, openPage: @escaping (String) -> Void) {
    self.server = server
    self.openPage = openPage
    super.init()
    UNUserNotificationCenter.current().delegate = self
    Timer.scheduledTimer(withTimeInterval: Self.interval, repeats: true) { [weak self] _ in self?.check() }
  }

  var isOn: Bool { !UserDefaults.standard.bool(forKey: Self.offKey) }

  /// INFO: Calls `done` with what macOS allows: "allowed", "denied" or "not-asked". It does not ask the user.
  func permission(then done: @escaping (String) -> Void) {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      let permission: String
      switch settings.authorizationStatus {
      case .notDetermined: permission = "not-asked"
      case .denied: permission = "denied"
      default: permission = "allowed"
      }
      DispatchQueue.main.async { done(permission) }
    }
  }

  /// INFO: Turning them on lets macOS ask for permission. macOS asks only once, so after a refusal System Settings opens.
  func turn(on: Bool, then done: @escaping () -> Void) {
    UserDefaults.standard.set(!on, forKey: Self.offKey)
    guard on else { return done() }
    last = Date().timeIntervalSince1970 * 1000
    permission { [self] before in
      guard before == "denied" else { return allow { _ in done() } }
      let id = Bundle.main.bundleIdentifier ?? ""
      if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)") { NSWorkspace.shared.open(url) }
      done()
    }
  }

  private func check() {
    // REASON: The session goes only to this Mac.
    guard isOn, !isAsking, let address, isLoopback(address) else { return }
    isAsking = true
    guard let token else {
      return server.session { [self] in
        token = $0
        isAsking = false
      }
    }
    var request = URLRequest(url: address.appendingPathComponent("my/api/push/inbox"))
    request.httpShouldHandleCookies = false
    request.setValue("session=\(token)", forHTTPHeaderField: "Cookie")
    connection.dataTask(with: request) { [self] data, response, _ in
      isAsking = false
      let code = (response as? HTTPURLResponse)?.statusCode
      // INFO: The session ended; the next check gets a new one.
      if code == 401 { self.token = nil }
      guard code == 200, let data else { return }
      show(newItems(in: data, after: last))
    }.resume()
  }

  private func show(_ items: [InboxItem]) {
    guard let newest = items.last else { return }
    last = newest.createdAt
    // INFO: The first notification is the moment when macOS asks for permission.
    allow { isAllowed in
      guard isAllowed else { return }
      for item in items {
        let content = UNMutableNotificationContent()
        content.title = item.title
        content.body = item.body ?? ""
        content.sound = .default
        content.userInfo = ["url": item.url ?? "/my/notifications"]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: item.id, content: content, trigger: nil))
      }
    }
  }

  private func allow(then done: @escaping (Bool) -> Void) {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { isAllowed, _ in
      DispatchQueue.main.async { done(isAllowed) }
    }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    completionHandler([.banner, .list, .sound])
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
    let page = response.notification.request.content.userInfo["url"] as? String
    DispatchQueue.main.async { [self] in
      if let page { openPage(page) }
      completionHandler()
    }
  }

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    answer(challenge, for: address, completionHandler)
  }

  /// REASON: A redirect would carry the session to another address.
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
