import { bindingMatches, loadKeys, type KeyBinding } from "./keys";
import { getUiCommand, type UiCommandContext } from "./ui-commands";

/**
 * Keyboard handling for the interface.
 *
 * The escape hatch is first and unconditional: Ctrl+Alt+Shift+Esc always
 * returns to the built-in default layout. It is hardcoded here and keys.json
 * is never consulted for it (plan §4) - no file can rebind or shadow it.
 *
 * Everything else comes from keys.json, and a binding only runs a command
 * that exists in the command table (ui-commands.ts). An unknown command name
 * is ignored, never evaluated.
 */

export const ESCAPE_HATCH: Readonly<Required<Pick<KeyBinding, "key" | "ctrl" | "alt" | "shift">>> = {
  key: "escape",
  ctrl: true,
  alt: true,
  shift: true,
};

/** True when this event is the escape hatch (Ctrl+Alt+Shift+Esc, no meta). */
export function isEscapeHatch(event: {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}): boolean {
  return bindingMatches({ ...ESCAPE_HATCH, command: "layout.reset" }, event) && !event.metaKey;
}

export interface KeyDispatchContext extends UiCommandContext {
  /** Called when the escape hatch fires (defaults to the layout.reset command). */
  onEscapeHatch?: () => void;
  /** Where custom bindings come from (defaults to loadKeys()). */
  bindings?: KeyBinding[];
}

export interface KeyDispatchResult {
  /** What ran: the escape hatch, or the bound command's name. */
  ran: "escape-hatch" | string;
}

/**
 * Handle one keydown. Returns null when nothing matched (the event is not
 * ours). Never throws on bad data: an unknown command is a miss.
 */
export function dispatchKey(
  event: {
    key: string;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  },
  ctx: KeyDispatchContext = {},
): KeyDispatchResult | null {
  if (isEscapeHatch(event)) {
    event.preventDefault?.();
    event.stopPropagation?.();
    if (ctx.onEscapeHatch) ctx.onEscapeHatch();
    else getUiCommand("layout.reset")?.run(ctx);
    return { ran: "escape-hatch" };
  }
  const bindings = ctx.bindings ?? loadKeys().keys.bindings;
  for (const binding of bindings) {
    if (!bindingMatches(binding, event)) continue;
    const command = getUiCommand(binding.command);
    // Unknown command: the binding is inert. It is a name, so there is
    // nothing else it could run.
    if (!command) continue;
    event.preventDefault?.();
    event.stopPropagation?.();
    command.run(ctx);
    return { ran: command.name };
  }
  return null;
}

/** Attach the dispatcher to a document; returns the unsubscribe function. */
export function installKeyBindings(doc: Document, ctx: KeyDispatchContext = {}): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    dispatchKey(event, ctx);
  };
  doc.addEventListener("keydown", onKeyDown);
  return () => doc.removeEventListener("keydown", onKeyDown);
}
