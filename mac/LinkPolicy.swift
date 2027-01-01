import Foundation

/// INFO: Decides where a link opens: the server's own pages in the app, every other site in the default browser.
enum LinkTarget: Equatable {
  case app
  case browser
  case blocked
}

private let loopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]

func isLoopback(_ url: URL) -> Bool {
  loopbackHosts.contains(url.host?.lowercased() ?? "")
}

func isSameSite(_ url: URL, as server: URL) -> Bool {
  url.scheme?.lowercased() == server.scheme?.lowercased() && url.host?.lowercased() == server.host?.lowercased() && url.port == server.port
}

func linkTarget(for url: URL, server: URL?) -> LinkTarget {
  switch url.scheme?.lowercased() {
  case "about", "blob", "data":
    return .app
  case "http", "https":
    // REASON: Another port on this Mac is another site. Cookies ignore the port, so opening it in the app would also
    // send it the app's session.
    guard let server else { return .browser }
    return isSameSite(url, as: server) ? .app : .browser
  case "mailto", "tel":
    return .browser
  default:
    // REASON: A page must not be able to start other programs through their own link types.
    return .blocked
  }
}

/// REASON: `start --https` uses a self-signed certificate. It is accepted only for the attached server on this Mac.
func answer(_ challenge: URLAuthenticationChallenge, for server: URL?, _ done: (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
  let space = challenge.protectionSpace
  guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust, let server,
    isLoopback(server), space.host == server.host, space.port == server.port
  else { return done(.performDefaultHandling, nil) }
  done(.useCredential, URLCredential(trust: trust))
}
