import { describe, expect, it } from "bun:test";
import { findServers, parseListeners, serverPids, type FindServersDeps } from "../find-servers";

const LSOF = ["p10", "f4", "n127.0.0.1:3000", "f5", "n[::1]:3000", "p20", "f3", "n*:8080", "p30", "f3", "n127.0.0.1:4000", ""].join("\n");
const PS = ["   10 bun src/runner/server.ts", "   20 python3 -m http.server 8080", "   30 /A/use-code-cli.app/Contents/MacOS/use-code-cli __server"].join("\n");

/** INFO: `home` maps an address to what its status page says with a token; an address without an entry does not answer. */
function fake(home: Record<string, boolean>) {
  const requests: { url: string; hasToken: boolean }[] = [];
  const deps: FindServersDeps = {
    uid: 501,
    token: async () => "t",
    run: async (cmd) => ({ exitCode: 0, stdout: cmd[0]!.endsWith("lsof") ? LSOF : PS }),
    request: async (url, headers) => {
      const hasToken = headers.Cookie === "session=t";
      requests.push({ url, hasToken });
      const origin = new URL(url).origin;
      if (!(origin in home)) throw new Error("refused");
      return { success: true, authenticated: hasToken && home[origin] };
    },
  };
  return { deps, requests };
}

describe("findServers", () => {
  it("reads addresses and server command lines, a wildcard address as loopback", () => {
    expect([...parseListeners(LSOF)]).toEqual([[10, ["127.0.0.1:3000", "[::1]:3000"]], [20, ["127.0.0.1:8080"]], [30, ["127.0.0.1:4000"]]]);
    expect(serverPids(PS)).toEqual([10, 30]);
    expect(serverPids("  7 node /x/dist/runner/server.js\n  8 vim src/runner/server.test.ts\n")).toEqual([7]);
  });

  it("finds a server on any port only when it accepts a token of this home folder", async () => {
    const { deps, requests } = fake({ "http://127.0.0.1:3000": false, "http://127.0.0.1:4000": true });
    expect(await findServers(deps)).toEqual([{ pid: 30, url: "http://127.0.0.1:4000" }]);
    expect(requests.some((request) => request.url.includes("8080"))).toBe(false);
  });

  it("sends no token to a program that does not answer like use-code-cli", async () => {
    const { deps, requests } = fake({});
    deps.request = async (url, headers) => {
      requests.push({ url, hasToken: "Cookie" in headers });
      return { hello: "world" };
    };
    expect(await findServers(deps)).toEqual([]);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some((request) => request.hasToken)).toBe(false);
  });

  it("finds a server started with --https", async () => {
    const { deps } = fake({ "https://127.0.0.1:3000": true });
    expect(await findServers(deps)).toEqual([{ pid: 10, url: "https://127.0.0.1:3000" }]);
  });
});
