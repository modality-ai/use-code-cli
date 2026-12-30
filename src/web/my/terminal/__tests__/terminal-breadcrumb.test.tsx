import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import { renderToString } from "react-dom/server";
import { terminalCrumbs, terminalLabel, terminalLocation } from "../terminal-breadcrumb";
import TerminalApp from "../[jobId]/TerminalApp.client";
import { loadData } from "../[jobId]/page";
import { pageLocation } from "../../../../runner/server";
import { originOf, recordNavigation, resetReturnPointForTests } from "../../../../lib/web/return-point";
import { named } from "../../../../lib/__tests__/named-cases";

const OWNER = { name: "use-code-cli-1225-1639-long-session-name", sessionId: "13d69a34-1603" };

describe("terminalCrumbs", () => {
  it("the trail and the label name the owner when there is one", async () => {
    await named("owner trail: Home · Sessions · owner (truncated, links to its chat) · Terminal", async () => {
      expect(terminalCrumbs(OWNER)).toEqual([
        { label: "Home", href: "/" },
        { label: "Sessions", href: "/my/sessions" },
        { label: OWNER.name, href: "/my/session/13d69a34-1603", truncate: true },
        { label: "Terminal" },
      ]);
    });
    await named("no owner: Home · Sessions · Terminal", async () => {
      expect(terminalCrumbs(null).map((i) => i.label)).toEqual(["Home", "Sessions", "Terminal"]);
      expect(terminalCrumbs(undefined).map((i) => i.label)).toEqual(["Home", "Sessions", "Terminal"]);
    });
    await named("names the owner when there is one", async () => {
      expect(terminalLabel(OWNER)).toBe(`Terminal · ${OWNER.name}`);
      expect(terminalLabel(null)).toBe("Terminal");
    });
  });
});

describe("terminalLocation: the app shell's key", () => {
  it("the page's own path and query, --r stripped", async () => {
    await named("matches runner/server.ts pageLocation, --r stripped, encoding kept", async () => {
      for (const href of [
        "http://localhost:3000/my/terminal/pty-1-1",
        "http://localhost:3000/my/terminal/pty-1-1?x=a%20b",
        "http://localhost:3000/my/terminal/pty-1-1?--r=123",
        "http://localhost:3000/my/terminal/pty-1-1?x=a%20b&--r=9",
      ]) {
        expect(terminalLocation(href, "pty-1-1")).toBe(pageLocation(href));
      }
    });
    await named("falls back to the job's path without a request", async () => {
      expect(terminalLocation(undefined, "pty-1-7")).toBe("/my/terminal/pty-1-7");
    });
    await named("loadData passes it to the page", async () => {
      const data = await loadData(
        { params: { jobId: "pty-1-7" }, request: new Request("http://localhost:3000/my/terminal/pty-1-7?--r=5") },
        { loadOwner: async () => null, isJobId: async () => true },
      );
      expect(data).toEqual({ jobId: "pty-1-7", owner: null, location: "/my/terminal/pty-1-7" });
    });
  });
});

describe("TerminalApp breadcrumb (server render)", () => {
  it("links the owner's chat when there is one; Terminal is current", async () => {
    await named("owner trail: owner link to /my/session/<id>, name truncated with the full name kept, Terminal is current", async () => {
      const html = renderToString(<TerminalApp jobId="pty-1-16954" owner={OWNER} location="/my/terminal/pty-1-16954" />);
      expect(html).toContain('aria-label="Breadcrumb"');
      expect(html).toContain('href="/my/session/13d69a34-1603"');
      expect(html).toContain(`title="${OWNER.name}"`);
      expect(html).toContain(`<span class="sr-only">${OWNER.name}</span>`);
      expect(html).toMatch(/aria-current="page"[^>]*>Terminal</);
      // returnFor turns on the way-back layout (44px row, one-row mobile view).
      expect(html).toContain("min-h-11");
      // The breadcrumb sits above the measured terminal box.
      expect(html.indexOf('aria-label="Breadcrumb"')).toBeLessThan(html.indexOf('id="terminal-host"'));
    });
    await named("no owner: Home · Sessions · Terminal, no session link", async () => {
      const html = renderToString(<TerminalApp jobId="pty-1-1" owner={null} />);
      expect(html).toContain('href="/my/sessions"');
      expect(html).not.toContain('href="/my/session/');
      expect(html).toMatch(/aria-current="page"[^>]*>Terminal</);
    });
  });
});

describe("TerminalApp registers its label for the way back", () => {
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
  });
  afterEach(() => {
    cleanIt({ withoutJsdom: true });
    if (saved) Object.defineProperty(g, "sessionStorage", saved);
    else delete g.sessionStorage;
    resetReturnPointForTests();
  });

  it("a page entered from the terminal gets 'Terminal · <owner>' as its Back label", async () => {
    resetReturnPointForTests();
    render(<TerminalApp jobId="pty-1-16954" owner={OWNER} location="/my/terminal/pty-1-16954?tab=x" />);
    await waitFor(() => {
      recordNavigation("/my/terminal/pty-1-16954?tab=x", "/my/sessions");
      expect(originOf("/my/sessions")?.label).toBe(`Terminal · ${OWNER.name}`);
    });
  });
});

describe("TerminalApp hydrates its own server render", () => {
  it("no hydration mismatch, with and without an owner", async () => {
    const { hydrateRoot } = await import("react-dom/client");
    const { act } = await import("react");
    for (const owner of [OWNER, null]) {
      const el = <TerminalApp jobId="pty-1-16954" owner={owner} location="/my/terminal/pty-1-16954" />;
      const container = document.createElement("div");
      container.innerHTML = renderToString(el);
      document.body.appendChild(container);
      const errors: unknown[] = [];
      let root: { unmount(): void } | undefined;
      await act(async () => {
        root = hydrateRoot(container, el, { onRecoverableError: (e) => errors.push(e) });
      });
      expect(errors).toEqual([]);
      await act(async () => root?.unmount());
      container.remove();
    }
  });
});
