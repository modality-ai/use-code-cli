import React from "react";

/**
 * The mod registry: mod name -> web component.
 *
 * Every visible region is a "mod". Phase 1 keeps them all built-in: a layout
 * JSON can rearrange them and swap one for another, but it can never load or
 * run code (that is a later, reviewed step). Each mod has a mod.json beside it
 * declaring name, version, source, slots, reads, commands and permissions.
 */

/** Props handed to every mod: the block's own props plus where it lives. */
export interface ModProps {
  /** Props from the layout block's content.props. */
  props: Record<string, unknown>;
  /** The block's id, useful for anchors and per-block state. */
  blockId: string;
}

export type ModComponent = React.ComponentType<ModProps>;

export interface ModDefinition {
  name: string;
  component: ModComponent;
}

/** Register mods here; the key is the mod name a layout block references. */
const MODS: Record<string, ModComponent> = {
  /**
   * Replaces another mod's slot with a plain note. Kept because layouts and
   * tests still reference it, and it is the honest way to show an empty slot.
   */
  placeholder: ({ props }) => (
    <div className="text-text-muted rounded-lg border border-dashed border-border p-3 text-xs">
      {typeof props.text === "string" ? props.text : "Empty slot"}
    </div>
  ),

  // Real page regions (phase 4). Each file lives in src/mods/ and takes its
  // data from the layout block's content.props.
  "side-nav": lazyMod(() => import("../../mods/side-nav.mod")),
  "session-header": lazyMod(() => import("../../mods/session-header.mod")),
  "session-avatar": lazyMod(() => import("../../mods/session-avatar.mod")),
  "context-bar": lazyMod(() => import("../../mods/context-bar.mod")),
  composer: lazyMod(() => import("../../mods/composer.mod")),
  "session-switcher": lazyMod(() => import("../../mods/session-switcher.mod")),
  statusbar: lazyMod(() => import("../../mods/statusbar.mod")),
  "session-card": lazyMod(() => import("../../mods/session-card.mod")),
  "sessions-list": lazyMod(() => import("../../mods/sessions-list.mod")),
};

/**
 * A mod from a dynamic import, loaded on first render and cached after.
 * The build splits .client imports into on-demand chunks the same way; here
 * the import is static in the MODS table, so bundlers can still see it.
 */
function lazyMod(load: () => Promise<{ default: React.ComponentType<{ props: Record<string, unknown> }> }>): ModComponent {
  let Cached: React.ComponentType<{ props: Record<string, unknown> }> | undefined;
  return function LazyMod({ props }) {
    const [Loaded, setLoaded] = React.useState<React.ComponentType<{ props: Record<string, unknown> }> | undefined>(() => Cached);
    React.useEffect(() => {
      if (Cached) return;
      let live = true;
      load().then((m) => {
        Cached = m.default;
        if (live) setLoaded(() => m.default);
      });
      return () => {
        live = false;
      };
    }, []);
    return Loaded ? <Loaded props={props} /> : null;
  };
}

export function getMod(name: string): ModComponent | undefined {
  return MODS[name];
}

export function modNames(): string[] {
  return Object.keys(MODS).sort();
}

/** Per-mod failure state: written when a mod throws, cleared on a successful render. */
export interface ModError {
  mod: string;
  blockId: string;
  message: string;
}

interface ModBoundaryProps extends ModProps {
  mod: string;
  children: React.ReactNode;
  /** Called with null when the block recovers, the error otherwise. */
  onError?: (error: ModError | null) => void;
}

interface ModBoundaryState {
  error: string | null;
  /** A new error after the card is shown retries instead of staying stuck. */
  retryKey: number;
}

/**
 * Error isolation for one block (Q4): a mod that throws stops only that cell.
 * The rest of the layout renders, the cell shows an error card, and the error
 * is reported to the status bar through onError.
 */
export class ModErrorBoundary extends React.Component<ModBoundaryProps, ModBoundaryState> {
  state: ModBoundaryState = { error: null, retryKey: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ModBoundaryState> | null {
    // Re-thrown on every render while the boundary is tripped: keep the card.
    const message = error instanceof Error ? error.message : String(error);
    return { error: message };
  }

  componentDidCatch(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.props.onError?.({ mod: this.props.mod, blockId: this.props.blockId, message });
  }

  componentDidUpdate(prev: ModBoundaryProps): void {
    // A different mod in the same slot is a new cell: clear the old error.
    if (prev.mod !== this.props.mod && this.state.error !== null) {
      this.setState({ error: null });
      this.props.onError?.(null);
    }
  }

  private retry = () => {
    this.setState((s) => ({ error: null, retryKey: s.retryKey + 1 }));
    this.props.onError?.(null);
  };

  render(): React.ReactNode {
    if (this.state.error !== null) {
      return (
        <div
          role="alert"
          data-mod-error={this.props.mod}
          className="text-text-muted m-2 rounded-lg border border-dashed border-border p-3 text-xs"
        >
          <p className="text-text-primary font-semibold">
            {this.props.mod} failed to render
          </p>
          <p className="mt-1 font-code break-words">{this.state.error}</p>
          <button
            type="button"
            onClick={this.retry}
            className="border-border hover:bg-border/30 mt-2 min-h-8 cursor-pointer rounded-md border px-2 text-xs"
          >
            Retry
          </button>
        </div>
      );
    }
    return <React.Fragment key={this.state.retryKey}>{this.props.children}</React.Fragment>;
  }
}

/**
 * Render one registered mod inside its error boundary. An unknown mod name is
 * itself an error card (a layout can name a mod that was never registered),
 * without tripping the boundary - the layout stays valid, that cell just says so.
 */
export function ModHost({
  mod,
  blockId,
  props,
  onError,
}: ModProps & { mod: string; onError?: (error: ModError | null) => void }) {
  const Component = getMod(mod);
  if (!Component) {
    return (
      <div
        role="alert"
        data-mod-error={mod}
        className="text-text-muted m-2 rounded-lg border border-dashed border-border p-3 text-xs"
      >
        Unknown mod <code className="font-code text-text-primary">{mod}</code>
        {modNames().length > 0 && <> · available: {modNames().join(", ")}</>}
      </div>
    );
  }
  return (
    <ModErrorBoundary mod={mod} blockId={blockId} props={props} onError={onError}>
      <Component props={props} blockId={blockId} />
    </ModErrorBoundary>
  );
}
