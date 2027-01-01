/**
 * INFO: The Mac app's own notifications, which its window offers to this page (mac/PageWindow.swift).
 * REASON: A page inside an app window can never get browser push; macOS refuses it without asking.
 */
export interface MacNotifications {
  /** INFO: The user wants them. */
  on: boolean;
  /** INFO: What macOS says; "not-asked" means that it will ask when they are turned on. */
  permission: "allowed" | "denied" | "not-asked";
}

type Ask = (action: "status" | "on" | "off") => Promise<MacNotifications>;

/** INFO: The part of WebKit's message bridge that the Mac app fills in; other browsers have none of it. */
interface MacWindow {
  webkit?: { messageHandlers?: { notifications?: { postMessage: Ask } } };
}

/** INFO: Null in an ordinary browser. */
export function macNotifications(): Ask | null {
  const handler = (globalThis as { window?: MacWindow }).window?.webkit?.messageHandlers?.notifications;
  return handler ? (action) => handler.postMessage(action) : null;
}

export const MAC_PERMISSION: Record<MacNotifications["permission"], string> = {
  allowed: "Permission: allowed by macOS.",
  denied:
    "Permission: not allowed by macOS. Click Open System Settings, choose use-code-cli and turn on Allow Notifications. This page then updates by itself.",
  "not-asked": "Permission: needed. Click Turn On, then choose Allow when macOS asks.",
};
