/**
 * Tests only: put an in-memory sessionStorage on globalThis (never touch the
 * real one) and return a restore that puts the original back by descriptor.
 */
export function installFakeSessionStorage(): { data: Map<string, string>; restore: () => void } {
  const g = globalThis as any;
  const saved = Object.getOwnPropertyDescriptor(g, "sessionStorage");
  const data = new Map<string, string>();
  Object.defineProperty(g, "sessionStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
      setItem: (k: string, v: string) => void data.set(k, String(v)),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
    },
  });
  return {
    data,
    restore: () => {
      if (saved) Object.defineProperty(g, "sessionStorage", saved);
      else delete g.sessionStorage;
    },
  };
}

/**
 * Tests only: put the DOM's URL on `href` and return a restore to the previous
 * one. Way-back keys come from the location, so a case pins it instead of
 * inheriting whatever an earlier file left behind.
 */
export function pinUrl(href: string): () => void {
  const win = (globalThis as any).window;
  const set = win?.happyDOM?.setURL?.bind(win.happyDOM) as ((u: string) => void) | undefined;
  if (!set) return () => {};
  const previous = String(win.location?.href ?? "about:blank");
  set(href);
  return () => set(previous);
}
