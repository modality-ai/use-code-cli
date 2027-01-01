import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import { query } from "../../schedule/__tests__/helpers";
import NotificationsApp from "../NotificationsApp.client";
import { installFakeSessionStorage, pinUrl } from "../../../../lib/testing/fake-session-storage";
import * as wayBack from "../../../../lib/web/return-point";
import { named } from "../../../../lib/__tests__/named-cases";

interface RouteResponse {
  status?: number;
  ok?: boolean;
  body: unknown;
}

interface FetchCall {
  url: string;
  method?: string;
  body?: unknown;
}

interface InboxItem {
  id: string;
  title: string;
  body?: string;
  image?: string;
  url?: string;
  source?: string;
  createdAt: number;
  readAt?: number | null;
  deletedAt?: number | null;
}

const inboxUrl = "/my/api/push/inbox?status=active&limit=50";

function item(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    title: "Deploy finished",
    body: "Branch main deployed successfully.",
    source: "system",
    createdAt: Date.parse("2026-12-04T10:00:00Z"),
    readAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function inboxPayload(items: InboxItem[]) {
  const active = items.filter((entry) => entry.deletedAt == null);
  return {
    success: true,
    data: {
      items: active,
      nextCursor: null,
      unreadCount: active.filter((entry) => entry.readAt == null).length,
      totalActive: active.length,
      totalTrash: 0,
    },
  };
}

let originalFetch: typeof fetch;
let originalServiceWorker: PropertyDescriptor | undefined;
let hadServiceWorker = false;
let originalPushManager: unknown;
let originalNotification: unknown;
let fetchCalls: FetchCall[];
let registerCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  hadServiceWorker = "serviceWorker" in navigator;
  originalPushManager = (window as any).PushManager;
  originalNotification = (globalThis as any).Notification;
  fetchCalls = [];
  registerCalls = 0;

  const subscription = null;
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    writable: true,
    value: {
      register: async () => {
        registerCalls += 1;
        return {};
      },
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => subscription,
        },
      }),
    },
  });
  (window as any).PushManager = function PushManager() {};
  (globalThis as any).Notification = { requestPermission: async () => "granted" };
});

afterEach(() => {
  try {
    cleanIt({ withoutJsdom: true });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalServiceWorker) {
      Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
    } else if (hadServiceWorker) {
      // Preserve the original own-property shape when possible.
      delete (navigator as any).serviceWorker;
    } else {
      delete (navigator as any).serviceWorker;
    }
    if (originalPushManager === undefined) delete (window as any).PushManager;
    else (window as any).PushManager = originalPushManager;
    if (originalNotification === undefined) delete (globalThis as any).Notification;
    else (globalThis as any).Notification = originalNotification;
  }
});

function installRoutes(
  routes: Record<string, RouteResponse | ((init?: RequestInit) => RouteResponse)>,
) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const route = routes[url];
    if (route) {
      const response = typeof route === "function" ? route(init) : route;
      return {
        ok: response.ok ?? (response.status ?? 200) < 400,
        status: response.status ?? 200,
        json: async () => response.body,
      };
    }
    // Return a harmless response for unexpected URLs so leaked async work from
    // other tests cannot crash this file when it owns the global fetch stub.
    return {
      ok: false,
      status: 404,
      json: async () => ({ success: false, error: `unexpected fetch: ${url}` }),
    };
  }) as unknown as typeof fetch;
}

const mount = async () => {
  let result!: ReturnType<typeof render>;
  await act(() => { result = render(<NotificationsApp />); });
  return result;
};

const waitForText = async (container: HTMLElement, text: string) => {
  await waitFor(() => {
    expect(container.textContent ?? "").toContain(text);
  });
};

const waitForSelector = async (container: HTMLElement, selector: string) => {
  await waitFor(() => {
    expect(container.querySelector(selector)).not.toBeNull();
  });
  return container.querySelector(selector) as HTMLElement;
};

const clickByText = async (container: HTMLElement, label: string) => {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
  expect(button).not.toBeUndefined();
  await act(() => { button!.click(); });
};

const clickSelector = async (container: HTMLElement, selector: string) => {
  const node = container.querySelector(selector) as HTMLButtonElement | null;
  expect(node).not.toBeNull();
  await act(() => { node!.click(); });
};

/** Between two cases of one test; each case installs its own routes. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  fetchCalls = [];
  registerCalls = 0;
};
describe("NotificationsApp.client", () => {
  it("shows the subscription, the inbox (or that it is empty) and the breadcrumb", async () => {
    await named("renders subscription section and loads inbox items", async () => {
      installRoutes({ [inboxUrl]: { body: inboxPayload([item()]) } });

      const { container } = await mount();
      await waitForText(container, "Deploy finished");

      expect(container.textContent).toContain("Notifications");
      expect(container.textContent).toContain("Push Subscription");
      expect(container.textContent).toContain("This device is not subscribed.");
      expect(registerCalls).toBe(1);
      expect(fetchCalls[0]?.url).toBe(inboxUrl);

      const row = query(container, '[data-testid="inbox-item"]');
      expect(row?.textContent).toContain("Unread");
      expect(row?.textContent).toContain("system");
      expect(row?.textContent).toContain("Branch main deployed successfully.");
      expect(container.querySelector('a[href="/my/trash"]')?.textContent).toContain("View trash");
      expect(container.textContent).toContain("1 unread");
    });
    fresh();
    await named("shows empty inbox state", async () => {
      installRoutes({ [inboxUrl]: { body: inboxPayload([]) } });
      const { container } = await mount();
      await waitForText(container, "No notifications yet.");
      expect(container.querySelectorAll('[data-testid="inbox-item"]')).toHaveLength(0);
    });
    fresh();
    await named("renders the page heading inside the shared breadcrumb nav", async () => {
      installRoutes({ [inboxUrl]: { body: inboxPayload([]) } });
      const { container } = await mount();

      const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement | null;
      expect(nav).not.toBeNull();
      const home = nav?.querySelector('a[href="/"]') as HTMLAnchorElement | null;
      expect(home).not.toBeNull();
      expect(home?.textContent).toBe("Home");
      expect(nav?.querySelector("h1")?.textContent).toBe("Notifications");
    });
  });

  it("an item's image and url are links the browser can open", async () => {
    await named("links inbox images through the upload route instead of the filesystem path", async () => {
      const image = "/home/u/.use-code-cli/uploads/pic 1.png";
      installRoutes({ [inboxUrl]: { body: inboxPayload([item({ image })]) } });

      const { container } = await mount();
      await waitForText(container, "Image attachment");

      const link = container.querySelector('a[href="/my/api/upload-list/pic%201.png"]');
      expect(link?.textContent).toContain("Image attachment");
      expect(container.querySelector(`a[href="${image}"]`)).toBeNull();
    });
    fresh();
    await named("renders the inbox url as an open link", async () => {
      installRoutes({ [inboxUrl]: { body: inboxPayload([item({ url: "/my/schedule" })]) } });

      const { container } = await mount();
      await waitForText(container, "Open notification");

      const link = container.querySelector('a[href="/my/schedule"]');
      expect(link?.textContent).toContain("Open notification");
    });
  });

  it("loads older pages from the cursor", async () => {
    const moreUrl = "/my/api/push/inbox?status=active&limit=50&cursor=c1";
    installRoutes({
      [inboxUrl]: {
        body: {
          success: true,
          data: { items: [item()], nextCursor: "c1", unreadCount: 2, totalActive: 2, totalTrash: 0 },
        },
      },
      [moreUrl]: {
        body: {
          success: true,
          data: {
            items: [item({ id: "22222222-2222-2222-2222-222222222222", title: "Older item" })],
            nextCursor: null,
            unreadCount: 2,
            totalActive: 2,
            totalTrash: 0,
          },
        },
      },
    });

    const { container } = await mount();
    await waitForText(container, "Deploy finished");
    await clickByText(container, "Load more");
    await waitForText(container, "Older item");

    expect(container.querySelectorAll('[data-testid="inbox-item"]')).toHaveLength(2);
    expect(container.textContent).not.toContain("Load more");
  });

  it("shows inbox load error and retries", async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      fetchCalls.push({ url });
      if (url === inboxUrl) {
        attempts += 1;
        if (attempts === 1) return { ok: false, status: 500, json: async () => ({ success: false, error: "boom" }) } as any;
        return { ok: true, status: 200, json: async () => inboxPayload([item()]) } as any;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const { container } = await mount();
    await waitForText(container, "Could not load inbox: boom");
    await clickByText(container, "Retry");
    await waitForText(container, "Deploy finished");
    expect(attempts).toBe(2);
  });

  it("read, unread, read all and delete go through the inbox action API", async () => {
    await named("marks an item read and unread through the inbox action API", async () => {
      let stored = [item()];
      installRoutes({
        [inboxUrl]: () => ({ body: inboxPayload(stored) }),
        "/my/api/push/inbox": (init) => {
          const body = JSON.parse(String(init?.body)) as { action: string; ids: string[] };
          stored = stored.map((entry) => entry.id === body.ids[0]
            ? { ...entry, readAt: body.action === "read" ? Date.now() : null }
            : entry);
          return { body: { success: true, data: { action: body.action, updated: 1, unreadCount: stored.filter((e) => e.readAt == null).length, totalActive: stored.length, totalTrash: 0 } } };
        },
      });

      const { container } = await mount();
      await waitForSelector(container, 'button[aria-label="Mark read Deploy finished"]');
      await clickSelector(container, 'button[aria-label="Mark read Deploy finished"]');
      await waitForSelector(container, 'button[aria-label="Mark unread Deploy finished"]');

      expect(fetchCalls.find((call) => call.url === "/my/api/push/inbox")?.body).toEqual({
        action: "read",
        ids: ["11111111-1111-1111-1111-111111111111"],
      });

      await clickSelector(container, 'button[aria-label="Mark unread Deploy finished"]');
      await waitForSelector(container, 'button[aria-label="Mark read Deploy finished"]');
      expect(fetchCalls.filter((call) => call.url === "/my/api/push/inbox").at(-1)?.body).toEqual({
        action: "unread",
        ids: ["11111111-1111-1111-1111-111111111111"],
      });
    });
    fresh();
    await named("marks all read and deletes an item", async () => {
      let stored = [
        item(),
        item({ id: "22222222-2222-2222-2222-222222222222", title: "Second", createdAt: Date.parse("2026-12-04T09:00:00Z") }),
      ];
      installRoutes({
        [inboxUrl]: () => ({ body: inboxPayload(stored) }),
        "/my/api/push/inbox": (init) => {
          const body = JSON.parse(String(init?.body)) as { action: string; ids?: string[]; all?: boolean };
          if (body.action === "read" && body.all) {
            stored = stored.map((entry) => ({ ...entry, readAt: Date.now() }));
          } else if (body.action === "delete" && body.ids) {
            stored = stored.filter((entry) => !body.ids!.includes(entry.id));
          }
          return { body: { success: true, data: { action: body.action, updated: 1, unreadCount: stored.filter((e) => e.readAt == null).length, totalActive: stored.length, totalTrash: 0 } } };
        },
      });

      const { container } = await mount();
      await waitForText(container, "Second");
      await clickByText(container, "Mark all read");
      await waitForText(container, "0 unread");
      expect(fetchCalls.some((call) => call.url === "/my/api/push/inbox" && (call.body as any)?.all === true)).toBe(true);

      const deleteButtons = [...container.querySelectorAll("button")].filter((node) => node.textContent?.trim() === "Delete");
      expect(deleteButtons.length).toBeGreaterThan(0);
      await act(() => { (deleteButtons[0] as HTMLButtonElement).click(); });
      await waitForText(container, "Second");
      await waitFor(() => {
        expect(container.textContent ?? "").not.toContain("Deploy finished");
      });
      expect(fetchCalls.filter((call) => call.url === "/my/api/push/inbox").at(-1)?.body).toEqual({
        action: "delete",
        ids: ["11111111-1111-1111-1111-111111111111"],
      });
    });
  });

  it("in the Mac app: asks for the permission, notices when it is given, and never uses browser push", async () => {
    const asked: string[] = [];
    let mac = { on: true, permission: "not-asked" };
    let onClick = { ...mac };
    (window as any).webkit = { messageHandlers: { notifications: { postMessage: async (action: string) => {
      asked.push(action);
      if (action === "on") mac = { ...onClick };
      if (action === "off") mac = { ...mac, on: false };
      return mac;
    } } } };
    globalThis.fetch = (async () => Response.json(inboxPayload([]))) as any;
    const realSetInterval = globalThis.setInterval;
    let check: (() => void) | undefined;
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      if (ms !== 2000) return realSetInterval(fn, ms);
      check = fn;
      return realSetInterval(() => {}, 60_000);
    }) as any;
    try {
      let container: any;
      await act(async () => { container = render(<NotificationsApp />).container; });
      const button = (name: string) => [...container.querySelectorAll("button")].find((b: any) => b.textContent.trim() === name) as HTMLButtonElement;
      const text = () => container.textContent as string;
      expect(text()).toContain("Permission: needed. Click Turn On");

      onClick = { on: true, permission: "denied" };
      await act(async () => { button("Turn On").click(); });
      expect(text()).toContain("Permission: not allowed by macOS.");
      await act(async () => { button("Open System Settings").click(); });
      expect(text()).toContain("Off.");

      mac = { on: true, permission: "allowed" };
      await act(async () => { check!(); });
      expect(text()).toContain("Permission: allowed by macOS.");
      expect(text()).toContain("On. They appear while");

      await act(async () => { button("Turn Off").click(); });
      expect(text()).toContain("Off.");
      expect(asked).toEqual(["status", "on", "on", "status", "off"]);
      expect(registerCalls).toBe(0);
    } finally {
      globalThis.setInterval = realSetInterval;
      delete (window as any).webkit;
    }
  });

  it("keeps inbox visible when push is unsupported", async () => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, writable: true, value: undefined });
    delete (window as any).PushManager;
    installRoutes({ [inboxUrl]: { body: inboxPayload([item({ title: "Server record" })]) } });

    const { container } = await mount();
    await waitForText(container, "Server record");
    expect(container.textContent).toContain("This device is not subscribed.");
    expect(container.textContent).not.toContain("Could not load inbox");
  });
});

describe("way back (Phase 20)", () => {
  let fake: ReturnType<typeof installFakeSessionStorage>;
  let unpin: () => void = () => {};
  beforeEach(() => {
    fake = installFakeSessionStorage();
    unpin = pinUrl("http://localhost/my/notifications");
    wayBack.resetReturnPointForTests();
  });
  afterEach(() => {
    fake.restore();
    unpin();
    wayBack.resetReturnPointForTests();
  });

  it("passes returnFor (its own key) and registers the human label 'Notifications'", async () => {
    const here = wayBack.herePath("/x");
    expect(here).toBe("/my/notifications");
    wayBack.recordNavigation("/my/sessions", here);
    const { container } = await mount();
    await act(() => {}, 10);
    const chip = container.querySelector("[data-crumb-chip]");
    expect(chip?.getAttribute("href")).toBe("/my/sessions");
    // A page left from here offers its human label, never a raw path.
    wayBack.recordNavigation(here, "/my/elsewhere");
    const rec = wayBack.originOf("/my/elsewhere");
    expect(rec?.label).toBe('Notifications');
    expect(rec?.label).not.toContain("/");
  });
});
