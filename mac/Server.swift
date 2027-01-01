import Foundation

/// INFO: What `use-code-cli __app` prints (src/runner/app-command.ts). All decisions about the server are made there.
struct ServerState: Decodable {
  var state: String
  var url: String?
  var owned: Bool?
  var log: String?
  var logPath: String?
  var port: Int?
  var freePort: Int?
  var message: String?
  var startAtLogin: Bool?
  /// INFO: A tunnel runs, with or without the server.
  var tunnel: Bool?
  /// INFO: The server runs but does not find claude.
  var agentMissing: Bool?
  /// INFO: The agentBin setting, when the user has one.
  var agentBin: String?
  /// INFO: The plan for the command line tool: create, replace, installed or blocked, and the target of an old link.
  var kind: String?
  var current: String?

  static func failure(_ message: String) -> ServerState { ServerState(state: "error", message: message) }

  /// INFO: What the app shows after a status check.
  /// REASON: After "port in use" nothing is registered, so a check says "stopped". The port stays the thing to solve.
  func replaced(by new: ServerState) -> ServerState {
    guard state == "port-in-use", new.state == "stopped" else { return new }
    var kept = self
    kept.startAtLogin = new.startAtLogin
    kept.tunnel = new.tunnel
    return kept
  }
}

/// INFO: Runs the use-code-cli executable inside the app. Commands run one at a time, off the main thread.
final class Server {
  private let program = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/use-code-cli")
  private let appId = Bundle.main.bundleIdentifier ?? "dev.use-code-cli.app"
  private let queue = DispatchQueue(label: "use-code-cli.commands")

  func run(_ arguments: [String], then done: @escaping (ServerState) -> Void) {
    queue.async {
      let output = self.output(of: ["__app", self.appId] + arguments)
      let state = output.flatMap { try? JSONDecoder().decode(ServerState.self, from: $0) }
        ?? .failure("use-code-cli gave no answer. The app may be damaged. Download it again.")
      DispatchQueue.main.async { done(state) }
    }
  }

  /// INFO: A session token for the window. It only passes through this pipe and is never logged.
  func session(then done: @escaping (String?) -> Void) {
    queue.async {
      let token = self.output(of: ["__app-session"]).flatMap { String(data: $0, encoding: .utf8) }
      DispatchQueue.main.async { done(token?.isEmpty == false ? token : nil) }
    }
  }

  private func output(of arguments: [String]) -> Data? {
    let process = Process()
    let pipe = Pipe()
    process.executableURL = program
    process.arguments = arguments
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return data
  }
}
