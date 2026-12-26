/**
 * Which client build a loaded module belongs to (S3c). A leaf module: the
 * generated hydrate module (tools/build-client.ts) and AppShell both import
 * it, so within one build they share this instance, and it lands in the
 * build's shared chunk next to React and AppShell.
 *
 * A rebuild while a page is open gives that chunk a new hashed file name. A
 * route bundle the shell then imports for in-app navigation loads the NEW
 * chunk: a second copy of React, AppShell and this module, with state of its
 * own. Mixing it into the running tree is unsafe (another React's hooks), and
 * its wrapper used to hydrate #root a second time, against the DOM of the
 * page being left, with window.location already pushed to the new page.
 */

/** One object per loaded copy of this module, so per build. */
export const SHELL_BUILD: object = Object.freeze({});

/**
 * Marks a root element as hydrated. A registered symbol, stored on the
 * element itself: every copy of this module, from any build, sees it, where
 * module state (the old WeakSet) is invisible to the next build's copy.
 */
const HYDRATED_BY = Symbol.for("use-code-cli.hydrated-by");

/** True once, for the first hydration of `root` by any build; false after. */
export function claimRoot(root: object): boolean {
  if ((root as Record<symbol, unknown>)[HYDRATED_BY]) return false;
  Object.defineProperty(root, HYDRATED_BY, { value: SHELL_BUILD, configurable: true });
  return true;
}

/** Whether a route module (its wrapper's `__shellBuild__`) is from this build. */
export function isSameBuild(mod: { __shellBuild__?: unknown } | null | undefined): boolean {
  return !!mod && mod.__shellBuild__ === SHELL_BUILD;
}
