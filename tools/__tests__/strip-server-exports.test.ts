import { describe, expect, test } from "bun:test";
import { hasServerExports, stripServerExports } from "../strip-server-exports";
import { inTurn } from "../../src/lib/__tests__/named-cases";

const PAGE = `"use client";
import { readFileSync } from "node:fs";
import { aiTool } from "../../../scripts/index";
import { MainColumn } from "./MainColumn";
import type { Data } from "./types";
export const clientEntry = "./page";
export async function loadData(): Promise<Data> {
  return { a: readFileSync("/x", "utf8"), b: await aiTool.execute({ command: "x" }) };
}
export default function Page(props: Data) {
  return <><MainColumn>{props.a}</MainColumn></>;
}
`;

const importsOf = (code: string) => new Bun.Transpiler({ loader: "tsx" }).scanImports(code).map((i) => i.path).sort();

describe("stripServerExports", () => {
  test("drops loadData and the imports only it used; keeps the page and its other exports", () => inTurn({
    "drops loadData and every import only it used": () => {
      const out = stripServerExports(PAGE)!;
      expect(out).not.toContain("loadData");
      expect(out).not.toContain("readFileSync");
      expect(out).not.toContain("aiTool");
      expect(importsOf(out)).toEqual(["./MainColumn", "react"]);
    },
    "keeps the page, its other exports, and compiles JSX against an imported React": () => {
      const out = stripServerExports(PAGE)!;
      expect(out).toContain("export default function Page");
      expect(out).toContain('export const clientEntry = "./page"');
      expect(out).toMatch(/^import \{ createElement as __ucc_jsx__, Fragment as __ucc_fragment__ \} from "react";/);
      expect(out).toContain("__ucc_jsx__(__ucc_fragment__, null, __ucc_jsx__(MainColumn, null, props.a))");
    },
  }));

  test("recognises the export forms, and leaves a page without them alone", () => inTurn({
    "leaves a page without server exports alone": () => {
      const page = '"use client";\nexport default function Page() { return <p />; }\n';
      expect(hasServerExports(page)).toBe(false);
      expect(stripServerExports(page)).toBeUndefined();
    },
    "recognises the export forms it strips": () => {
      expect(hasServerExports("export async function loadData() {}")).toBe(true);
      expect(hasServerExports("export function loadData() {}")).toBe(true);
      expect(hasServerExports("export const loadData = async () => ({});")).toBe(true);
      expect(hasServerExports("function loadData() {}")).toBe(false);
    },
  }));

});
