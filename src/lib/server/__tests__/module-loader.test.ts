import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { codeRoot } from "../../app-root";
import { discoverFiles, PAGE_FILE } from "../../web/web-routes";
import { discoverRoutes, hasModuleList, loadModule, moduleExists, moduleFilesIn, setModuleList } from "../module-loader";
import { lazyClientIndex, resolveWebModule } from "../server-tree-page";

const WEB = join(codeRoot(), "web");
const TASKS = join(codeRoot(), "scripts", "scheduler-tasks");

afterEach(() => setModuleList(undefined));

describe("without a list (repo and dist/ install)", () => {
  it("scans folders and imports by path", async () => {
    expect(hasModuleList()).toBe(false);
    expect(discoverRoutes(WEB, PAGE_FILE)).toEqual(discoverFiles(WEB, "", PAGE_FILE));
    const routes = [...discoverRoutes(WEB, PAGE_FILE).keys()];
    expect(routes.indexOf("/my/schedule/add")).toBeGreaterThan(-1);
    expect(routes.indexOf("/my/schedule/add")).toBeLessThan(routes.indexOf("/my/schedule/:id"));
    expect(moduleFilesIn(TASKS)).toContain(join(TASKS, "second.ts"));
    expect(() => moduleFilesIn(join(WEB, "no-such-folder"))).toThrow(/ENOENT/);
    const path = join(codeRoot(), "lib", "app-root.ts");
    expect(moduleExists(path)).toBe(true);
    expect(await loadModule(path)).toBe(await import(path));
  });
});

describe("with a list (compiled executable)", () => {
  // INFO: None of these files exist, so a result can only come from the list.
  const Widget = () => null;
  const widget = { Widget };
  const setList = () =>
    setModuleList({
      "web/shop/[id]/page.js": async () => ({ name: "item" }),
      "web/shop/add/page.js": async () => ({ name: "add" }),
      "web/shop/page.js": async () => ({ name: "shop" }),
      "web/page.js": async () => ({ name: "home" }),
      "web/shop/Widget.js": async () => widget,
      "scripts/scheduler-tasks/tick.js": async () => ({ run() {} }),
      "scripts/scheduler-tasks/nested/other.js": async () => ({}),
    });

  it("finds routes, with static routes before parameter routes", () => {
    setList();
    expect([...discoverRoutes(WEB, PAGE_FILE)]).toEqual([
      ["/", join(WEB, "page.js")],
      ["/shop", join(WEB, "shop/page.js")],
      ["/shop/add", join(WEB, "shop/add/page.js")],
      ["/shop/:id", join(WEB, "shop/[id]/page.js")],
    ]);
  });

  it("finds only the task files directly in the folder", () => {
    setList();
    expect(moduleFilesIn(TASKS)).toEqual([join(TASKS, "tick.js")]);
  });

  it("loads a listed module, and names an unlisted one in the error", async () => {
    setList();
    expect(await loadModule(join(WEB, "page.js"))).toEqual({ name: "home" });
    const unlisted = join(codeRoot(), "lib", "app-root.ts");
    expect(existsSync(unlisted)).toBe(true);
    expect(moduleExists(unlisted)).toBe(false);
    expect(loadModule(unlisted)).rejects.toThrow(/app-root\.ts is not in the module list/);
  });

  it("server-tree pages resolve and identify client components through the list", async () => {
    setList();
    const resolve = (file: string) => resolveWebModule(WEB, file);
    expect(resolve("src/web/shop/Widget.tsx")).toBe(join(WEB, "shop/Widget.js"));
    const lookup = lazyClientIndex([{ file: "src/web/shop/Widget.tsx", exports: ["Widget"] }], resolve);
    expect(await lookup(Widget)).toBe("src/web/shop/Widget.tsx#Widget");
    expect(await lookup(() => null)).toBeUndefined();
  });
});
