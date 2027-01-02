import { afterEach, describe, expect, it } from "bun:test";
import { act, render, screen, cleanIt } from "reshow-unit";
import TunnelPage from "../page";
import { takeTimersOf } from "../../../../lib/__tests__/own-timers";
import { named } from "../../../../lib/__tests__/named-cases";

afterEach(() => cleanIt({ withoutJsdom: true }));

/** Swallows the page's own 1.5s redirect timers, but keeps them countable. */
const takeRedirectTimers = (scheduled: Set<any>) =>
  takeTimersOf("/TunnelApp.client.tsx", "setTimeout", (real, fn, delay, ...rest) => {
    if (delay !== 1500) return real(fn, delay, ...rest);
    const fakeId = {};
    scheduled.add(fakeId);
    return fakeId;
  });

describe("TunnelPage", () => {
  it("without a tunnel: heading, both buttons, no URL and the warning", async () => {
    await named("renders the heading", async () => {
      await act(() => { render(TunnelPage()); });
      expect(screen().getByText(/Tunnel \(cloudflared\)/i)).toBeTruthy();
    });
    cleanIt({ withoutJsdom: true });
    await named("renders the create & link button", async () => {
      await act(() => { render(TunnelPage()); });
      expect(screen().getByText(/Create & Link tunnel/i)).toBeTruthy();
    });
    cleanIt({ withoutJsdom: true });
    await named("renders the unlink button", async () => {
      await act(() => { render(TunnelPage()); });
      expect(screen().getByText(/Unlink/i)).toBeTruthy();
    });
    cleanIt({ withoutJsdom: true });
    await named("shows placeholder when no url", async () => {
      // Query the URL span directly: the "Last alive" placeholder is also "—",
      // so a bare getByText(/—/) would match two elements.
      let container: any;
      await act(() => {
        const r = render(TunnelPage());
        container = r.container;
      });
      const el = container.querySelector("#tunnel-url");
      expect(el?.textContent).toBe("—");
    });
    cleanIt({ withoutJsdom: true });
    await named("shows the URL-change warning while Create & Link is available", async () => {
      let container: any;
      await act(() => {
        const r = render(TunnelPage());
        container = r.container;
      });
      expect(container.querySelector("#tunnel-btn")?.disabled).toBe(false);
      expect(container.textContent).toMatch(/Creating a new tunnel changes the URL/i);
    });
  });

  it("beside another server: says who has the tunnel and offers no action", async () => {
    const origFetch = globalThis.fetch;
    const notice = "Another use-code-cli server on port 3000 is already running.";
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ success: true, url: null, mode: "quick", notice }) })) as any;
    try {
      let container: any;
      await act(async () => { container = render(TunnelPage()).container; });
      expect(container.querySelector("#tunnel-notice")?.textContent).toBe(notice);
      expect(container.querySelector("#tunnel-btn")).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => { cleanIt({ withoutJsdom: true }); });
    }
  });

  it("with a tunnel: its URL, when it was last alive, and no second Create", async () => {
    await named("shows provided url", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ success: true, url: "https://example.trycloudflare.com" }) })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage({ url: "https://example.trycloudflare.com" } as any));
          container = r.container;
        });
        expect(container.textContent).toMatch(/https:\/\/example.trycloudflare.com/i);
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("shows the fetched lastAliveAt in the Last alive span", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        json: async () => ({ success: true, version: "2026.1", url: "https://live.trycloudflare.com", lastAliveAt: "2026-11-15T02:00:00.000Z" }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        expect(container.querySelector("#tunnel-last-alive")?.textContent).toBe("2026-11-15T02:00:00.000Z");
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("disables Create & Link and hides the creation warning when a URL is present", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, url: "https://existing.trycloudflare.com" }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage({ url: "https://existing.trycloudflare.com" } as any));
          container = r.container;
        });
        expect(container.querySelector("#tunnel-btn")?.disabled).toBe(true);
        expect(container.querySelector("#tunnel-warning")).toBeNull();
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
  });

  it("a 401 poll says so and schedules one redirect, cleared on unmount", async () => {
    await named("shows a redirect-to-sign-in message on a 401 poll, not the cloudflared-not-found text", async () => {
      // A 401 means the session is gone — a broken-looking "cloudflared not
      // found" line would mislead a user who believes they are signed in. The
      // 1.5s redirect timer must not fire inside the test window.
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({ status: 401, json: async () => ({ success: false, error: "unauthorized" }) })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        const statusEl = container.querySelector("#tunnel-status");
        expect(statusEl?.textContent).toBe("Not signed in — redirecting to sign in…");
        expect(statusEl?.textContent).not.toContain("cloudflared not found");
        expect(container.querySelector("#tunnel-url")?.textContent).toBe("—");
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("repeated 401 polls schedule one redirect, not a stack, and reset Last alive to —", async () => {
      // The ref guard keeps every 401 poll from scheduling its own 1.5s
      // redirect: after the second poll (the 2s interval), exactly one timer
      // must be pending. 1500ms callbacks are swallowed so the redirect never
      // navigates the test DOM, but they stay countable.
      const origFetch = globalThis.fetch;
      const origClearTimeout = globalThis.clearTimeout;
      const scheduled = new Set<any>();
      const cleared: any[] = [];
      globalThis.fetch = (async () => ({ status: 401, json: async () => ({ success: false, error: "unauthorized" }) })) as any;
      const restoreSetTimeout = takeRedirectTimers(scheduled);
      globalThis.clearTimeout = ((id: any) => {
        if (scheduled.has(id)) {
          scheduled.delete(id);
          cleared.push(id);
          return;
        }
        return (origClearTimeout as any)(id);
      }) as any;
      try {
        let container: any;
        await act(async () => {
          const r = render(TunnelPage({ pollMs: 50 }));
          container = r.container;
          await new Promise((r) => setTimeout(r, 50)); // first poll
        });
        await act(async () => {}, 120); // second poll at the pollMs interval
        expect(container.querySelector("#tunnel-status")?.textContent).toBe("Not signed in — redirecting to sign in…");
        expect(container.querySelector("#tunnel-last-alive")?.textContent).toBe("—");
        expect([...scheduled.keys()]).toHaveLength(1);
        await act(async () => {
          cleanIt({ withoutJsdom: true }); // unmount inside the redirect window: the pending timer must be cleared
        });
        expect([...scheduled.keys()]).toHaveLength(0);
      } finally {
        globalThis.fetch = origFetch;
        restoreSetTimeout();
        globalThis.clearTimeout = origClearTimeout;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
  });

  it("a successful poll after a 401 cancels the pending redirect", async () => {
    // The session can recover inside the 1.5s redirect window (auth refresh,
    // cookie race): the success path must clear the pending timer instead of
    // sending the just-restored user to the sign-in page.
    const origFetch = globalThis.fetch;
    const origClearTimeout = globalThis.clearTimeout;
    const scheduled = new Set<any>();
    const restoreSetTimeout = takeRedirectTimers(scheduled);
    globalThis.clearTimeout = ((id: any) => {
      if (scheduled.has(id)) {
        scheduled.delete(id);
        return;
      }
      return (origClearTimeout as any)(id);
    }) as any;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      // First poll: 401 (auth gone). Later polls: the session has recovered.
      if (calls === 1) return { status: 401, json: async () => ({ success: false, error: "unauthorized" }) } as any;
      return { status: 200, json: async () => ({ success: true, version: "2026.1", url: "https://live.trycloudflare.com" }) } as any;
    }) as any;
    try {
      let container: any;
      await act(async () => {
        const r = render(TunnelPage({ pollMs: 50 }));
        container = r.container;
        await new Promise((r) => setTimeout(r, 50)); // first poll: 401 schedules the redirect
      });
      expect([...scheduled.keys()]).toHaveLength(1);
      await act(async () => {}, 120); // second poll at the pollMs interval: success cancels it
      expect([...scheduled.keys()]).toHaveLength(0);
      expect(container.querySelector("#tunnel-status")?.textContent).toBe("cloudflared: 2026.1");
    } finally {
      globalThis.fetch = origFetch;
      restoreSetTimeout();
      globalThis.clearTimeout = origClearTimeout;
      await act(async () => { cleanIt({ withoutJsdom: true }); });
    }
  });

  it("named mode shows its own fields and Connect only when it can connect", async () => {
    await named("renders named read-only fields and the env hint when no hostname is configured", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        status: 200,
        json: async () => ({
          success: true,
          mode: "quick",
          hostname: null,
          tunnelName: null,
          tunnelId: null,
          hasCert: false,
          configPath: null,
        }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        expect(container.querySelector("#named-tunnel-section")).toBeTruthy();
        expect(container.querySelector("#named-tunnel-section").nextElementSibling).toBeNull();
        expect(container.querySelector("#named-tunnel-connect")).toBeNull();
        expect(container.querySelector("#named-tunnel-hint")?.textContent).toMatch(/config set namedTunnelHost app\.example\.com/);
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("shows named read-only hostname/tunnel, cert hint, and Connect for configured idle named mode", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        status: 200,
        json: async () => ({
          success: true,
          mode: "named",
          hostname: "app.example.com",
          tunnelName: "ucc-app-example-com",
          tunnelId: null,
          hasCert: false,
          isHostSaved: true,
          savedHostname: "app.example.com",
          configPath: "/tmp/tunnel-3000.yml",
          url: null,
        }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        expect(container.querySelector("#named-tunnel-hostname")?.textContent).toBe("app.example.com");
        expect(container.querySelector("#named-tunnel-name")?.textContent).toBe("ucc-app-example-com");
        expect(container.querySelector("#named-tunnel-cert-hint")?.textContent).toMatch(/cloudflared tunnel login/);
        const saved = container.querySelector("#named-tunnel-hint p");
        expect(saved?.textContent).toContain("Saved hostname: app.example.com");
        expect(saved?.className).toContain("text-accent-collaboration");
        // INFO: cloudflared is installed and the hostname is saved, so signing in is still to do.
        const marks = [...container.querySelectorAll("#named-tunnel-setup > ol > li")].map((li: any) => li.textContent.match(/✓ Done|Next/)?.[0] ?? "");
        expect(marks).toEqual(["✓ Done", "Next", "", "✓ Done", ""]);
        expect(container.querySelector("#named-tunnel-connect")).toBeTruthy();
        expect(container.querySelector("#named-tunnel-unlink")).toBeNull();
        expect(container.querySelector("#tunnel-mode-badge")?.textContent).toBe("None");
        // Named mode never offers the quick "Create & Link" action.
        expect(container.querySelector("#tunnel-btn")).toBeNull();
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("shows Connecting… and hides Connect while a named process is starting", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        status: 200,
        json: async () => ({
          success: true,
          mode: "named",
          hostname: "app.example.com",
          tunnelName: "ucc-app-example-com",
          tunnelId: "tid",
          hasCert: true,
          configPath: "/tmp/tunnel-3000.yml",
          url: null,
          tunnelAlive: true,
        }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        expect(container.querySelector("#named-tunnel-connect")).toBeNull();
        expect(container.querySelector("#named-tunnel-status")?.textContent).toBe("Connecting…");
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
  });

  it("a named error found by polling is shown", async () => {
    await named("surfaces a named launch error reported by status polling", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        status: 200,
        json: async () => ({
          success: true,
          mode: "named",
          hostname: "app.example.com",
          tunnelName: "ucc-app-example-com",
          tunnelId: null,
          hasCert: false,
          configPath: "/tmp/tunnel-3000.yml",
          url: null,
          tunnelError: "named-error: missing-credentials: cert.pem is missing",
        }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        const err = container.querySelector("#named-tunnel-error");
        expect(err).toBeTruthy();
        expect(err.textContent).toMatch(/Tunnel error/);
        expect(err.textContent).toContain("missing-credentials");
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("renders named-error without a Connect button", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        status: 200,
        json: async () => ({
          success: false,
          mode: "named-error",
          hostname: null,
          tunnelName: null,
          tunnelId: null,
          hasCert: false,
          configPath: null,
          tunnelError: "named-error: hostname must not be empty",
        }),
      })) as any;
      try {
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        expect(container.querySelector("#named-tunnel-connect")).toBeNull();
        expect(container.querySelector("#named-tunnel-error")?.textContent).toMatch(/Configuration problem/);
        expect(container.querySelector("#named-tunnel-hint")?.textContent).toMatch(/config set namedTunnelHost/);
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
  });

  it("connects named mode via POST {mode:named} and switches the badge on success", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: any }> = [];
    globalThis.fetch = (async (url: string, init?: any) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("/my/api/tunnel?stream=")) {
        return { status: 200, body: null } as any;
      }
      if (init?.method === "POST") {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            success: true,
            sessionId: "s1",
            url: "https://app.example.com",
            mode: "named",
            hostname: "app.example.com",
            tunnelName: "ucc-app-example-com",
            tunnelId: "tid",
            hasCert: true,
            configPath: "/tmp/tunnel-3000.yml",
          }),
        } as any;
      }
      return {
        status: 200,
        json: async () => ({
          success: true,
          mode: "named",
          hostname: "app.example.com",
          tunnelName: "ucc-app-example-com",
          tunnelId: null,
          hasCert: true,
          configPath: "/tmp/tunnel-3000.yml",
          url: null,
        }),
      } as any;
    }) as any;
    try {
      let container: any;
      await act(() => {
        const r = render(TunnelPage());
        container = r.container;
      }, 50);
      await act(async () => {
        container.querySelector("#named-tunnel-connect").click();
        await new Promise((r) => setTimeout(r, 20));
      });
      const post = calls.find((c) => c.init?.method === "POST");
      expect(post).toBeTruthy();
      expect(JSON.parse(post!.init.body)).toEqual({ mode: "named" });
      expect(container.querySelector("#tunnel-mode-badge")?.textContent).toBe("Named");
      expect(container.querySelector("#tunnel-url")?.textContent).toBe("https://app.example.com");
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => { cleanIt({ withoutJsdom: true }); });
    }
  });

  it("a refused Unlink shows the reason and keeps the address", async () => {
    const origFetch = globalThis.fetch;
    const url = "https://app.example.com";
    globalThis.fetch = (async (_url: string, init?: any) => ({
      status: init?.method === "DELETE" ? 409 : 200,
      json: async () => init?.method === "DELETE"
        ? { success: false, error: "Another server has the tunnel" }
        : { success: true, mode: "named", hostname: "app.example.com", url },
    })) as any;
    try {
      let container: any;
      await act(() => {
        container = render(TunnelPage()).container;
      }, 50);
      await act(async () => {
        container.querySelector("#named-tunnel-unlink").click();
        await new Promise((r) => setTimeout(r, 20));
      });
      const output = container.querySelector("#tunnel-output")?.textContent;
      expect(output).toContain("Another server has the tunnel");
      expect(output).not.toContain("Unlinked.");
      expect(container.querySelector("#tunnel-url")?.textContent).toBe(url);
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => { cleanIt({ withoutJsdom: true }); });
    }
  });

  it("surfaces named 409/400/500 errors distinctly", async () => {
    const origFetch = globalThis.fetch;
    const scenarios = [
      { status: 409, error: "A tunnel is already running. Unlink it first: DELETE /my/api/tunnel, then retry named mode.", label: /Already running/ },
      { status: 400, error: "hostname must not include a port", label: /Configuration problem/ },
      { status: 500, error: "route dns failed: permission denied", label: /Tunnel error/ },
    ];
    try {
      for (const scenario of scenarios) {
        globalThis.fetch = (async (_url: string, init?: any) => {
          if (init?.method === "POST") {
            return { status: scenario.status, ok: false, json: async () => ({ success: false, error: scenario.error }) } as any;
          }
          return {
            status: 200,
            json: async () => ({ success: true, mode: "named", hostname: "app.example.com", tunnelName: "ucc-app-example-com", hasCert: true, configPath: "/tmp/tunnel-3000.yml", url: null }),
          } as any;
        }) as any;
        let container: any;
        await act(() => {
          const r = render(TunnelPage());
          container = r.container;
        }, 50);
        await act(async () => {
          container.querySelector("#named-tunnel-connect").click();
          await new Promise((r) => setTimeout(r, 20));
        });
        const err = container.querySelector("#named-tunnel-error");
        expect(err).toBeTruthy();
        expect(err.textContent).toMatch(scenario.label);
        expect(err.textContent).toContain(scenario.error);
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => { cleanIt({ withoutJsdom: true }); });
    }
  });
});

describe("TunnelPage when the server is unreachable", () => {
  it("keeps the last info behind a plain message, and clears it on the next good poll", async () => {
    await named("keeps the last tunnel info on an HTML 502 poll and clears the error on the next good poll", async () => {
      const good = {
        status: 200,
        json: async () => ({ success: true, version: "2026.12", url: "https://vibe.example.com", lastAliveAt: "2026-12-09T12:00:00.000Z" }),
      };
      // Cloudflare's own error page: HTML, so json() rejects.
      const cloudflare502 = { status: 502, json: async () => JSON.parse("<!DOCTYPE html><title>502 Bad Gateway</title>") };
      const origFetch = globalThis.fetch;
      let next: unknown = good;
      globalThis.fetch = (async () => next) as any;
      try {
        let container: any;
        await act(() => {
          container = render(TunnelPage({ pollMs: 20 })).container;
        }, 50);
        const read = () => [
          container.querySelector("#tunnel-status")?.textContent,
          container.querySelector("#tunnel-url")?.textContent,
          container.querySelector("#tunnel-last-alive")?.textContent,
        ];
        expect(read()).toEqual(["cloudflared: 2026.12", "https://vibe.example.com", "2026-12-09T12:00:00.000Z"]);

        next = cloudflare502;
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        expect(read()).toEqual(["Server unreachable (HTTP 502) — retrying…", "https://vibe.example.com", "2026-12-09T12:00:00.000Z"]);

        next = good;
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
        expect(read()).toEqual(["cloudflared: 2026.12", "https://vibe.example.com", "2026-12-09T12:00:00.000Z"]);
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
    await named("shows the same plain message, not a raw error, when the request itself fails", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => { throw new TypeError("Load failed"); }) as any;
      try {
        let container: any;
        await act(() => {
          container = render(TunnelPage()).container;
        }, 50);
        expect(container.querySelector("#tunnel-status")?.textContent).toBe("Server unreachable (network error) — retrying…");
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => { cleanIt({ withoutJsdom: true }); });
      }
    });
  });
});
