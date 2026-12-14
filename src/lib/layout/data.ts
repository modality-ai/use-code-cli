import type { LayoutDocument, LayoutNode } from "./types";
import { SCREEN_INDEX } from "./default-layout";

/**
 * Live props for the default layout's mods.
 *
 * The built-in default layout carries demo props so `ui preview` and
 * ?layout=default can draw a full tree with no data source. The real routes
 * replace exactly the props they have real data for: a block is addressed by
 * its id in the default tree (`sessions-list`, `session-header`, ...) and only
 * its `content.props` change - the tree, the sizes and the mods stay as the
 * default defines them. A prop left out of an override keeps the default's
 * value, and a mod whose props are missing renders its own fallback.
 *
 * This is data only: the values are JSON from the server, never code.
 */
export type BlockProps = Record<string, Record<string, unknown>>;

function mapNodes(node: LayoutNode, fn: (block: Extract<LayoutNode, { type: "block" }>) => LayoutNode): LayoutNode {
  if (node.type === "block") return fn(node);
  return { ...node, children: node.children.map((child) => mapNodes(child, fn)) };
}

/**
 * Replace the props of the matching blocks in a layout (pure).
 *
 * An override replaces the block's props outright: the default layout's demo
 * values never leak into a real page. A block the caller has no data for keeps
 * the default's props (the mods then fall back on their own defaults).
 *
 * Hidden nodes are skipped - they render nothing (the page stack hides every
 * screen but the current one), so the demo props of an off-screen child must
 * not be mistaken for live data.
 */
export function injectBlockProps(layout: LayoutDocument, overrides: BlockProps): LayoutDocument {
  if (Object.keys(overrides).length === 0) return layout;
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.hidden) return node;
    if (node.type === "block") {
      const props = overrides[node.id];
      return props ? { ...node, content: { ...node.content, props } } : node;
    }
    return { ...node, children: node.children.map(walk) };
  };
  return { ...layout, root: walk(layout.root) };
}

/**
 * Merge a layout update (the SSE stream) into the layout already on screen.
 *
 * The page's layout came from the server with its real props injected, while
 * the stream pushes the layout as stored on disk - props empty. Taking the
 * pushed tree wholesale would wipe every injected value (the session list
 * went empty on connect). So the pushed tree is the structure, and a block
 * keeps the props it already has unless the pushed one carries props of its
 * own (a saved file with real props still wins, and a block that is new in
 * the push starts from what the push says).
 *
 * Data only: props are JSON, compared and copied, never executed.
 */
export function reconcileLayout(current: LayoutDocument, incoming: LayoutDocument): LayoutDocument {
  const propsOf = new Map<string, Record<string, unknown>>();
  const collect = (node: LayoutNode) => {
    if (node.type === "block") {
      if (node.content.props && Object.keys(node.content.props).length > 0) propsOf.set(node.id, node.content.props);
    } else {
      node.children.forEach(collect);
    }
  };
  collect(current.root);
  const walk = (node: LayoutNode): LayoutNode => {
    if (node.type === "block") {
      // A pushed block with its own props is a real edit: it wins. An empty
      // push (the usual case) keeps what the server injected.
      const pushed = node.content.props ?? {};
      const kept = Object.keys(pushed).length > 0 ? undefined : propsOf.get(node.id);
      return kept ? { ...node, content: { ...node.content, props: kept } } : node;
    }
    return { ...node, children: node.children.map(walk) };
  };
  return { ...incoming, root: walk(incoming.root) };
}

/** Drop every prop of the given blocks, keeping the blocks themselves. */
export function clearBlockProps(layout: LayoutDocument, ids: string[]): LayoutDocument {
  return {
    ...layout,
    root: mapNodes(layout.root, (block) => (ids.includes(block.id) ? { ...block, content: { ...block.content, props: {} } } : block)),
  };
}

/** The block ids inside the stack child that shows `screen`. */
export function screenBlockIds(layout: LayoutDocument, screen: string): string[] {
  const index = SCREEN_INDEX[screen];
  if (index === undefined) return [];
  const child = findStackChildren(layout.root, "page")?.[index];
  if (!child) return [];
  const ids: string[] = [];
  const walk = (node: LayoutNode) => {
    if (node.type === "block") ids.push(node.id);
    else node.children.forEach(walk);
  };
  walk(child);
  return ids;
}

/** The children of the stack with this id, wherever it sits in the tree. */
function findStackChildren(node: LayoutNode, id: string): LayoutNode[] | undefined {
  if (node.type === "block") return undefined;
  if (node.type === "stack" && node.id === id) return node.children;
  for (const child of node.children) {
    const found = findStackChildren(child, id);
    if (found) return found;
  }
  return undefined;
}
