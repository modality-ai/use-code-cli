/**
 * The layout tree: the whole interface as data.
 *
 * Four node kinds, nothing else:
 *   block  - a leaf: one mod (a built-in web component) plus its props and size
 *   row    - children side by side (flex row)
 *   column - children stacked vertically (flex column)
 *   stack  - children on top of each other, one visible at a time
 *
 * The same tree serves every width: responsiveness is expressed with per-node
 * rules (see LayoutResponsive), never with a second layout file.
 */

/** How a node claims space along its parent's main axis. */
export type LayoutSize = { px: number } | { weight: number };

/** Breakpoint names, mapped to media queries in the renderer. */
export type LayoutBreakpoint = "sm" | "md" | "lg" | "xl";

/**
 * Per-node responsive rules. Each field is applied only while the viewport
 * matches; `hidden` is the common case (a block that only makes sense wide).
 * A node may list several rules: the last matching one wins.
 */
export interface LayoutResponsive {
  /** Apply from this breakpoint up (min-width). Omit for every width. */
  from?: LayoutBreakpoint;
  /** Apply only below this breakpoint (max-width, exclusive). */
  until?: LayoutBreakpoint;
  hidden?: boolean;
  size?: LayoutSize;
}

export interface LayoutBase {
  /** Stable node id, unique in one layout (commands target blocks by it). */
  id: string;
  size?: LayoutSize;
  hidden?: boolean;
  /** Reserved for a later drag-to-resize pass; accepted, not yet interactive. */
  resizable?: boolean;
  /** Draw a divider between this node and its next sibling. */
  divider?: boolean;
  responsive?: LayoutResponsive[];
}

/** What a block renders: a registered mod name plus its props. */
export interface LayoutContent {
  mod: string;
  props?: Record<string, unknown>;
}

export interface LayoutBlock extends LayoutBase {
  type: "block";
  content: LayoutContent;
}

export interface LayoutContainer extends LayoutBase {
  type: "row" | "column" | "stack";
  children: LayoutNode[];
}

export type LayoutNode = LayoutBlock | LayoutContainer;

/** One complete layout document: layouts/<name>.json. */
export interface LayoutDocument {
  name: string;
  version: 1;
  root: LayoutNode;
}

/** settings.json under ~/.use-code-cli: which layout is active. */
export interface UiSettings {
  layout?: string;
  theme?: "light" | "dark";
}
