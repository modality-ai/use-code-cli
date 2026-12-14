import type { LayoutDocument, LayoutNode, LayoutResponsive, LayoutSize } from "./types";

/**
 * Runtime validation for layout documents.
 *
 * TypeScript only protects the code we write; layouts come from JSON on disk,
 * so they are checked here with plain predicates. Every error names the node
 * path and the field, e.g.
 *   root.children[1].size: expected { px } or { weight }
 * so a broken file can be fixed without guesswork.
 */

export interface LayoutIssue {
  /** Where the problem is: "root.children[0].content.mod". */
  path: string;
  message: string;
}

export type LayoutParseResult =
  | { ok: true; layout: LayoutDocument }
  | { ok: false; issues: LayoutIssue[] };

const BREAKPOINTS = ["sm", "md", "lg", "xl"];
const NODE_TYPES = ["block", "row", "column", "stack"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate a size: a positive px number or a positive weight. */
function checkSize(value: unknown, path: string, issues: LayoutIssue[]): void {
  if (!isObject(value)) {
    issues.push({ path, message: "expected an object like { px: 200 } or { weight: 1 }" });
    return;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || (keys[0] !== "px" && keys[0] !== "weight")) {
    issues.push({ path, message: `expected exactly one of "px" or "weight", got ${keys.join(", ") || "nothing"}` });
    return;
  }
  const n = value[keys[0]!];
  // px may be 0 (a collapsed panel); a weight of 0 would never get space.
  const min = keys[0] === "px" ? 0 : Number.MIN_VALUE;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min) {
    issues.push({ path: `${path}.${keys[0]}`, message: "expected a finite, non-negative number" });
  }
}

function checkResponsive(value: unknown, path: string, issues: LayoutIssue[]): void {
  if (!Array.isArray(value)) {
    issues.push({ path, message: "expected an array of rules" });
    return;
  }
  value.forEach((rule: unknown, i) => {
    const p = `${path}[${i}]`;
    if (!isObject(rule)) {
      issues.push({ path: p, message: "expected an object" });
      return;
    }
    for (const key of ["from", "until"]) {
      const bp = rule[key];
      if (bp !== undefined && !BREAKPOINTS.includes(bp as string)) {
        issues.push({ path: `${p}.${key}`, message: `expected one of ${BREAKPOINTS.join(", ")}` });
      }
    }
    if (rule.hidden !== undefined && typeof rule.hidden !== "boolean") {
      issues.push({ path: `${p}.hidden`, message: "expected a boolean" });
    }
    if (rule.size !== undefined) checkSize(rule.size, `${p}.size`, issues);
  });
}

/** Validate one node (recursively); ids are collected for the duplicate check. */
function checkNode(value: unknown, path: string, ids: Map<string, string>, issues: LayoutIssue[]): void {
  if (!isObject(value)) {
    issues.push({ path, message: "expected a node object" });
    return;
  }
  const type = value.type;
  if (!NODE_TYPES.includes(type as string)) {
    issues.push({ path: `${path}.type`, message: `expected one of ${NODE_TYPES.join(", ")}` });
    return;
  }
  if (typeof value.id !== "string" || value.id.trim() === "") {
    issues.push({ path: `${path}.id`, message: "expected a non-empty string" });
  } else if (ids.has(value.id)) {
    issues.push({ path: `${path}.id`, message: `duplicate id "${value.id}" (also at ${ids.get(value.id)})` });
  } else {
    ids.set(value.id, path);
  }
  if (value.size !== undefined) checkSize(value.size, `${path}.size`, issues);
  for (const key of ["hidden", "resizable", "divider"]) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      issues.push({ path: `${path}.${key}`, message: "expected a boolean" });
    }
  }
  if (value.responsive !== undefined) checkResponsive(value.responsive, `${path}.responsive`, issues);

  if (type === "block") {
    const content = value.content;
    if (!isObject(content)) {
      issues.push({ path: `${path}.content`, message: 'expected { mod, props? }' });
      return;
    }
    if (typeof content.mod !== "string" || content.mod.trim() === "") {
      issues.push({ path: `${path}.content.mod`, message: "expected a non-empty mod name" });
    }
    if (content.props !== undefined && !isObject(content.props)) {
      issues.push({ path: `${path}.content.props`, message: "expected an object" });
    }
    return;
  }
  const children = value.children;
  if (!Array.isArray(children)) {
    issues.push({ path: `${path}.children`, message: "expected an array of nodes" });
    return;
  }
  if (type === "stack" && children.length === 0) {
    issues.push({ path: `${path}.children`, message: "a stack needs at least one child" });
  }
  children.forEach((child, i) => checkNode(child, `${path}.children[${i}]`, ids, issues));
}

/** Validate a parsed JSON value as a layout document. */
export function validateLayout(value: unknown): LayoutParseResult {
  const issues: LayoutIssue[] = [];
  if (!isObject(value)) {
    return { ok: false, issues: [{ path: "", message: "expected a layout object" }] };
  }
  if (typeof value.name !== "string" || value.name.trim() === "") {
    issues.push({ path: "name", message: "expected a non-empty string" });
  }
  if (value.version !== 1) {
    issues.push({ path: "version", message: "expected 1" });
  }
  if (value.root === undefined) {
    issues.push({ path: "root", message: "missing the root node" });
  } else {
    checkNode(value.root, "root", new Map(), issues);
  }
  if (issues.length) return { ok: false, issues };
  return { ok: true, layout: value as unknown as LayoutDocument };
}

/** Parse layout JSON text: a JSON syntax error is reported like a field error. */
export function parseLayout(text: string): LayoutParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, issues: [{ path: "", message: `invalid JSON: ${(err as Error).message}` }] };
  }
  return validateLayout(value);
}

/** One-line-per-issue rendering for CLI output and the page banner. */
export function formatIssues(issues: LayoutIssue[]): string {
  return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("\n");
}

/** Every block in a layout, depth-first (commands list targets with it). */
export function blocksOf(node: LayoutNode): Extract<LayoutNode, { type: "block" }>[] {
  if (node.type === "block") return [node];
  return node.children.flatMap(blocksOf);
}

/** Swap a block's content by id; returns a copy, or null when nothing matched. */
export function setBlockMod(layout: LayoutDocument, id: string, mod: string): LayoutDocument | null {
  let found = false;
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === "block") {
      if (node.id !== id) return node;
      found = true;
      return { ...node, content: { ...node.content, mod } };
    }
    return { ...node, children: node.children.map(walk) };
  };
  const root = walk(layout.root);
  return found ? { ...layout, root } : null;
}

/** Effective values at one width: responsive rules applied, defaults kept. */
export interface ResolvedNode {
  node: LayoutNode;
  hidden: boolean;
  size: LayoutSize | undefined;
}

const ORDER = ["sm", "md", "lg", "xl"] as const;

/**
 * Apply the matching responsive rules to one node for a given breakpoint
 * index (-1 = narrower than sm). Rules apply in order, last match wins.
 */
export function resolveNode(node: LayoutNode, breakpointIndex: number): ResolvedNode {
  let hidden = node.hidden ?? false;
  let size = node.size;
  for (const rule of node.responsive ?? []) {
    if (!ruleMatches(rule, breakpointIndex)) continue;
    if (rule.hidden !== undefined) hidden = rule.hidden;
    if (rule.size !== undefined) size = rule.size;
  }
  return { node, hidden, size };
}

/**
 * from = inclusive min-width, until = exclusive max-width, both as
 * breakpoint indexes (sm=0 … xl=3); index -1 means below sm.
 */
function ruleMatches(rule: LayoutResponsive, index: number): boolean {
  if (rule.from && index < ORDER.indexOf(rule.from)) return false;
  if (rule.until && index >= ORDER.indexOf(rule.until)) return false;
  return true;
}

/** The breakpoint index for a viewport width (matching tailwind defaults). */
export const BREAKPOINT_PX = { sm: 640, md: 768, lg: 1024, xl: 1280 } as const;

export function breakpointIndexFor(width: number): number {
  let index = -1;
  ORDER.forEach((bp, i) => {
    if (width >= BREAKPOINT_PX[bp]) index = i;
  });
  return index;
}
