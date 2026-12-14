import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AjaxPage,
  ajaxDispatch,
  fetchTransport,
  interceptLinks,
  registerHistory,
} from "organism-react-ajax";
import SideNav from "./side-nav";

/**
 * Client-side navigation for every page with a client bundle, built on
 * organism-react-ajax (AjaxPage + interceptLinks + registerHistory).
 *
 * The server renders `<AppShell>` around the page and the browser hydrates the
 * same tree. A click on an in-app link (or Back/Forward) fetches the target
 * page's `loadData` props as JSON (`Accept: application/json`, see
 * runner/server.ts), imports that route's bundle if it is not loaded yet, and
 * swaps the page in place: no HTML reload, no script re-download, no
 * re-hydration. Anything the shell cannot render falls back to a normal
 * page load.
 */

/** What the server answers for a page URL requested as JSON. */
export interface PageJson {
  themePath?: string | null;
  /** The route's client entry script (absent for server-only pages). */
  entry?: string | null;
  props?: Record<string, unknown> | null;
  title?: string;
  /** Path + search of the page, used as the remount key. */
  currentLocation?: string;
}

interface AppShellProps {
  /** Route key (client-manifest dir, e.g. "my/session/[name]"). */
  themePath: string;
  Component: React.ComponentType<any>;
  props?: Record<string, unknown> | null;
  /** Path + search of the first page (server render + hydration). */
  location?: string;
}

/** Links the shell takes over: app pages only, never API, assets or auth. */
export function isShellPath(pathname: string): boolean {
  return pathname.startsWith("/my/") && !pathname.startsWith("/my/api/");
}

/**
 * True while AppShell draws the navigation rail itself. Layout blocks that
 * also declare a side-nav (the engine owns the shell one day) render nothing
 * then, so the rail is never drawn twice - and the flag is identical on the
 * server and in the browser, so hydration stays in sync.
 */
export const ShellNavContext = React.createContext(false);

const pathOf = (href: string): string => {
  try {
    const u = new URL(href, window.location.href);
    return u.pathname + u.search;
  } catch {
    return href;
  }
};

export interface NavigateOptions {
  /**
   * Leave the next page's scroll position alone instead of resetting it to the
   * top (a session switch restores the transcript's bottom on mount). Set only
   * when the swap is actually sent: asking for the page already shown is a
   * no-op and must not leave the intent behind for an unrelated navigation.
   */
  restoreToBottom?: boolean;
}

/** Last mounted shell's navigate, so code paths outside links can use it. */
let activeNavigate: ((href: string, options?: NavigateOptions) => void) | null = null;

/** Navigate in place when a shell is mounted, else load the page. */
export function navigateTo(href: string, options?: NavigateOptions): void {
  if (activeNavigate) activeNavigate(href, options);
  else window.location.assign(href);
}

export default function AppShell({ themePath, Component, props, location }: AppShellProps) {
  const themesRef = useRef<Record<string, React.ComponentType<any>>>({ [themePath]: Component });
  const [page, setPage] = useState<{ themePath: string; props: Record<string, unknown>; key: string }>(() => ({
    themePath,
    props: props ?? {},
    key: location ?? "",
  }));
  const pageRef = useRef(page);
  pageRef.current = page;
  // Per-swap scroll choice: set by the navigation that triggers the fetch and
  // read once by show(). Kept out of the page props so the intent cannot leak
  // into a later, unrelated swap.
  const restoreBottomRef = useRef(false);

  /** Ajax callback for page JSON: swap the page, or fall back to a full load. */
  const callback = useCallback((json: PageJson, _text: string, response?: { ok?: boolean }) => {
    // The store also calls back while bookkeeping a urlChange (no response).
    if (!response) return;
    const reload = () => window.location.reload();
    if (!response.ok || !json || typeof json.themePath !== "string" || !json.themePath) return reload();
    const nextTheme = json.themePath;
    const show = (Comp: React.ComponentType<any>) => {
      themesRef.current[nextTheme] = Comp;
      if (json.title) document.title = json.title;
      // A page that asked to start at the bottom does its own scroll on mount;
      // jumping to the top here first would flash the top and fight it.
      const restoreBottom = restoreBottomRef.current;
      restoreBottomRef.current = false;
      if (!restoreBottom) window.scrollTo(0, 0);
      setPage({
        themePath: nextTheme,
        props: json.props ?? {},
        key: json.currentLocation ?? pathOf(window.location.href),
      });
    };
    const known = themesRef.current[nextTheme];
    if (known) return show(known);
    // Defense in depth: never import a script from another origin.
    if (!json.entry || new URL(json.entry, window.location.href).origin !== window.location.origin) return reload();
    // The route bundle's own wrapper skips hydration: #root is already hydrated.
    import(/* @vite-ignore */ json.entry).then(
      (mod: { default?: React.ComponentType<any> }) => (mod?.default ? show(mod.default) : reload()),
      reload,
    );
  }, []);

  useEffect(() => {
    const go = (href: string, options?: NavigateOptions) => {
      const url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin || !isShellPath(url.pathname)) {
        window.location.assign(url.href);
        return;
      }
      // Already on this page: navigating again would refetch the same props,
      // keep the same remount key (so the page never re-runs its mount
      // effects) and then scroll to top in the callback. Switching to the
      // session you are already on must be a no-op instead.
      if (pathOf(url.href) === pageRef.current.key) return;
      // Only a swap that is actually sent may arm the intent: arming it above
      // the no-op return would leave it pending for the next unrelated page.
      restoreBottomRef.current = !!options?.restoreToBottom;
      ajaxDispatch("ajaxGet", { url: url.href, updateUrl: true, scrollBack: false });
    };
    ajaxDispatch({
      transport: fetchTransport,
      // Back/Forward: refetch only when path or query changed (not hash-only).
      onUrlChange: (url: string) => {
        if (pathOf(url) === pageRef.current.key) return;
        ajaxDispatch("ajaxGet", { url, scrollBack: false });
      },
    });
    const offHistory = registerHistory(window);
    const offLinks = interceptLinks({
      win: window,
      match: (url: URL) => isShellPath(url.pathname),
      params: { scrollBack: false },
    });
    activeNavigate = go;
    return () => {
      offLinks();
      offHistory();
      if (activeNavigate === go) activeNavigate = null;
    };
  }, []);

  // The nav comes after the page, not before: AjaxPage opens with a Suspense
  // boundary, and #root's first content must stay its marker so the browser
  // hydrates the same shell tree the server streamed. The rail is
  // position: fixed, so its place in the DOM does not affect layout.
  return (
    <>
      <ShellNavContext.Provider value={true}>
      <AjaxPage
        themes={themesRef.current}
        themePath={page.themePath}
        themeProps={page.props}
        themeKey={page.key}
        callback={callback}
      />
      <SideNav pathname={pathOf(page.key) || "/"} />
      </ShellNavContext.Provider>
    </>
  );
}
