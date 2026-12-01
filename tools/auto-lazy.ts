// Shared auto-lazy transform. The browser bundle and the server transpile must
// see the same Suspense/lazy tree, otherwise hydration diverges.

import { posix } from "node:path";

export type SourceFiles = Record<string, string>;

export const LAZY_THRESHOLD = 10_000;
export const FALLBACK = `<p className="text-sm text-text-muted" role="status">Loading…</p>`;
const TRANSFORMED_MARKER = "/* __auto_lazy__ */";

/** Index just after a leading "use client" directive, or undefined if absent. */
export function directiveEnd(code: string): number | undefined {
  let rest = code.replace(/^#![^\n]*\n/, "");
  let offset = code.length - rest.length;
  for (;;) {
    const at = rest.search(/\S/);
    if (at < 0) return undefined;
    rest = rest.slice(at);
    offset += at;
    if (rest.startsWith("//")) {
      const end = rest.indexOf("\n");
      if (end < 0) return undefined;
      rest = rest.slice(end + 1);
      offset += end + 1;
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      if (end < 0) return undefined;
      rest = rest.slice(end + 2);
      offset += end + 2;
      continue;
    }
    break;
  }
  const match = /^(['"])use client\1(\s*;)?[ \t]*(\r?\n|$)/.exec(rest);
  return match === null ? undefined : offset + match[0].length;
}

export function resolveSource(importer: string, specifier: string, sources: SourceFiles): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(importer), specifier));
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
    .find((candidate) => Object.hasOwn(sources, candidate));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite heavy default imports into lazy components in one source module. */
export function applyAutoLazy(code: string, importerRel: string, sources: SourceFiles): string | undefined {
  if (code.includes(TRANSFORMED_MARKER)) return undefined;

  const heavy: { name: string; specifier: string }[] = [];
  const importRe = /import\s+(\w+)\s+from\s+["'](\.[^"']+)["'];/g;
  for (const match of code.matchAll(importRe)) {
    const name = match[1];
    const specifier = match[2];
    if (name === undefined || specifier === undefined) continue;
    const target = resolveSource(importerRel, specifier, sources);
    if (target === undefined || (sources[target] ?? "").length < LAZY_THRESHOLD) continue;
    heavy.push({ name, specifier });
  }
  if (heavy.length === 0) return undefined;

  let out = code;
  for (const item of heavy) {
    const pattern = new RegExp(
      `import\\s+${escapeRegExp(item.name)}\\s+from\\s+['"]${escapeRegExp(item.specifier)}['"];?\\s*\\n?`,
      "g",
    );
    out = out.replace(pattern, "");
  }

  const needsLazy = !/\blazy\b/.test(out);
  const needsSuspense = !/\bSuspense\b/.test(out);
  const generated = [
    TRANSFORMED_MARKER,
    ...(needsLazy ? ['import { lazy } from "react";'] : []),
    ...(needsSuspense ? ['import { Suspense } from "react";'] : []),
    ...heavy.map((item) => `const ${item.name} = lazy(() => import(${JSON.stringify(item.specifier)}));`),
  ].join("\n") + "\n";

  // Insert after the directive so "use client" stays the first statement.
  const insertAt = directiveEnd(out) ?? 0;
  out = out.slice(0, insertAt) + generated + out.slice(insertAt);

  for (const item of heavy) {
    const name = escapeRegExp(item.name);
    out = out.replace(
      new RegExp("<" + name + "\\b([^>]*?)\\/>", "g"),
      `<Suspense fallback={${FALLBACK}}><${item.name}$1/></Suspense>`,
    );
    out = out.replace(
      new RegExp("<" + name + "\\b([^>]*)>([\\s\\S]*?)</" + name + ">", "g"),
      `<Suspense fallback={${FALLBACK}}><${item.name}$1>$2</${item.name}></Suspense>`,
    );
  }
  return out;
}
