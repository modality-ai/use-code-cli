import { describe, expect, it } from "bun:test";
import { revealScrollLeft, isSidebarCollapsed, writeSidebarCookie } from "../sidebar-state";
import { inTurn } from "../../__tests__/named-cases";

describe("isSidebarCollapsed", () => {
  it("isSidebarCollapsed", () => inTurn({
    "no header → open": () => {
      expect(isSidebarCollapsed(undefined)).toBe(false);
      expect(isSidebarCollapsed(null)).toBe(false);
      expect(isSidebarCollapsed("")).toBe(false);
    },
    "only other cookies → open": () => {
      expect(isSidebarCollapsed("ucc_auth=abc; theme=dark")).toBe(false);
      // A look-alike name is not the cookie.
      expect(isSidebarCollapsed("x-ucc-sidebar=collapsed; ucc-sidebarx=collapsed")).toBe(false);
    },
    "ucc-sidebar=collapsed in the middle of the header → collapsed": () => {
      expect(isSidebarCollapsed("a=1; ucc-sidebar=collapsed; b=2")).toBe(true);
      expect(isSidebarCollapsed("ucc-sidebar=collapsed")).toBe(true);
      expect(isSidebarCollapsed("a=1;ucc-sidebar=collapsed")).toBe(true);
    },
    "ucc-sidebar=open (or any other value, or empty) → open": () => {
      expect(isSidebarCollapsed("a=1; ucc-sidebar=open; b=2")).toBe(false);
      expect(isSidebarCollapsed("ucc-sidebar=")).toBe(false);
      expect(isSidebarCollapsed("ucc-sidebar=Collapsed")).toBe(false);
    },
  }));
});

describe("writeSidebarCookie (stubbed document.cookie)", () => {
  const stubDoc = () => {
    const writes: string[] = [];
    const doc = {} as Pick<Document, "cookie">;
    Object.defineProperty(doc, "cookie", {
      get: () => writes.at(-1) ?? "",
      set: (v: string) => void writes.push(v),
    });
    return { doc, writes };
  };

  it("writeSidebarCookie", () => inTurn({
    "collapse writes a one-year, site-wide, Lax cookie (not HttpOnly, not Secure)": () => {
      const { doc, writes } = stubDoc();
      writeSidebarCookie(true, doc);
      expect(writes).toEqual(["ucc-sidebar=collapsed; Path=/; Max-Age=31536000; SameSite=Lax"]);
    },
    "reopen clears it with Max-Age=0": () => {
      const { doc, writes } = stubDoc();
      writeSidebarCookie(false, doc);
      expect(writes).toEqual(["ucc-sidebar=; Path=/; Max-Age=0; SameSite=Lax"]);
    },
    "what it writes reads back through isSidebarCollapsed": () => {
      const { doc } = stubDoc();
      writeSidebarCookie(true, doc);
      expect(isSidebarCollapsed(doc.cookie.split(";")[0])).toBe(true);
      writeSidebarCookie(false, doc);
      expect(isSidebarCollapsed(doc.cookie.split(";")[0])).toBe(false);
    },
    "defaults to globalThis.document and is a no-op without one": () => {
      const g = globalThis as { document?: unknown };
      const had = Object.prototype.hasOwnProperty.call(g, "document");
      const saved = Object.getOwnPropertyDescriptor(g, "document");
      const { doc, writes } = stubDoc();
      try {
        Object.defineProperty(g, "document", { value: doc, configurable: true, writable: true });
        writeSidebarCookie(true);
        expect(writes).toHaveLength(1);
        Object.defineProperty(g, "document", { value: undefined, configurable: true, writable: true });
        expect(() => writeSidebarCookie(true)).not.toThrow();
      } finally {
        if (had && saved) Object.defineProperty(g, "document", saved);
        else delete g.document;
      }
    },
  }));
});

describe("revealScrollLeft (D1/T16: reveal the current link, don't centre it)", () => {
  // 7 links of 100px in a 345px row: content 700px, scroll range 0..355; margin 24.
  it("revealScrollLeft", () => inTurn({
    "leaves the row alone when the link is already fully visible, clear of the fade": () => {
      expect(revealScrollLeft(200, 100, 345, 700, 0)).toBe(0); // Schedule on a fresh load (300 + 24 <= 345)
      expect(revealScrollLeft(400, 100, 345, 700, 355)).toBe(355); // Uploads while scrolled to the end
    },
    "scrolls just enough to reveal a link past the end, with the margin": () => {
      expect(revealScrollLeft(300, 100, 345, 700, 0)).toBe(79); // 400 + 24 - 345
    },
    "scrolls just enough to reveal a link before the start, with the margin": () => {
      expect(revealScrollLeft(300, 100, 345, 700, 355)).toBe(276); // 300 - 24
    },
    "a link inside the margin counts as hidden under the fade": () => {
      expect(revealScrollLeft(230, 100, 345, 700, 0)).toBe(9); // its right edge 330 is within 24 of 345
    },
    "clamps at both ends: the first link stays at 0, the last ends at the row end": () => {
      expect(revealScrollLeft(0, 100, 345, 700, 200)).toBe(0);
      expect(revealScrollLeft(600, 100, 345, 700, 0)).toBe(355);
    },
    "a row that fits never scrolls; a custom margin is honoured": () => {
      expect(revealScrollLeft(200, 100, 700, 700, 0)).toBe(0);
      expect(revealScrollLeft(300, 100, 345, 700, 0, 0)).toBe(55); // 400 - 345
    },
  }));
});
