"use client";

import React, { useEffect, useState } from "react";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";
import {
  formatCreatedAt,
  inboxImageUrl,
  truncateBody,
  type InboxItem,
  type InboxListResponse,
} from "../inbox-model";
import { MAC_PERMISSION, macNotifications, type MacNotifications } from "./mac-app";

interface InboxCounts {
  unreadCount: number;
  totalActive: number;
  totalTrash: number;
}

const EMPTY_COUNTS: InboxCounts = { unreadCount: 0, totalActive: 0, totalTrash: 0 };

/** INFO: How often the page looks whether the user allowed notifications in System Settings. */
const MAC_PERMISSION_CHECK_MS = 2000;

const urlBase64ToUint8Array = (base64String: string) => {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
};

const readError = async (res: Response, fallback: string): Promise<string> => {
  try {
    const data = await res.json();
    if (typeof data?.error === "string" && data.error) return data.error;
  } catch {}
  return fallback;
};

export default function NotificationsApp() {
  const here = useHerePath("/my/notifications");
  useReturnPoint(here, "Notifications");
  const [status, setStatus] = useState<string>("");
  const [subscribed, setSubscribed] = useState(false);
  const [checking, setChecking] = useState(true);
  const [isMacApp, setIsMacApp] = useState(false);
  const [macPermission, setMacPermission] = useState<MacNotifications["permission"] | null>(null);

  const showMac = (mac: MacNotifications) => {
    setSubscribed(mac.on && mac.permission === "allowed");
    setMacPermission(mac.permission);
  };

  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [inboxCounts, setInboxCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  const [inboxLoading, setInboxLoading] = useState(true);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const checkStatus = async () => {
      try {
        if (!("serviceWorker" in navigator) || !navigator.serviceWorker || !("PushManager" in window)) {
          if (!cancelled) setChecking(false);
          return;
        }
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (cancelled) return;
        if (!sub) {
          if (!cancelled) {
            setSubscribed(false);
            setChecking(false);
          }
          return;
        }
        const res = await fetch(`/my/api/push/is-subscribed?endpoint=${encodeURIComponent(sub.endpoint)}`);
        if (!res.ok) throw new Error(`is-subscribed failed: ${res.status}`);
        const data = await res.json();
        if (!cancelled) setSubscribed(Boolean(data?.subscribed));
      } catch (e) {
        if (!cancelled) setStatus(String(e));
      } finally {
        if (!cancelled) setChecking(false);
      }
    };

    const askMac = macNotifications();
    if (askMac) {
      setIsMacApp(true);
      askMac("status").then((mac) => {
        if (!cancelled) showMac(mac);
      }).catch((e) => {
        if (!cancelled) setStatus(String(e));
      }).finally(() => {
        if (!cancelled) setChecking(false);
      });
    } else if ("serviceWorker" in navigator && navigator.serviceWorker) {
      navigator.serviceWorker.register("/sw.js").then(() => {
        if (!cancelled) void checkStatus();
      }).catch((e) => {
        if (!cancelled) {
          setStatus(String(e));
          setChecking(false);
        }
      });
    } else {
      setChecking(false);
    }
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!macPermission || macPermission === "allowed") return;
    const timer = setInterval(() => {
      // INFO: The next check follows, so one that fails needs no message.
      macNotifications()?.("status").then(showMac).catch(() => {});
    }, MAC_PERMISSION_CHECK_MS);
    return () => clearInterval(timer);
  }, [macPermission]);

  const fetchInbox = async (cursor?: string | null): Promise<InboxListResponse> => {
    const url = cursor
      ? `/my/api/push/inbox?status=active&limit=50&cursor=${encodeURIComponent(cursor)}`
      : "/my/api/push/inbox?status=active&limit=50";
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      throw new Error(typeof data?.error === "string" ? data.error : `Inbox request failed: ${res.status}`);
    }
    return (data.data ?? {}) as InboxListResponse;
  };

  const applyCounts = (payload: Partial<InboxListResponse>) => {
    setInboxCounts({
      unreadCount: Number(payload.unreadCount ?? 0),
      totalActive: Number(payload.totalActive ?? 0),
      totalTrash: Number(payload.totalTrash ?? 0),
    });
  };

  const applyInbox = (payload: Partial<InboxListResponse>) => {
    setInboxItems(Array.isArray(payload.items) ? payload.items : []);
    setNextCursor(payload.nextCursor ?? null);
    applyCounts(payload);
  };

  const loadInbox = async (showLoading = false) => {
    if (showLoading) setInboxLoading(true);
    setInboxError(null);
    try {
      applyInbox(await fetchInbox());
    } catch (e) {
      setInboxError(e instanceof Error ? e.message : String(e));
    } finally {
      setInboxLoading(false);
    }
  };

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setInboxError(null);
    try {
      const payload = await fetchInbox(nextCursor);
      setInboxItems((current) => {
        const seen = new Set(current.map((item) => item.id));
        const page = Array.isArray(payload.items) ? payload.items : [];
        return [...current, ...page.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(payload.nextCursor ?? null);
      applyCounts(payload);
    } catch (e) {
      setInboxError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setInboxLoading(true);
      setInboxError(null);
      try {
        const payload = await fetchInbox();
        if (cancelled) return;
        applyInbox(payload);
      } catch (e) {
        if (!cancelled) setInboxError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setInboxLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, []);

  const switchMac = async (action: "on" | "off") => {
    showMac(await macNotifications()!(action));
    setStatus("");
  };

  const subscribe = async () => {
    try {
      if (isMacApp) return await switchMac("on");
      if (typeof Notification === "undefined") {
        setStatus("Notifications not supported on this browser (on iOS, add to Home Screen first)");
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setStatus("Permission denied");
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const keyRes = await fetch("/my/api/push/vapid-public-key");
      if (!keyRes.ok) throw new Error(`vapid key fetch failed: ${keyRes.status}`);
      const { publicKey } = await keyRes.json();
      if (!publicKey) throw new Error("missing vapid public key");
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const subRes = await fetch("/my/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sub),
      });
      if (!subRes.ok) throw new Error(`subscribe failed: ${subRes.status}`);
      setSubscribed(true);
      setStatus("Subscribed");
    } catch (e) {
      setStatus(String(e));
    }
  };

  const unsubscribe = async () => {
    try {
      if (isMacApp) return await switchMac("off");
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        const unRes = await fetch("/my/api/push/unsubscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        if (!unRes.ok) throw new Error(`unsubscribe failed: ${unRes.status}`);
        await sub.unsubscribe();
      }
      setSubscribed(false);
      setStatus("Unsubscribed");
    } catch (e) {
      setStatus(String(e));
    }
  };

  const runInboxAction = async (
    pendingKey: string,
    body: { action: "read" | "unread" | "delete"; ids?: string[]; all?: boolean },
  ) => {
    setPendingAction(pendingKey);
    setInboxError(null);
    try {
      const res = await fetch("/my/api/push/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(await readError(res, `Inbox action failed: ${res.status}`));
      }
      const data = await res.json().catch(() => ({}));
      if (!data?.success) {
        throw new Error(typeof data?.error === "string" ? data.error : "Inbox action failed");
      }
      await loadInbox(false);
    } catch (e) {
      setInboxError(e instanceof Error ? e.message : String(e));
    } finally {
      setPendingAction(null);
    }
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((current) => ({ ...current, [id]: !current[id] }));
  };

  const inboxBusy = pendingAction !== null;

  return (
    <div>
      <Breadcrumb
        className="flex items-center gap-2"
        currentClassName="text-2xl font-semibold font-display"
        returnFor={here}
        items={[
          { label: "Home", href: "/" },
          { label: "Notifications" },
        ]}
      />

      <section aria-labelledby="push-subscription-heading" className="mt-4">
        <h2 id="push-subscription-heading" className="text-lg font-semibold">{isMacApp ? "Notifications on This Mac" : "Push Subscription"}</h2>
        <p className="mt-2 text-text-muted">
          {checking
            ? "Checking subscription status…"
            : isMacApp
            ? subscribed
              ? "On. They appear while the use-code-cli app is open."
              : "Off."
            : subscribed
            ? "This device is subscribed."
            : "This device is not subscribed."}
        </p>
        {macPermission && (
          <p role="status" className={`mt-2 ${macPermission === "allowed" ? "text-text-muted" : "text-orange"}`}>
            {MAC_PERMISSION[macPermission]}
          </p>
        )}
        <div className="flex gap-2 mt-4">
          <button
            onClick={subscribe}
            disabled={subscribed}
            className="px-3 py-1 rounded-sm border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50"
          >
            {!isMacApp ? "Subscribe" : macPermission === "denied" ? "Open System Settings" : "Turn On"}
          </button>
          <button
            onClick={unsubscribe}
            disabled={!subscribed}
            className="px-3 py-1 rounded-sm border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50"
          >
            {isMacApp ? "Turn Off" : "Unsubscribe"}
          </button>
        </div>
        {status && <p className="mt-2 text-text-muted">{status}</p>}
      </section>

      <section aria-labelledby="inbox-heading" className="mt-8">
        <div className="flex items-center gap-3 flex-wrap">
          <h2 id="inbox-heading" className="text-lg font-semibold">Inbox</h2>
          <span className="text-sm text-text-muted" aria-label={`Unread count ${inboxCounts.unreadCount}`}>
            {inboxCounts.unreadCount} unread
          </span>
          <button
            onClick={() => { void runInboxAction("mark-all-read", { action: "read", all: true }); }}
            disabled={inboxBusy || inboxCounts.unreadCount === 0}
            className="px-3 py-1 rounded-sm border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50"
          >
            Mark all read
          </button>
          <a href="/my/trash" className="text-sm text-accent-collaboration underline underline-offset-2">
            View trash
          </a>
        </div>

        {inboxLoading && <p className="mt-3 text-text-muted">Loading inbox…</p>}

        {!inboxLoading && inboxError && (
          <div className="mt-3">
            <p className="text-orange" role="alert">
              {inboxItems.length > 0 ? `Inbox update failed: ${inboxError}` : `Could not load inbox: ${inboxError}`}
            </p>
            <button
              onClick={() => { void loadInbox(true); }}
              disabled={inboxBusy}
              className="mt-2 px-3 py-1 rounded-sm border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50"
            >
              Retry
            </button>
          </div>
        )}

        {!inboxLoading && !inboxError && inboxItems.length === 0 && (
          <p className="mt-3 text-text-muted">No notifications yet.</p>
        )}

        {inboxItems.length > 0 && (
          <ul className="mt-4 space-y-3" aria-label="Notification inbox">
            {inboxItems.map((item) => {
              const isUnread = item.readAt == null;
              const expanded = Boolean(expandedIds[item.id]);
              const body = item.body ?? "";
              const showToggle = body.length > 140;
              const shownBody = !body ? "" : expanded ? body : truncateBody(body);
              const readAction = isUnread ? "read" : "unread";
              const readLabel = isUnread ? "Mark read" : "Mark unread";
              const readPending = pendingAction === `${readAction}:${item.id}`;
              const deletePending = pendingAction === `delete:${item.id}`;
              return (
                <li
                  key={item.id}
                  data-testid="inbox-item"
                  className="border border-border rounded-sm bg-surface p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-medium">
                          {isUnread ? "● Unread" : "○ Read"}
                        </span>
                        {item.source && (
                          <span className="text-xs text-text-muted border border-border rounded-sm px-1.5 py-0.5">
                            {item.source}
                          </span>
                        )}
                      </div>
                      <p className={`mt-1 ${isUnread ? "font-semibold" : "font-medium"}`}>
                        {item.title || "Notification"}
                      </p>
                      {body && (
                        <div className="mt-1">
                          <p className="text-sm text-text-muted whitespace-pre-wrap break-words">{shownBody}</p>
                          {showToggle && (
                            <button
                              type="button"
                              onClick={() => toggleExpanded(item.id)}
                              className="mt-1 text-xs underline underline-offset-2 text-accent-collaboration cursor-pointer"
                            >
                              {expanded ? "Show less" : "Show more"}
                            </button>
                          )}
                        </div>
                      )}
                      {item.image && (
                        <p className="mt-2 text-sm">
                          <a
                            href={inboxImageUrl(item.image)}
                            className="text-accent-collaboration underline underline-offset-2 break-all"
                            target="_blank"
                            rel="noreferrer"
                          >
                            Image attachment
                          </a>
                        </p>
                      )}
                      {item.url && (
                        <p className="mt-2 text-sm">
                          <a
                            href={item.url}
                            className="text-accent-collaboration underline underline-offset-2 break-all"
                            rel="noreferrer"
                          >
                            Open notification
                          </a>
                        </p>
                      )}
                      <p className="mt-2 text-xs text-text-muted">
                        <time dateTime={new Date(item.createdAt).toISOString()} title={formatCreatedAt(item.createdAt)}>
                          {formatCreatedAt(item.createdAt)}
                        </time>
                      </p>
                    </div>
                    <div className="flex gap-2 shrink-0 flex-wrap justify-end">
                      <button
                        onClick={() => { void runInboxAction(`${readAction}:${item.id}`, { action: readAction, ids: [item.id] }); }}
                        disabled={inboxBusy}
                        aria-label={`${readLabel} ${item.title || "notification"}`}
                        className="px-2 py-1 text-sm rounded-sm border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50"
                      >
                        {readPending ? "Saving…" : readLabel}
                      </button>
                      <button
                        onClick={() => { void runInboxAction(`delete:${item.id}`, { action: "delete", ids: [item.id] }); }}
                        disabled={inboxBusy}
                        aria-label={`Delete ${item.title || "notification"}`}
                        className="px-2 py-1 text-sm rounded-sm border border-border bg-surface text-orange cursor-pointer disabled:opacity-50"
                      >
                        {deletePending ? "Deleting…" : "Delete"}
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {nextCursor && (
          <div className="mt-4">
            <button
              type="button"
              onClick={() => { void loadMore(); }}
              disabled={loadingMore || inboxBusy}
              className="px-3 py-1 rounded-sm border border-border bg-surface text-text-primary cursor-pointer disabled:opacity-50"
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          </div>
        )}

      </section>
    </div>
  );
}
