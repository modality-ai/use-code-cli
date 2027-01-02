"use client";

import React, { useEffect, useRef, useState } from "react";
import Breadcrumb from "../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";
import {
  COPY_BTN,
  NAMED_TUNNEL_CONNECT,
  NAMED_TUNNEL_ERROR,
  NAMED_TUNNEL_HOSTNAME,
  NAMED_TUNNEL_NAME,
  NAMED_TUNNEL_SECTION,
  NAMED_TUNNEL_STATUS,
  NAMED_TUNNEL_UNLINK,
  TUNNEL_BTN,
  TUNNEL_MODE_BADGE,
  TUNNEL_NOTICE,
  TUNNEL_OUTPUT,
  TUNNEL_STATUS,
  TUNNEL_URL,
  TUNNEL_WARNING,
  UNLINK_BTN,
} from "./dom-ids";
import NamedTunnelSetup from "./NamedTunnelSetup";

export interface TunnelPageProps {
  url?: string | null;
  pollMs?: number;
}

type NamedError = { status: number; message: string } | null;
type TunnelMode = "quick" | "named" | "named-error" | "none" | "unknown";

function readText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readBool(value: unknown): boolean {
  return value === true;
}

export const TUNNEL_CRUMBS = [{ label: "Home", href: "/" }, { label: "Tunnel (cloudflared)" }];
export const TUNNEL_LABEL = "Tunnel";

export default function TunnelApp({ url, pollMs = 2000 }: TunnelPageProps = {}) {
  const here = useHerePath("/my/tunnel");
  useReturnPoint(here, TUNNEL_LABEL);
  const [hasUrl, setHasUrl] = useState<boolean>(!!url);
  const [lastAliveAt, setLastAliveAt] = useState<string | null>(null);
  const [mode, setMode] = useState<TunnelMode>("unknown");
  const [namedHostname, setNamedHostname] = useState<string | null>(null);
  const [namedTunnelName, setNamedTunnelName] = useState<string | null>(null);
  const [hasCert, setHasCert] = useState<boolean>(false);
  const [isHostSaved, setIsHostSaved] = useState<boolean>(false);
  const [savedHostname, setSavedHostname] = useState<string | null>(null);
  const [hasCloudflared, setHasCloudflared] = useState<boolean>(false);
  const [namedError, setNamedError] = useState<NamedError>(null);
  const [namedBusy, setNamedBusy] = useState<boolean>(false);
  const [tunnelAlive, setTunnelAlive] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  function updateActionButtons(u: boolean) {
    setHasUrl(u);
    const createBtn = document.getElementById(TUNNEL_BTN) as HTMLButtonElement | null;
    const copyBtn = document.getElementById(COPY_BTN) as HTMLButtonElement | null;
    const unlinkBtn = document.getElementById(UNLINK_BTN) as HTMLButtonElement | null;
    if (createBtn) createBtn.disabled = u;
    if (copyBtn) copyBtn.disabled = !u;
    if (unlinkBtn) unlinkBtn.disabled = !u;
  }
  function setUrlSection(u: string | null) {
    const el = document.getElementById(TUNNEL_URL);
    if (el) el.textContent = u || "—";
    updateActionButtons(!!u);
  }
  function appendOutput(text: string) {
    const el = document.getElementById(TUNNEL_OUTPUT);
    if (el) { el.textContent += text; el.scrollTop = el.scrollHeight; }
  }
  function applyStatusData(d: any) {
    const nextMode = readText(d?.mode);
    if (nextMode === "quick" || nextMode === "named" || nextMode === "named-error" || nextMode === "none") {
      setMode(nextMode);
    }
    setNotice(readText(d?.notice));
    setNamedHostname(readText(d?.hostname));
    setNamedTunnelName(readText(d?.tunnelName));
    setHasCert(readBool(d?.hasCert));
    setIsHostSaved(readBool(d?.isHostSaved));
    setSavedHostname(readText(d?.savedHostname));
    setTunnelAlive(readBool(d?.tunnelAlive));
    if (typeof d?.lastAliveAt === "string") setLastAliveAt(d.lastAliveAt);
    else setLastAliveAt(null);
    if (d?.url) setUrlSection(d.url);
    else setUrlSection(null);
    const apiError = readText(d?.tunnelError) ?? readText(d?.error);
    if (nextMode === "named-error") {
      setNamedError(apiError ? { status: 400, message: apiError } : null);
    } else if (nextMode === "named") {
      setNamedError((prev) => {
        if (prev?.status === 409) return prev;
        // A valid hostname can still fail pre-flight (credentials, route dns);
        // surface that launch error instead of showing an unexplained "Idle".
        if (apiError && !d?.url) return { status: 500, message: apiError };
        return null;
      });
    }
  }
  function streamSession(sessionId: string, onChunk?: (chunk: string) => void) {
    return fetch("/my/api/tunnel?stream=" + encodeURIComponent(sessionId))
      .then(async (res) => {
        if (!res.body) return;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        while (true) {
          const x = await reader.read();
          if (x.done) break;
          if (x.value) {
            const chunk = dec.decode(x.value, { stream: true });
            appendOutput(chunk);
            onChunk?.(chunk);
          }
        }
      })
      .catch((e) => appendOutput("\nStream error: " + String(e) + "\n"));
  }
  async function createAndLink() {
    const btn = document.getElementById(TUNNEL_BTN) as HTMLButtonElement | null;
    const out = document.getElementById(TUNNEL_OUTPUT);
    if (out) out.textContent = "";
    if (btn) btn.disabled = true;
    appendOutput("Starting cloudflared tunnel...\n");
    try {
      const r = await fetch("/my/api/tunnel", { method: "POST" });
      const d = await r.json();
      if (!d.success || !d.sessionId) { appendOutput("Failed to start: " + (d.error || "unknown") + "\n"); return; }
      if (d.url) setUrlSection(d.url);
      void streamSession(d.sessionId, (chunk) => {
        const m = chunk.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m) setUrlSection(m[0]);
      });
    } catch (e) {
      appendOutput("\nError: " + String(e) + "\n");
    } finally {
      const b = document.getElementById(TUNNEL_BTN) as HTMLButtonElement | null;
      const currentUrl = document.getElementById(TUNNEL_URL)?.textContent?.trim();
      if (b) b.disabled = !!currentUrl && currentUrl !== "—";
    }
  }
  async function connectNamed() {
    const out = document.getElementById(TUNNEL_OUTPUT);
    if (out) out.textContent = "";
    setNamedBusy(true);
    setNamedError(null);
    appendOutput("Connecting named tunnel...\n");
    try {
      const r = await fetch("/my/api/tunnel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "named" }),
      });
      const d = await r.json();
      if (!r.ok || !d.success) {
        const message = readText(d?.error) ?? readText(d?.tunnelError) ?? "unknown";
        setNamedError({ status: r.status, message });
        appendOutput("Failed to connect named tunnel: " + message + "\n");
        return;
      }
      applyStatusData(d);
      if (d.url) setUrlSection(d.url);
      if (d.sessionId) void streamSession(d.sessionId);
    } catch (e) {
      setNamedError({ status: 0, message: String(e) });
      appendOutput("\nError: " + String(e) + "\n");
    } finally {
      setNamedBusy(false);
    }
  }
  async function unlinkTunnel() {
    const btn = document.getElementById(UNLINK_BTN) as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    setNamedBusy(true);
    setNamedError(null);
    try {
      const response = await fetch("/my/api/tunnel", { method: "DELETE" });
      const answer = await response.json();
      if (!answer.success) throw new Error(answer.error ?? "The server did not stop the tunnel");
      setUrlSection(null);
      setTunnelAlive(false);
      const out = document.getElementById(TUNNEL_OUTPUT);
      if (out) out.textContent = "";
      appendOutput("Unlinked.\n");
    } catch (e) {
      appendOutput("\nUnlink error: " + String(e) + "\n");
    } finally {
      setNamedBusy(false);
      const b = document.getElementById(UNLINK_BTN) as HTMLButtonElement | null;
      if (b) b.disabled = false;
    }
  }
  async function copy() {
    const copyBtn = document.getElementById(COPY_BTN) as HTMLButtonElement | null;
    const urlEl = document.getElementById(TUNNEL_URL);
    const text = urlEl?.textContent?.trim() || "";
    if (!text || text === "—") return;
    try {
      await navigator.clipboard.writeText(text);
      if (copyBtn) copyBtn.textContent = "Copied!";
      setTimeout(() => { if (copyBtn) copyBtn.textContent = "Copy"; }, 1500);
    } catch {
      const ta = document.createElement("textarea");
      ta.name = "clipboard-fallback";
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch {}
      document.body.removeChild(ta);
      if (copyBtn) copyBtn.textContent = "Copied!";
      setTimeout(() => { if (copyBtn) copyBtn.textContent = "Copy"; }, 1500);
    }
  }

  useEffect(() => {
    const statusEl = document.getElementById(TUNNEL_STATUS);
    // The server is down or restarting, or (via the tunnel) Cloudflare answered
    // with its own HTML error page. Keep the last known tunnel info on screen;
    // the next good poll replaces this line.
    function showUnreachable(detail: string) {
      if (statusEl) statusEl.textContent = `Server unreachable (${detail}) — retrying…`;
    }
    function refreshTunnelStatus() {
      fetch("/my/api/tunnel")
        .then(async (r) => {
          const d = await r.json().catch(() => null);
          // Only this app's API answers with a `success` field.
          if (d === null || typeof d !== "object" || !("success" in d)) {
            showUnreachable(`HTTP ${r.status ?? "?"}`);
            return;
          }
          // A 401 is an auth problem, not a cloudflared one: show the real
          // state, then send the tab to the sign-in page instead of leaving a
          // broken-looking tunnel form. The ref guard keeps repeated 401
          // polls from stacking redirect timers.
          if (r.status === 401) {
            if (statusEl) statusEl.textContent = "Not signed in — redirecting to sign in…";
            if (!redirectTimer.current) {
              // Give the user a moment to read the message (same pacing as
              // the passkey sign-in redirect).
              redirectTimer.current = setTimeout(() => { window.location.href = "/passkey"; }, 1500);
            }
            setUrlSection(null);
            setLastAliveAt(null);
            return;
          }
          // The session recovered inside the redirect window: cancel the
          // pending 401 navigation so a recovered user is not sent to sign in.
          if (redirectTimer.current) {
            clearTimeout(redirectTimer.current);
            redirectTimer.current = undefined;
          }
          if (statusEl) statusEl.textContent = d.success ? "cloudflared: " + (d.version || "ready") : "cloudflared not found — install first";
          setHasCloudflared(d.success === true);
          applyStatusData(d);
        })
        .catch(() => showUnreachable("network error"));
    }
    refreshTunnelStatus();
    const intervalId = setInterval(refreshTunnelStatus, pollMs);
    if (url) setUrlSection(url);
    return () => {
      clearInterval(intervalId);
      clearTimeout(redirectTimer.current);
    };
  }, []);

  const namedConfigured = mode === "named";
  // Named mode never falls back to a Quick Tunnel, so the quick action must not
  // be offered while it is configured (or misconfigured).
  const quickAllowed = !notice && (mode === "quick" || mode === "unknown");
  const modeBadge = !hasUrl ? "None" : mode === "named" ? "Named" : "Quick";
  const showNamedConnect = !notice && namedConfigured && !hasUrl && !tunnelAlive;
  const showNamedUnlink = namedConfigured && hasUrl;

  return (
    // #root (src/web/layout.tsx) owns the page column and padding; no extra inset so the layout matches /my/sessions.
    <div>
      <Breadcrumb className="mb-4" items={TUNNEL_CRUMBS} returnFor={here} />
      <p>Cloudflare Tunnel client (formerly Argo Tunnel). Integrates the use-code-cli web server with Cloudflare so it can be reached from anywhere.</p>
      <p>Source: <a href="https://formulae.brew.sh/formula/cloudflared" className="text-accent-collaboration hover:underline">https://formulae.brew.sh/formula/cloudflared</a></p>
      <h2>Install cloudflared</h2>
      <p>Both kinds of tunnel need it. Install it with Homebrew:</p>
      <pre className="bg-surface border border-border rounded-sm p-3 text-accent-collaboration font-bold">brew install cloudflared</pre>
      <p>Status: <span id={TUNNEL_STATUS}>checking…</span></p>
      <p className="text-xs text-text-muted">
        Transport: <code>TUNNEL_TRANSPORT_PROTOCOL</code> = <code>http2</code> (default), <code>auto</code>, or <code>quic</code>. HTTP/2 works when UDP/7844 is blocked; set <code>auto</code> to let cloudflared choose. This is the cloudflared↔Cloudflare edge transport, not end-to-end QUIC to the origin.
      </p>
      {notice && <p id={TUNNEL_NOTICE} role="status" className="text-sm text-orange">{notice}</p>}
      {quickAllowed && (
        <>
          <h2>Quick Tunnel</h2>
          <p>One click gives this server a random public address. It needs no Cloudflare account, and the address changes with each new tunnel.</p>
          {!hasUrl && <p id={TUNNEL_WARNING} className="text-xs text-text-muted mb-1">Creating a new tunnel changes the URL — Quick Tunnel cannot keep the current hostname.</p>}
          <button id={TUNNEL_BTN} onClick={createAndLink} disabled={hasUrl} className="px-3 py-2 rounded-sm bg-accent-collaboration text-accent-ink font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">Create &amp; Link tunnel</button>
        </>
      )}

      <h2>Tunnel URL</h2>
      <p className="text-xs text-text-muted mb-1">Mode: <span id={TUNNEL_MODE_BADGE}>{modeBadge}</span></p>
      <p className="text-xs text-text-muted mb-1">Last alive: <span id="tunnel-last-alive">{lastAliveAt || "—"}</span></p>
      <div className="flex items-center gap-2">
        <div id={TUNNEL_URL} className="flex-1 border border-border rounded-sm p-3 bg-surface font-code text-sm break-all">{url || "—"}</div>
        <button id={COPY_BTN} onClick={copy} disabled={!hasUrl} className="px-3 py-2 rounded-sm border border-border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">Copy</button>
        <button id={UNLINK_BTN} onClick={unlinkTunnel} disabled={!hasUrl} className="px-3 py-2 rounded-sm border border-border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">Unlink</button>
      </div>
      <div className="border border-border rounded-sm p-3 bg-surface mt-4">
        <div className="font-semibold mb-1">Output</div>
        <pre id={TUNNEL_OUTPUT} className="font-code text-xs whitespace-pre-wrap max-h-96 overflow-auto text-text-muted"></pre>
      </div>

      <section id={NAMED_TUNNEL_SECTION} className="mt-6 border border-border rounded-sm p-4 bg-surface">
        <h2 className="mt-0">Named Tunnel</h2>
        {namedConfigured ? (
          <>
            <div className="text-sm mb-1">Hostname <span id={NAMED_TUNNEL_HOSTNAME} className="font-code">{namedHostname ?? "—"}</span> <span className="text-text-muted">(from config)</span></div>
            <div className="text-sm mb-3">Tunnel <span id={NAMED_TUNNEL_NAME} className="font-code">{namedTunnelName ?? "—"}</span> <span className="text-text-muted">(auto)</span></div>
            <p id={NAMED_TUNNEL_STATUS} className="text-xs text-text-muted mb-2">{hasUrl ? "Connected" : tunnelAlive ? "Connecting…" : "Idle"}</p>
            {namedError && (
              <p id={NAMED_TUNNEL_ERROR} role="alert" className="text-xs text-orange mb-2">
                {namedError.status === 409
                  ? `Already running: ${namedError.message}`
                  : namedError.status === 400
                    ? `Configuration problem: ${namedError.message}`
                    : namedError.status === 500
                      ? `Tunnel error: ${namedError.message}`
                      : `Error: ${namedError.message}`}
              </p>
            )}
            <div className="flex items-center gap-2">
              {showNamedConnect && (
                <button id={NAMED_TUNNEL_CONNECT} onClick={connectNamed} disabled={namedBusy} className="px-3 py-2 rounded-sm bg-accent-collaboration text-accent-ink font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">Connect</button>
              )}
              {showNamedUnlink && (
                <button id={NAMED_TUNNEL_UNLINK} onClick={unlinkTunnel} disabled={namedBusy} className="px-3 py-2 rounded-sm border border-border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">Unlink</button>
              )}
            </div>
          </>
        ) : mode === "named-error" ? (
          <p id={NAMED_TUNNEL_ERROR} role="alert" className="text-xs text-orange mb-2">Configuration problem: {namedError?.message ?? "Invalid tunnel hostname"}</p>
        ) : null}
        {!(namedConfigured && hasUrl) && (
          <div className={namedConfigured ? "mt-4 border-t border-border pt-4" : ""}>
            <NamedTunnelSetup hasCloudflared={hasCloudflared} hasCert={hasCert} isHostSaved={isHostSaved} savedHostname={savedHostname} />
          </div>
        )}
      </section>
    </div>
  );
}
