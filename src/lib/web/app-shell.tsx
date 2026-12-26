import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AjaxPage,
  ajaxDispatch,
  fetchTransport,
  interceptLinks,
  isPlainClick,
  registerHistory,
} from "organism-react-ajax";
import { NavLinks } from "./nav-links";
import { ShellPathContext } from "./shell-path";
import { isSameBuild } from "./shell-build";
import { SideBarColumn } from "../../web/my/addon/SideBarColumn";
import { HIDDEN_TOGGLE_STYLE, SIDEBAR_TOGGLE_ID, isSidebarCollapsed, writeSidebarCookie } from "./sidebar-state";
import { markReturn, peekRestore, recordNavigation } from "./return-point";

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
  /**
   * The sidebar's collapse state from the request's cookie (server.ts). The
   * browser's hydration call passes none, so AppShell reads document.cookie
   * with the same parser: both render the same `checked` (Phase 21 §4).
   */
  sidebarCollapsed?: boolean;
}

/** Links the shell takes over: app pages only, never API, assets or auth. */
export function isShellPath(pathname: string): boolean {
  return pathname.startsWith("/my/") && !pathname.startsWith("/my/api/");
}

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

export default function AppShell({ themePath, Component, props, location, sidebarCollapsed }: AppShellProps) {
  const [initialCollapsed] = useState(
    () => sidebarCollapsed ?? (typeof document !== "undefined" && isSidebarCollapsed(document.cookie)),
  );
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
  // A return's scroll, applied once the page it belongs to has committed:
  // scrolling while the old page is still in the DOM clamps to its height.
  const pendingScrollRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const y = pendingScrollRef.current;
    pendingScrollRef.current = null;
    if (y !== null) window.scrollTo(0, y);
  }, [page.key]);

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
      const key = json.currentLocation ?? pathOf(window.location.href);
      // A return (Back/Forward, a crumb, the Back chip) goes back to where
      // the page was left instead of the top; the page refines it once its
      // data renders (the session page lands its transcript bottom instead).
      const back = restoreBottom ? null : peekRestore(key);
      if (!restoreBottom) window.scrollTo(0, 0);
      pendingScrollRef.current = back && back.scrollY > 0 ? back.scrollY : null;
      setPage({
        themePath: nextTheme,
        props: json.props ?? {},
        key,
      });
    };
    const known = themesRef.current[nextTheme];
    if (known) return show(known);
    // Defense in depth: never import a script from another origin.
    if (!json.entry || new URL(json.entry, window.location.href).origin !== window.location.origin) return reload();
    // The route bundle's own wrapper skips hydration: #root is already hydrated.
    // A bundle of another build (the dist was rebuilt while this page was
    // open) brings its own React and shell: never mix it into this tree, load
    // the page instead. Its URL is already pushed, so the reload lands on it.
    import(/* @vite-ignore */ json.entry).then(
      (mod: { default?: React.ComponentType<any>; __shellBuild__?: unknown }) =>
        mod?.default && isSameBuild(mod) ? show(mod.default) : reload(),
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
      // The way back: where the target was entered from, plus a
      // snapshot of the page being left. Only for a swap that is sent.
      recordNavigation(pageRef.current.key, pathOf(url.href));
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
        // A back move: the page it lands on restores its snapshot.
        markReturn(pathOf(url));
        ajaxDispatch("ajaxGet", { url, scrollBack: false });
      },
    });
    const offHistory = registerHistory(window);
    // Records a shell link click before interceptLinks takes it over: added
    // first on the same node, so it runs first, after any React handler has
    // had its say (a cancelled click navigates nowhere and records nothing).
    // Same tests as interceptLinks: plain click, same origin, shell path.
    const onLinkClick = (e: MouseEvent) => {
      const start = e.target as Element | null;
      const anchor = start?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor || !isPlainClick(e, anchor) || anchor.hasAttribute("data-no-ajax")) return;
      let url: URL;
      try {
        url = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin || !isShellPath(url.pathname)) return;
      const to = pathOf(url.href);
      if (to === pageRef.current.key) return;
      recordNavigation(pageRef.current.key, to);
    };
    document.addEventListener("click", onLinkClick);
    const offLinks = interceptLinks({
      win: window,
      match: (url: URL) => isShellPath(url.pathname),
      params: { scrollBack: false },
    });
    activeNavigate = go;
    return () => {
      offLinks();
      document.removeEventListener("click", onLinkClick);
      offHistory();
      if (activeNavigate === go) activeNavigate = null;
    };
  }, []);

  // The nav comes after the page, not before: AjaxPage opens with a Suspense
  // boundary, and #root's first content must stay its marker so the browser
  // hydrates the same shell tree the server streamed. Its place in the DOM
  // does not affect layout: it is position: fixed from lg up, and index.css
  // orders it above the page on phones.
  return (
    // The bare pathname: page.key keeps the search, and "/my/schedule?x=1"
    // must still mark Schedule.
    <ShellPathContext.Provider value={(pathOf(page.key) || "/").split("?")[0] || "/"}>
      <AjaxPage
        themes={themesRef.current}
        themePath={page.themePath}
        themeProps={page.props}
        themeKey={page.key}
        callback={callback}
      />
      {/* The one collapse state for every left column (Phase 21, Decision 1):
          both columns' toggles are labels for it, and it outlives page swaps. */}
      <input
        id={SIDEBAR_TOGGLE_ID}
        type="checkbox"
        className="sr-only"
        style={HIDDEN_TOGGLE_STYLE}
        tabIndex={-1}
        aria-label="Collapse sidebar"
        defaultChecked={initialCollapsed}
        onChange={(event) => writeSidebarCookie(event.currentTarget.checked)}
      />
      <SideBarColumn variant="default">
        <NavLinks />
      </SideBarColumn>
    </ShellPathContext.Provider>
  );
}
