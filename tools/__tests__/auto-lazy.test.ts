import { describe, expect, test } from "bun:test";
import { applyAutoLazy, directiveEnd, LAZY_THRESHOLD, resolveSource, type SourceFiles } from "../auto-lazy";

const page = "src/web/demo/page.tsx";
const heavyModule = "src/web/demo/Heavy.tsx";
const lightModule = "src/web/demo/Light.tsx";

function sourcesWith(importer: string, target: string, code: string): SourceFiles {
  return { [importer]: "", [target]: code };
}

describe("directiveEnd", () => {
  test("returns the offset after a leading directive, skipping comments", () => {
    expect(directiveEnd('// header\n"use client";\nimport "x";\n')).toBe(24);
    expect(directiveEnd("'use client'\r\nimport \"x\";\n")).toBe(14);
  });

  test("returns undefined when the directive is not first", () => {
    expect(directiveEnd('import React from "react";\n"use client";\n')).toBeUndefined();
    expect(directiveEnd(`const label = "use client";\n`)).toBeUndefined();
  });
});

describe("resolveSource", () => {
  test("resolves relative specifiers through common extensions", () => {
    const sources: SourceFiles = { "src/web/demo/Heavy.tsx": "" };
    expect(resolveSource(page, "./Heavy", sources)).toBe(heavyModule);
    expect(resolveSource(page, "./Missing", sources)).toBeUndefined();
  });
});

describe("applyAutoLazy", () => {
  const heavyCode = `"use client";\nimport * as React from "react";\nimport Heavy from "./Heavy";\nexport default function Page() { return <Heavy title="x" />; }\n`;
  const sources: SourceFiles = {
    [page]: heavyCode,
    [heavyModule]: "x".repeat(LAZY_THRESHOLD),
  };

  test("keeps 'use client' above every generated statement", () => {
    const out = applyAutoLazy(heavyCode, page, sources)!;
    expect(out.startsWith('"use client";')).toBe(true);
    expect(out.indexOf('"use client"')).toBeLessThan(out.indexOf('import { lazy }'));
    expect(directiveEnd(out)).toBe(directiveEnd('"use client";\n'));
    expect(out).toContain('const Heavy = lazy(() => import("./Heavy"));');
    expect(out).toContain("<Suspense fallback=");
    expect(() => new Bun.Transpiler({ loader: "tsx" }).transformSync(out)).not.toThrow();
  });

  test("inserts generated imports before the original imports when there is no directive", () => {
    const code = `import React from "react";\nimport Heavy from "./Heavy";\n`;
    const out = applyAutoLazy(code, page, sources)!;
    expect(directiveEnd(out)).toBeUndefined();
    expect(out.indexOf('import { lazy } from "react";')).toBeLessThan(out.indexOf('import React from "react";'));
  });

  test("leaves light imports and already-transformed modules alone", () => {
    const light: SourceFiles = { ...sources, [lightModule]: "x" };
    expect(applyAutoLazy(`import Light from "./Light";\n`, page, light)).toBeUndefined();

    const once = applyAutoLazy(heavyCode, page, sources)!;
    expect(applyAutoLazy(once, page, sources)).toBeUndefined();
  });
});
