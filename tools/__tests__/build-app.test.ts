import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SWIFTC_BIN } from "../../src/config/macos-bins";
import { ensureSwiftHelper, helperHash, type SwiftHelperDeps } from "../../src/lib/swift-helper";
import { infoPlist, signArgs } from "../build-app";

const dir = mkdtempSync(join(tmpdir(), "ucc-build-app-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("build:app", () => {
  it("signs with a rule that names the program, so a rebuild keeps its permissions", () => {
    expect(signArgs("/x", "dev.test")).toContain('-r=designated => identifier "dev.test"');
  });

  it("writes an Info.plist with the id, the build and escaped names", () => {
    const plist = infoPlist({ id: "dev.test", name: "A & B", version: "1.2.3", buildId: "abc" });
    for (const text of ["<string>dev.test</string>", "<string>A &amp; B</string>", "<string>abc</string>"]) expect(plist).toContain(text);
  });

  it("a built-in helper is used only when it comes from the same source", async () => {
    const spec = { name: "see-x", sources: { "main.swift": "print(1)" }, swiftcMissing: "missing", buildFailed: "failed" };
    const builtIn = join("/App/Helpers", `see-x-${helperHash(["print(1)"])}`);
    const deps = (files: string[]): SwiftHelperDeps => ({
      stateDir: () => "/state", bundledDir: () => "/App/Helpers", exists: (path) => files.includes(path),
      mkdir: () => {}, write: () => {}, rename: () => {}, run: async () => ({ exitCode: 1, stdout: "", stderr: "compiled" }),
    });
    expect(await ensureSwiftHelper(spec, deps([builtIn]))).toEqual({ ok: true, path: builtIn });
    expect(await ensureSwiftHelper(spec, deps(["/App/Helpers/see-x-old"]))).toEqual({ ok: false, error: "failed: compiled" });
  });

  // REASON: The rule is Swift code, so the test compiles it; without the Command Line Tools there is nothing to run.
  it.skipIf(process.platform !== "darwin" || !existsSync(SWIFTC_BIN))("links: own pages in the app, other sites in the browser, other schemes nowhere", async () => {
    const cases: [string, string][] = [
      ["http://127.0.0.1:3000/my/sessions", "app"],
      ["http://127.0.0.1:5173/", "browser"],
      ["http://localhost:3000/", "browser"],
      ["http://127.0.0.1:3000@evil.example/", "browser"],
      ["https://example.com/", "browser"],
      ["mailto:a@example.com", "browser"],
      ["file:///etc/hosts", "blocked"],
      ["x-other-app:go", "blocked"],
    ];
    const main = join(dir, "main.swift");
    writeFileSync(main, `import Foundation
let server = URL(string: "http://127.0.0.1:3000")!
for text in CommandLine.arguments.dropFirst() { print(linkTarget(for: URL(string: text)!, server: server)) }
`);
    const program = join(dir, "links");
    const compile = Bun.spawnSync([SWIFTC_BIN, "-swift-version", "5", "-o", program, main, join(import.meta.dir, "../../mac/LinkPolicy.swift")]);
    expect(compile.stderr.toString()).not.toContain("error:");
    const output = Bun.spawnSync([program, ...cases.map(([url]) => url)]).stdout.toString().trim().split("\n");
    expect(output).toEqual(cases.map(([, target]) => target));
  }, 60_000);

  it.skipIf(process.platform !== "darwin" || !existsSync(SWIFTC_BIN))("the shell's rules: a taken port, the folder of the app, new notifications", async () => {
    const folder = mkdtempSync(join(dir, "rules-"));
    const main = join(folder, "main.swift");
    writeFileSync(main, `import Foundation
let port = ServerState(state: "port-in-use", port: 3000, freePort: 3001)
for next in ["stopped", "running"] { print(port.replaced(by: ServerState(state: next)).state) }

let folders = ["/Applications", "/Users/a/Applications"].map { URL(fileURLWithPath: $0) }
for path in ["/Applications/x.app", "/Applications/Tools/x.app", "/Users/a/Applications/x.app", "/Applications2/x.app", "/Volumes/Image/x.app"] {
  switch moveAdvice(app: URL(fileURLWithPath: path), folders: folders, isWritable: { $0.path.hasPrefix("/Users") }) {
  case .stay: print("stay")
  case .offer(let target): print(target.path)
  }
}

let answer = """
{"success":true,"data":{"items":[
  {"id":"c","title":"C","createdAt":30,"url":"/my/session/1","source":"push-web"},
  {"id":"b","title":"B","createdAt":20},{"id":"read","title":"R","createdAt":25,"readAt":26},{"id":"old","title":"O","createdAt":10}
]}}
"""
print(newItems(in: Data(answer.utf8), after: 10).map(\\.id).joined(separator: ","))
for other in ["", "<html>", #"{"success":false,"error":"not found"}"#] { print(newItems(in: Data(other.utf8), after: 0).count) }
`);
    const program = join(folder, "rules");
    const sources = ["Server.swift", "MoveApp.swift", "Notifier.swift", "LinkPolicy.swift"].map((file) => join(import.meta.dir, "../../mac", file));
    const compile = Bun.spawnSync([SWIFTC_BIN, "-swift-version", "5", "-o", program, main, ...sources]);
    expect(compile.stderr.toString()).not.toContain("error:");
    expect(Bun.spawnSync([program]).stdout.toString().trim().split("\n")).toEqual([
      "port-in-use", "running",
      "stay", "stay", "stay", "/Users/a/Applications/x.app", "/Users/a/Applications/x.app",
      "b,c", "0", "0", "0",
    ]);
  }, 60_000);

  // REASON: `#selector(NSText.copy)` compiles, but it names another method, and Command+C then crashed the app.
  it.skipIf(process.platform !== "darwin" || !existsSync(SWIFTC_BIN))("every shortcut of the menu bar names an action that takes a sender", async () => {
    const folder = mkdtempSync(join(dir, "menu-"));
    const main = join(folder, "main.swift");
    writeFileSync(main, `import AppKit
let page = NSObject()
for menu in mainMenu(page: page).items {
  for item in menu.submenu!.items where item.target == nil { if let action = item.action { print(item.title, action, separator: "|") } }
}
`);
    const program = join(folder, "menu");
    const sources = ["MainMenu.swift", "PageWindow.swift", "LinkPolicy.swift"].map((file) => join(import.meta.dir, "../../mac", file));
    const compile = Bun.spawnSync([SWIFTC_BIN, "-swift-version", "5", "-o", program, main, ...sources]);
    expect(compile.stderr.toString()).not.toContain("error:");
    const actions = Bun.spawnSync([program]).stdout.toString().trim().split("\n");
    expect(actions).toContain("Copy|copy:");
    expect(actions.filter((line) => !line.endsWith(":"))).toEqual([]);
  }, 60_000);
});
