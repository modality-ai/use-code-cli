import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

/**
 * T13: the build's auto split (tools/auto-…ts, applyAutoLazy) turns any default
 * import of a source file of LAZY_THRESHOLD chars or more into an on-demand
 * import behind a fallback. ChatInput.client.tsx sat 140 chars under it after
 * T11: one more comment flipped SessionView's ChatInput into a suspended
 * import, so prod SSR streamed it and the hydration parity test failed. The
 * picker wiring moved to the picker-mount.tsx leaf; these keep it that way.
 */

const REPO = join(import.meta.dir, "..", "..", "..", "..", "..", "..");
// Loaded by path, as hydration.test.ts does: tools/ is outside tsc's rootDir (src).
const { applyAutoLazy, LAZY_THRESHOLD } = (await import(join(REPO, "tools", "auto-lazy.ts"))) as {
  applyAutoLazy: (code: string, importerRel: string, sources: Record<string, string>) => string | undefined;
  LAZY_THRESHOLD: number;
};
const { readWebSources } = (await import(join(REPO, "tools", "build-client.ts"))) as {
  readWebSources: (root?: string) => Record<string, string>;
};
const DIR = "src/web/my/session/[name]";
const MARGIN = 1_000;
const sources = readWebSources(REPO);
const chatInputRel = `${DIR}/ChatInput.client.tsx`;
const leafRel = `${DIR}/picker-mount.tsx`;

describe("ChatInput stays clear of the auto split (T13)", () => {
  it(`ChatInput.client.tsx stays ${MARGIN} chars below LAZY_THRESHOLD`, () => {
    const size = sources[chatInputRel]!.length;
    const room = LAZY_THRESHOLD - MARGIN - size;
    if (room < 0) {
      throw new Error(
        `ChatInput.client.tsx is ${size} chars; keep it under ${LAZY_THRESHOLD - MARGIN} ` +
          `(LAZY_THRESHOLD ${LAZY_THRESHOLD} minus a ${MARGIN} margin). At ${LAZY_THRESHOLD} the build ` +
          `makes SessionView import it on demand: prod SSR then streams a suspended ChatInput and ` +
          `hydration parity breaks. Move code into a leaf next to it (like picker-mount.tsx), not a .client module.`,
      );
    }
    expect(room).toBeGreaterThanOrEqual(0);
  });

  it("ChatInput stays an eager import, with no heavy import of its own", () => inTurn({
    "SessionView still imports ChatInput eagerly": () => {
      const out = applyAutoLazy(sources[`${DIR}/SessionView.client.tsx`]!, `${DIR}/SessionView.client.tsx`, sources) ?? "";
      expect(out).not.toContain('import("./ChatInput.client")');
    },
    "ChatInput has no heavy default import left (the picker is in the leaf)": () => {
      expect(applyAutoLazy(sources[chatInputRel]!, chatInputRel, sources)).toBeUndefined();
    },
  }));

  it("the leaf gets the picker on demand, wrapped with its fallback, and its own import added", () => {
    const leaf = sources[leafRel]!;
    // The transform adds its import only if the file never says the word.
    expect(leaf).not.toMatch(/\blazy\b|\bSuspense\b/);
    expect(leaf.length).toBeLessThan(LAZY_THRESHOLD - MARGIN);
    const out = applyAutoLazy(leaf, leafRel, sources)!;
    expect(out).toContain('import { lazy } from "react";');
    expect(out).toContain('import { Suspense } from "react";');
    expect(out).toContain('const SelectorPicker = lazy(() => import("./SelectorPicker.client"));');
    expect(out).toMatch(/<Suspense fallback=\{[^]*?\}><SelectorPicker onClose=\{close\} onAppend=\{append\} \/><\/Suspense>/);
  });
});
