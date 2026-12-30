import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { createApp, pageLocation, wantsPageJson } from "../server";
import * as sessions from "../../lib/sessions";
import * as scripts from "../../scripts/index";
import { issueSession, SESSION_COOKIE } from "../../lib/web/auth";
import { inTurn } from "../../lib/__tests__/named-cases";

const readSessionsSpy = spyOn(sessions, "readSessions").mockResolvedValue([
  { name: "use-code-cli-51", pid: 12345, online: true, sessionId: "sid", status: "active", updatedAt: Date.now() } as any,
]);
const executeSpy = spyOn(scripts.aiTool, "execute").mockImplementation(async (props: any) => {
  if (props?.command === "projects") return { success: true, data: [{ dir: "demo", cwd: "/tmp/demo", sessions: 1, active: 1 }] } as any;
  return { success: true, data: { name: "use-code-cli-51", transcriptPath: null, online: true, status: "active" } } as any;
});

afterAll(() => {
  readSessionsSpy.mockRestore();
  executeSpy.mockRestore();
});

const app = createApp();
const authCookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
const get = (path: string, accept?: string) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { Cookie: authCookie, ...(accept ? { Accept: accept } : {}) },
    }),
  );
const bootPropsOf = (html: string): unknown => {
  const match = /<script id="__CLIENT_PROPS__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  return match ? JSON.parse(match[1]!) : undefined;
};

describe("wantsPageJson / pageLocation", () => {
  it("only treats explicit JSON requests (not browser navigations) as page JSON", () => {
    expect(wantsPageJson("application/json")).toBe(true);
    expect(wantsPageJson("text/html,application/xhtml+xml,application/json;q=0.9")).toBe(false);
    expect(wantsPageJson("*/*")).toBe(false);
    expect(wantsPageJson(undefined)).toBe(false);
  });

  it("drops only the ajax cache-busting param", () => {
    expect(pageLocation("http://h/my/schedule?--r=123&project=a")).toBe("/my/schedule?project=a");
    expect(pageLocation("http://h/my/sessions?--r=1")).toBe("/my/sessions");
    // No --r: the query keeps the browser's exact encoding.
    expect(pageLocation("http://h/my/sessions?q=a%20b")).toBe("/my/sessions?q=a%20b");
  });
});

describe("page routes as JSON (client-side navigation)", () => {
  it("returns the same props the HTML embeds, plus route key, entry and title", async () => {
    const html = await (await get("/my/sessions")).text();
    const res = await get("/my/sessions?--r=42", "application/json");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Vary")).toContain("Accept");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const json = (await res.json()) as Record<string, any>;
    expect(json.themePath).toBe("my/sessions");
    expect(json.entry).toMatch(/^\/dist\/my\/sessions\/.+\.js\?v=[0-9a-z]+$/);
    expect(json.title).toBe("my/sessions");
    expect(json.currentLocation).toBe("/my/sessions");
    expect(json.props).toEqual(bootPropsOf(html) as any);
  });

  it("a server-only page has no client render, as JSON or as HTML", () => inTurn({
    "marks server-only pages as not renderable client-side": async () => {
      const res = await get("/help", "application/json");
      const json = (await res.json()) as Record<string, any>;
      expect(json.themePath).toBeNull();
      expect(json.entry).toBeNull();
      expect(json.props).toBeNull();
    },
    "does not wrap server-only pages": async () => {
      const html = await (await get("/help")).text();
      expect(html).not.toMatch(/<div id="root"[^>]*><!--\$-->/);
    },
  }));

  it("keeps serving HTML to browser navigations, wrapped in the app shell", async () => {
    const res = await get("/my/sessions", "text/html,application/xhtml+xml,*/*;q=0.8");
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Vary")).toContain("Accept");
    const html = await res.text();
    // AjaxPage's Suspense boundary: the browser hydrates the same shell tree.
    expect(html).toMatch(/<div id="root"[^>]*><!--\$-->/);
  });
});

describe("page responses are gzipped for clients that accept it", () => {
  const getEnc = (path: string, headers: Record<string, string>) =>
    app.fetch(new Request(`http://localhost${path}`, { headers: { Cookie: authCookie, ...headers } }));
  const varyOf = (res: Response) => (res.headers.get("vary") ?? "").toLowerCase();

  it("HTML and page JSON are gzipped for a client that accepts it, plain otherwise", () => inTurn({
    "gzips the HTML page and keeps Vary for both Accept and Accept-Encoding": async () => {
      const res = await getEnc("/my/sessions", { "Accept-Encoding": "gzip, deflate, br" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(varyOf(res)).toContain("accept");
      expect(varyOf(res)).toContain("accept-encoding");
      const html = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer())));
      expect(html).toContain('<div id="root"');
      expect(html).toContain("__CLIENT_PROPS__");
    },
    "serves plain HTML when gzip is not accepted": async () => {
      const res = await getEnc("/my/sessions", {});
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(await res.text()).toContain('<div id="root"');
    },
    "gzips the page JSON (client-side navigation) and keeps no-store": async () => {
      const res = await getEnc("/my/sessions", { Accept: "application/json", "Accept-Encoding": "gzip" });
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(varyOf(res)).toContain("accept");
      const body = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res.arrayBuffer()))));
      expect(body).toHaveProperty("props");
    },
  }));
});
