"use client";

import React from "react";
import LayoutView from "./layout-view";
import { defaultLayout, SCREEN_INDEX } from "../layout/default-layout";
import { loadUiConfig } from "../layout/config";
import { injectBlockProps, reconcileLayout, type BlockProps } from "../layout/data";
import { installKeyBindings } from "../layout/keys-client";
import type { LayoutDocument } from "../layout/types";
import { connectSseStream } from "../../web/my/sse-stream";

/**
 * The interface as a layout: the cutover target for /my/sessions and
 * /my/session/<name>.
 *
 * By default it renders the active layout (settings.json's layout, or the
 * built-in default) through the layout renderer. `?layout=default` is the same
 * thing (kept for old links); `?legacy=1` is the escape back to the old
 * hardcoded tree during the transition (the old components stay reachable).
 *
 * It also owns the two key paths (plan §4): the hardcoded Ctrl+Alt+Shift+Esc
 * escape hatch and the keys.json bindings. In dev it follows
 * /my/api/layout/events so a saved layout file redraws in place.
 */

/**
 * The page's running row (the interrupt control and its state notes).
 *
 * It belongs to the bottom region, not to the scrolling transcript, but the
 * layout decides where the transcript block sits - so the page hands the row
 * to whatever block is the transcript, and that block draws it just below its
 * scroll area. Placement stays with the layout; identity stays with the page.
 */
export const SessionTailContext = React.createContext<React.ReactNode>(null);

/**
 * Live feed for the session-switcher block. The layout is a server snapshot:
 * a mod that only read its props would keep the chips from page load forever.
 * The page provides the same values it streams here, so the block follows the
 * session list without a second connection.
 */
export interface SwitcherFeed {
  /** The real ProjectSession rows: identity cues included, never re-derived. */
  chips: Record<string, unknown>[];
  current?: string;
  currentSessionId?: string | null;
  projectSize?: number;
  settled?: boolean;
  /** Wall clock for the relative labels; null until the client ticks. */
  now?: number | null;
}
export const SwitcherContext = React.createContext<SwitcherFeed | null>(null);

/**
 * Live behaviour for the sessions-list block. The layout's cards get their
 * rows, their Stop handler and the cwd affordance from the page - the same
 * ones the legacy tree uses - so the two renderers cannot drift.
 */
export interface SessionsFeed {
  sessions: Record<string, unknown>[];
  stop?: (s: Record<string, unknown>) => void;
  stopState?: (s: Record<string, unknown>) => { pending: boolean; error?: string };
  lastUpdated?: number;
}
export const SessionsContext = React.createContext<SessionsFeed | null>(null);

export interface LayoutScreenProps {
  /** Page content the layout slots into (see "session-transcript" in mods). */
  children?: React.ReactNode;
  /**
   * Named slots, by block id: a block that declares itself a slot draws the
   * page's element instead of its own placeholder (see statusbar.mod). The
   * page keeps the identity and the behaviour; the layout keeps the placement.
   */
  slots?: Record<string, React.ReactNode>;
  /** Live values for the session-switcher block (see SwitcherContext). */
  switcher?: SwitcherFeed | null;
  /** Live values for the sessions-list block (see SessionsContext). */
  sessions?: SessionsFeed | null;
  /**
   * The page's running row: handed to the transcript block, which draws it
   * below its scroll area (see SessionTailContext).
   */
  tail?: React.ReactNode;
  /** Which stack child of the default layout this screen is (session/sessions). */
  screen?: string;
  /** Layout from the server (SSR); the client refreshes it over SSE. */
  layout?: LayoutDocument;
  /** Error text of a rejected layout file, shown above the tree. */
  layoutError?: string;
}

/** The stack child shown for a screen name (unknown name: the first). */
export function stackChildFor(screen?: string): Record<string, number> {
  if (!screen) return {};
  const index = SCREEN_INDEX[screen];
  return index === undefined ? {} : { page: index };
}

/** Apply the screen routing to a stack by cloning it with only that child. */
function routeScreen(layout: LayoutDocument, screen?: string): LayoutDocument {
  const index = screen ? SCREEN_INDEX[screen] : undefined;
  if (index === undefined) return layout;
  const map = (node: LayoutDocument["root"]): LayoutDocument["root"] => {
    if (node.type !== "stack") return node.type === "block" ? node : { ...node, children: node.children.map(map) };
    return {
      ...node,
      children: node.children.map((child, i) =>
        // The page stack shows the screen; other stacks keep their first child.
        node.id === "page" ? { ...child, hidden: i !== index } : child,
      ),
    };
  };
  return { ...layout, root: map(layout.root) };
}

/** The page content, handed to the block that declares itself its slot. */
export const PageContentContext = React.createContext<React.ReactNode>(null);

/** Named slots (block id → the page's element), for blocks that ask for one. */
export const PageSlotsContext = React.createContext<Record<string, React.ReactNode>>({});

export default function LayoutScreen({ screen, layout: initial, layoutError, slots, tail, switcher, sessions, children }: LayoutScreenProps) {
  const [layout, setLayout] = React.useState<LayoutDocument>(() => initial ?? defaultLayout);
  const [error, setError] = React.useState<string | undefined>(layoutError);

  const reload = React.useCallback(() => {
    setLayout(defaultLayout);
    setError(undefined);
  }, []);

  // Key paths: escape hatch (hardcoded) + keys.json commands.
  React.useEffect(() => {
    return installKeyBindings(document, { reload, onEscapeHatch: reload });
  }, [reload]);

  // Dev: follow the layout stream so a saved file redraws in place (Q3).
  React.useEffect(() => {
    if (!initial) return;
    return connectSseStream("/my/api/layout/events", {
      onMessage: (payload) => {
        const next = payload as { layout?: LayoutDocument; error?: string };
        // The push is the on-disk layout (no injected props): reconcile so the
        // server's real values survive a layout file edit or the connect push.
        if (next?.layout) setLayout((current) => reconcileLayout(current, next.layout!));
        setError(next?.error);
      },
    });
  }, [initial]);

  const routed = React.useMemo(() => routeScreen(layout, screen), [layout, screen]);

  return (
    <SessionsContext.Provider value={sessions ?? null}>
    <SwitcherContext.Provider value={switcher ?? null}>
    <SessionTailContext.Provider value={tail ?? null}>
    <PageContentContext.Provider value={children}>
    <PageSlotsContext.Provider value={slots ?? {}}>
    {/* A fixed viewport height, not min-h-full: a min-height lets the page grow
        past the viewport, and a scrollable slot inside it then never scrolls
        (its height becomes its content's). The shell has no height chain, so
        the screen states its own and sits right under the top margin.

        The height is the shell's: `--screen-height` (layout.tsx) is the
        viewport minus whatever sits above the screen (#root's padding, the
        fixed nav's margin on small screens). Restating those numbers here is
        how the composer once hung 40px below a 390px-wide viewport. */}
    <div
      data-layout-screen={screen ?? ""}
      className="flex flex-col"
      style={{ height: "var(--screen-height)" }}
    >
      {error && (
        <div role="alert" className="mb-2 rounded-lg border border-dashed border-border p-2 text-xs text-text-muted">
          Layout file problem - showing the last good version: <span className="font-code">{error}</span>
          <button type="button" onClick={reload} className="ml-2 min-h-8 cursor-pointer rounded-md border border-border px-2 hover:bg-border/30">
            Back to the default interface
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <LayoutView layout={routed} className="min-h-0 flex-1" />
      </div>
    </div>
    </PageSlotsContext.Provider>
    </PageContentContext.Provider>
    </SessionTailContext.Provider>
    </SwitcherContext.Provider>
    </SessionsContext.Provider>
  );
}

/**
 * Server helper: the active layout for a page render (never throws).
 *
 * The screen is routed first so the page stack hides every other screen, then
 * `blockProps` (by block id) replaces the visible blocks' props with the
 * page's real data. Injecting after routing is what keeps the default layout's
 * demo values out of a real page: an off-screen child is hidden and skipped.
 */
export function loadScreenLayout(screen?: string, blockProps?: BlockProps): { layout: LayoutDocument; error?: string } {
  const build = (layout: LayoutDocument, error?: string) => ({
    layout: injectBlockProps(routeScreen(layout, screen), blockProps ?? {}),
    error,
  });
  try {
    const loaded = loadUiConfig();
    return build(loaded.layout, loaded.error);
  } catch (err) {
    return build(defaultLayout, (err as Error).message);
  }
}
