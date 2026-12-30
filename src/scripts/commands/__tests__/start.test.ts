import { describe, expect, it } from "bun:test";
import { resolveServerEntry, resolveServerPath } from "../../../lib/server/launch";
import { named } from "../../../lib/__tests__/named-cases";

describe("resolveServerPath", () => {
  it("prefers the compiled .js and falls back to .ts", async () => {
    await named("prefers the compiled .js when it exists (dist layout)", async () => {
      const exists = (p: string) => p.endsWith("server.js");
      expect(resolveServerPath("/base", exists)).toBe("/base/runner/server.js");
    });
    await named("falls back to .ts when no .js exists (dev layout)", async () => {
      const exists = () => false;
      expect(resolveServerPath("/base", exists)).toBe("/base/runner/server.ts");
    });
    await named("uses existsSync by default", async () => {
      const p = resolveServerPath("/nonexistent-base");
      expect(p).toMatch(/server\.(js|ts)$/);
    });
  });
});

describe("resolveServerEntry", () => {
  const sourceUrl = "file:///repo/src/scripts/commands/start.ts";
  const bundledUrl = "file:///repo/dist/runner/cli.js";
  const compiledUrl = "file:///repo/dist/scripts/commands/start.js";

  it("finds the server from the source, bundled and compiled layouts", async () => {
    await named("resolves to src/runner from the source layout", async () => {
      const exists = (p: string) => p === "/repo/src/runner/server.ts";
      expect(resolveServerEntry(sourceUrl, exists)).toBe("/repo/src/runner/server.ts");
    });
    await named("resolves to dist/runner from the bundled CLI layout", async () => {
      const exists = (p: string) => p === "/repo/dist/runner/server.js";
      expect(resolveServerEntry(bundledUrl, exists)).toBe("/repo/dist/runner/server.js");
    });
    await named("resolves to dist/runner from the compiled command layout", async () => {
      const exists = (p: string) => p === "/repo/dist/runner/server.ts";
      expect(resolveServerEntry(compiledUrl, exists)).toBe("/repo/dist/runner/server.ts");
    });
    await named("falls back to the source-tree base when no server file exists", async () => {
      expect(resolveServerEntry(sourceUrl, () => false)).toBe("/repo/src/runner/server.ts");
    });
  });
});
