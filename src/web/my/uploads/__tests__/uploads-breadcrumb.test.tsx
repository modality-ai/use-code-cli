import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import { herePath, originOf, recordNavigation, resetReturnPointForTests } from "../../../../lib/web/return-point";
import ChatInput from "../../session/[name]/ChatInput.client";
import { MessageImage } from "../../session/[name]/MessageRow";
import UploadsApp, { UPLOADS_CRUMBS, UPLOADS_LABEL } from "../UploadsApp.client";
import { named } from "../../../../lib/__tests__/named-cases";

// In-memory sessionStorage (never the real one), as return-point's own tests do.
const g = globalThis as any;
let saved: PropertyDescriptor | undefined;
beforeEach(() => {
  saved = Object.getOwnPropertyDescriptor(g, "sessionStorage");
  const data = new Map<string, string>();
  const fake = {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  };
  Object.defineProperty(g, "sessionStorage", { configurable: true, writable: true, value: fake });
  resetReturnPointForTests();
});
afterEach(() => {
  cleanIt({ withoutJsdom: true });
  if (saved) Object.defineProperty(g, "sessionStorage", saved);
  else delete g.sessionStorage;
  resetReturnPointForTests();
});

const mount = async () => {
  let result!: ReturnType<typeof render>;
  await act(() => {
    result = render(<UploadsApp />);
  });
  return result;
};
const nav = (c: HTMLElement) => c.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
/** Visible words only: the separator and the phone's back chevron are decoration. */
const words = (el: Element | null) => (el?.textContent ?? "").replace(/[\/‹]/g, "").trim();

describe("/my/uploads breadcrumb (Phase 20 §2)", () => {
  it("Home · Uploads, its label for the way back, and the way back itself", async () => {
    await named("trail: Home · Uploads, the current item is the h1", async () => {
      expect(UPLOADS_CRUMBS).toEqual([{ label: "Home", href: "/" }, { label: "Uploads" }]);
      const { container } = await mount();
      const n = nav(container);
      expect([...n.querySelectorAll("li")].map(words)).toEqual(["Home", "Uploads"]);
      expect(words(n.querySelector('a[href="/"]'))).toBe("Home");
      const current = n.querySelector('[aria-current="page"]')!;
      expect(current.tagName).toBe("H1");
      expect(current.textContent).toBe("Uploads");
    });
    (cleanIt({ withoutJsdom: true }), resetReturnPointForTests());
    await named("passes returnFor: the way-back layout (44px row) is on", async () => {
      const { container } = await mount();
      expect(nav(container).className).toContain("min-h-11");
    });
    (cleanIt({ withoutJsdom: true }), resetReturnPointForTests());
    await named("registers \"Uploads\" as its human label for the way back", async () => {
      await mount();
      const here = herePath("/my/uploads");
      await waitFor(() => {
        recordNavigation(here, "/my/elsewhere");
        expect(originOf("/my/elsewhere")?.label).toBe(UPLOADS_LABEL);
      });
      expect(UPLOADS_LABEL).toBe("Uploads");
    });
    (cleanIt({ withoutJsdom: true }), resetReturnPointForTests());
    await named("the way back: from Sessions (outside the trail) shows the Back chip", async () => {
      const here = herePath("/my/uploads");
      recordNavigation("/my/sessions", here);
      const { container } = await mount();
      await waitFor(() => {
        expect(container.querySelector("[data-crumb-chip]")?.getAttribute("href")).toBe("/my/sessions");
      });
    });
  });
});

describe("thumbnails", () => {
  it("each one fits the whole image into its box: no side is cut off", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ success: true, files: [{ name: "wide.png", url: "/my/api/upload-list/wide.png", mtime: 1 }] })) as unknown as typeof fetch;
    try {
      const chatRef = React.createRef<HTMLTextAreaElement>();
      const places: Record<string, [React.ReactElement, box: string[]]> = {
        "uploads page": [<UploadsApp />, ["w-full", "h-40"]],
        "chat input": [<ChatInput sessionId="s1" chatOpen chatRef={chatRef} sending={false} uploadedImage="/u/wide.png" onImageChange={() => {}} onSend={() => {}} />, ["h-12", "w-12"]],
        "sent message": [<MessageImage name="wide.png" />, ["h-12", "w-12"]],
      };
      for (const [name, [element, box]] of Object.entries(places)) await named(name, async () => {
        cleanIt({ withoutJsdom: true });
        const { container } = render(element);
        await waitFor(() => expect(container.querySelector("img")).toBeTruthy());
        expect([...container.querySelector("img")!.classList]).toEqual(expect.arrayContaining(["object-contain", ...box]));
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
