import { createContext, useContext } from "react";

/**
 * The pathname of the page AppShell is showing (Phase 21). AppShell provides
 * it, so a server page can drop <NavLinks /> into its own column without
 * knowing its path. A leaf module, so no .client.tsx imports another.
 *
 * The default is "" (no section active): a component rendered outside
 * AppShell (a unit test, a preview) still renders, just with nothing marked.
 */
export const ShellPathContext = createContext<string>("");

export const useShellPath = () => useContext(ShellPathContext);
