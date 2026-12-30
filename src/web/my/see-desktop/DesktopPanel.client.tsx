"use client";
import { useEffect, useRef, useState } from "react";
import { parseRegion, type Region } from "../../../lib/desktop-capture";
import { RegionLine, RegionSelection } from "../../../lib/ui/organisms/DesktopRegionSelect";
import { useRegionDrag } from "../../../lib/ui/organisms/useRegionDrag";
import { TOGGLE_ID } from "../addon/use-addon-resize";
import { connectSseStream } from "../sse-stream";
import {
  DESKTOP_MACOS_ONLY,
  DESKTOP_PANEL_PRIVACY,
  DESKTOP_REGION_INVALID,
  desktopErrorView,
  desktopEventEndsStream,
  desktopGeometryText,
  desktopHttpError,
  desktopReducer,
  desktopStatusText,
  initialDesktopState,
  parseDesktopEvent,
  regionArg,
} from "../session/[name]/desktop-preview";

/**
 * /my/see-desktop's Desktop panel (plan §4, Phase E): a read-only live view of
 * the screen. Appearance only - which payload is a frame, the state machine
 * and every line of copy come from the Picker's leaf module (desktop-preview),
 * so the two surfaces can never disagree. No Add to message; the region is
 * picked by dragging the preview, by the keyboard, or typed in the field, all
 * through the same hook the Picker uses.
 *
 * Capture is bound to visibility, not to mount: the stream runs only while
 * the user wants it (Start/Stop) AND the panel can be seen - the right column
 * is not collapsed to its rail (the shell's peer checkbox) and the panel is on
 * screen (IntersectionObserver, which also covers the column being hidden
 * below lg). The privacy note renders before any of that: the stream opens in
 * an effect, after the first paint.
 */
export interface DesktopPanelProps {
  /** The server's platform verdict: false never opens a connection (plan §4: "不連線"). */
  supported?: boolean;
}

const LINK =
  "cursor-pointer whitespace-nowrap text-xs text-accent-collaboration underline underline-offset-2 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration";

const BTN =
  "inline-flex min-h-10 cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration disabled:cursor-not-allowed disabled:opacity-45";

export function DesktopPanel({ supported = true }: DesktopPanelProps) {
  const [desk, setDesk] = useState(() =>
    supported ? initialDesktopState : desktopReducer(initialDesktopState, { type: "httpError", status: 501 }),
  );
  /** The user's intent; an error or a 501 also clears it, so nothing retries on its own. */
  const [running, setRunning] = useState(supported);
  const [visible, setVisible] = useState(true);
  const [region, setRegion] = useState<Region | null>(null);
  const [regionText, setRegionText] = useState("");
  const [regionError, setRegionError] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  /** The region the last stream opened with: a different one marks the shown frame stale. */
  const openedRegion = useRef<Region | null>(null);

  // Visible = the right column is expanded AND the panel intersects the viewport.
  useEffect(() => {
    const toggle = document.getElementById(TOGGLE_ID) as HTMLInputElement | null;
    let intersecting = true;
    const update = () => setVisible(intersecting && !toggle?.checked);
    toggle?.addEventListener("change", update);
    const root = rootRef.current;
    const io =
      root && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            intersecting = entries.some((e) => e.isIntersecting);
            update();
          })
        : null;
    if (io && root) io.observe(root);
    update();
    return () => {
      toggle?.removeEventListener("change", update);
      io?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!supported || !running || !visible) return;
    const regionChanged = openedRegion.current !== region;
    openedRegion.current = region;
    setDesk((s) => desktopReducer(s, { type: "start", regionChanged }));
    let close: (() => void) | null = null;
    close = connectSseStream("/my/api/see/desktop/stream" + (region ? `?region=${regionArg(region)}` : ""), {
      onOpen: () => setDesk((s) => desktopReducer(s, { type: "open" })),
      onMessage: (data) => {
        const event = parseDesktopEvent(data);
        if (!event) return;
        if (desktopEventEndsStream(event)) {
          close?.();
          setRunning(false);
        }
        setDesk((s) => desktopReducer(s, event));
      },
      onHttpError: (error) => {
        setRunning(false);
        setDesk((s) => desktopReducer(s, desktopHttpError(error)));
      },
      onDisconnect: () => setDesk((s) => desktopReducer(s, { type: "disconnect" })),
    });
    return () => close?.();
  }, [supported, running, visible, region]);

  const unsupported = desk.status === "unsupported";
  const streaming = running && !unsupported;
  const toggleStream = () => {
    if (streaming) {
      setRunning(false);
      setDesk((s) => desktopReducer(s, { type: "stop" }));
    } else {
      setRunning(true);
    }
  };
  const applyRegion = (raw?: string) => {
    const text = (raw ?? regionText).trim();
    const next = text === "" ? null : parseRegion(text);
    if (text !== "" && !next) {
      setRegionError(DESKTOP_REGION_INVALID);
      return;
    }
    setRegionError(null);
    // Same value: keep the running stream instead of restarting it.
    if ((next && region && regionArg(next) === regionArg(region)) || (!next && !region)) return;
    setRegion(next);
  };
  // Dragging needs the measured geometry and a current picture, the same rule as the Picker.
  const canSelect = !!(desk.frame && desk.geometry.region && desk.geometry.pixels && !desk.stale && desk.status !== "unsupported");
  const drag = useRegionDrag({
    geometry: desk.geometry,
    canSelect,
    onApply: (r) => {
      setRegionText(regionArg(r));
      setRegionError(null);
      setRegion(r);
    },
  });
  const error = unsupported ? null : desktopErrorView(desk);
  // Announced on a state change only: every seq would chatter at ~2 fps.
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    setAnnounced(desktopStatusText(desk));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desk.status]);

  return (
    <section ref={rootRef} aria-label="Desktop preview" data-desktop-panel="" className="flex flex-col gap-2">
      <span role="status" aria-live="polite" className="sr-only" data-desktop-live="">
        {announced}
      </span>
      {/* Permanent, and first: on screen before the stream can open. */}
      <div role="note" data-desktop-privacy="" className="flex items-start gap-2 rounded-lg border border-dashed border-text-muted bg-shell/40 px-3 py-2.5 text-sm">
        <b aria-hidden="true" className="text-orange">⚠</b>
        <span>{DESKTOP_PANEL_PRIVACY}</span>
      </div>

      {unsupported ? (
        <div data-desktop-unsupported="" className="rounded-lg border border-orange px-3 py-2.5 text-sm">
          <div className="font-semibold text-orange">{desktopStatusText(desk)}</div>
          <div className="mt-1 text-xs text-text-primary">{DESKTOP_MACOS_ONLY}</div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={toggleStream}
              data-desktop-toggle=""
              className={
                BTN +
                (streaming
                  ? " border-border bg-surface text-text-primary hover:bg-border/30"
                  : " border-accent-collaboration bg-accent-collaboration font-semibold text-surface hover:brightness-110")
              }
            >
              {streaming ? "Stop" : "Start"}
            </button>
            <span className="min-w-0 flex-1 truncate font-code text-xs text-text-muted" data-desktop-status="">
              {desktopStatusText(desk)}
            </span>
          </div>

          <RegionLine
            region={region}
            draft={drag.draft}
            desktop
            styles={{ btn: BTN, link: LINK }}
            onReset={() => {
              setRegionText("");
              applyRegion("");
            }}
            input={{
              id: "see-desktop-region",
              text: regionText,
              error: regionError,
              onChange: setRegionText,
              onSubmit: () => applyRegion(),
            }}
          />
        </>
      )}

      {/* A fixed 16:10 box, so the layout never jumps between nothing and a frame. */}
      <div
        ref={viewRef}
        className={"relative aspect-[16/10] w-full overflow-hidden rounded-lg border border-border bg-shell focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration " + (canSelect ? "cursor-crosshair" : "")}
        data-desktop-view=""
        data-region-editing={drag.editing ? "" : undefined}
        tabIndex={0}
        role="application"
        aria-label="Desktop preview. Drag to capture a region, or press Enter, then arrow keys to move, Shift+arrow keys to resize, Enter to apply, Escape to cancel."
        onPointerDown={(e) => drag.onPointerDown(e, imgRef.current)}
        onPointerMove={drag.onPointerMove}
        onPointerUp={drag.onPointerUp}
        onPointerCancel={drag.onPointerCancel}
        onKeyDown={drag.onKeyDown}
      >
        {desk.frame ? (
          // Heartbeats never replace this image; only a new frame does.
          <img
            ref={imgRef}
            src={desk.frame.dataUrl}
            alt={`Desktop frame ${desk.frame.seq}`}
            data-desktop-frame=""
            data-stale={desk.stale ? "" : undefined}
            className={"h-full w-full object-contain motion-safe:transition-opacity " + (desk.stale ? "opacity-50" : "")}
          />
        ) : streaming && visible ? (
          // Only a stream that can still deliver a frame pulses; 501, error and stopped never do.
          <div data-state="V1" className="h-full w-full motion-safe:animate-pulse" />
        ) : null}
        <RegionSelection box={drag.selectionBox(viewRef.current, imgRef.current)} region={drag.draft} />
        {desk.status === "stopped" && desk.frame && (
          <span data-desktop-stopped="" className="absolute inset-x-0 top-0 bg-surface/70 px-3 py-1.5 text-center text-xs font-semibold text-text-primary">
            {desktopStatusText(desk)}
          </span>
        )}
      </div>

      {!unsupported && (
        <span className="font-code text-xs text-text-muted" data-desktop-geometry="">
          {desktopGeometryText(desk.geometry)}
        </span>
      )}

      {error && (
        <div data-error-state={error.state} className="rounded-lg border border-orange px-3 py-2.5 text-sm">
          <div className="font-semibold text-orange">{error.title}</div>
          {error.detail && <div className="mt-1 break-words font-code text-xs text-text-muted">{error.detail}</div>}
          {error.hint && <div className="mt-1 text-xs text-text-primary">{error.hint}</div>}
        </div>
      )}
    </section>
  );
}

export default DesktopPanel;
