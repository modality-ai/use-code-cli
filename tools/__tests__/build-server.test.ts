import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { stageServerSources } from "../build-server";

describe("stageServerSources", () => {
  test("applies the shared transform to web modules only", () => {
    const root = process.cwd();
    const { stagingRoot, parent } = stageServerSources(root);
    try {
      const pagePath = join(stagingRoot, "web/my/schedule/add/ScheduleAddPage.client.tsx");
      expect(existsSync(pagePath)).toBe(true);
      const page = readFileSync(pagePath, "utf8");
      expect(page.startsWith('"use client";')).toBe(true);
      expect(page).toContain("const ScheduleCreateForm = lazy(() => import(\"../ScheduleCreateForm\"));");
      expect(page).toContain("<Suspense fallback=");

      const serverPath = join(stagingRoot, "runner/server.ts");
      expect(readFileSync(serverPath, "utf8")).toBe(readFileSync(join(root, "src/runner/server.ts"), "utf8"));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
