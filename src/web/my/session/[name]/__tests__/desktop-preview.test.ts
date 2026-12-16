import { describe, expect, it } from "bun:test";
import {
  DESKTOP_PRIVACY,
  DESKTOP_UNSUPPORTED,
  desktopErrorView,
  desktopGeometryText,
  desktopReducer,
  desktopStatusText,
  initialDesktopState,
  parseDesktopEvent,
  regionArg,
  regionFromDrag,
  type DesktopState,
} from "../desktop-preview";

const geometry = { region: { x: 0, y: 0, width: 1512, height: 982 }, pixels: { w: 1280, h: 800 } };
const frame = (seq = 1) => ({ type: "frame" as const, seq, mime: "image/jpeg", data: "AAAA", geometry });
const live = (seq = 1): DesktopState => desktopReducer(initialDesktopState, frame(seq));

describe("desktop-preview: parseDesktopEvent", () => {
  it("tells a frame from a heartbeat by shape (a frame carries the JPEG)", () => {
    expect(parseDesktopEvent({ seq: 1, ts: 400, mime: "image/jpeg", data: "AAAA", ...geometry })).toEqual(frame());
    expect(parseDesktopEvent({ seq: 1, ts: 1600, ...geometry })).toEqual({ type: "heartbeat", seq: 1, geometry });
  });

  it("an error payload becomes an error event; junk is dropped", () => {
    expect(parseDesktopEvent({ error: "screencapture failed" })).toEqual({ type: "error", message: "screencapture failed" });
    for (const junk of [null, 3, "x", {}, { seq: "1" }]) expect(parseDesktopEvent(junk)).toBeNull();
  });

  it("drops a region or pixels that is not a positive integer rectangle", () => {
    const parsed = parseDesktopEvent({ seq: 1, data: "AAAA", region: { x: 0, y: 0, width: 0, height: 10 }, pixels: { w: 0, h: 5 } });
    expect(parsed).toMatchObject({ type: "frame", geometry: { region: null, pixels: null } });
  });
});

describe("desktop-preview: reducer", () => {
  it("a frame goes live with a data URL; a heartbeat never replaces the image", () => {
    const s = live();
    expect(s.status).toBe("live");
    expect(s.frame!.dataUrl).toBe("data:image/jpeg;base64,AAAA");
    const beat = desktopReducer(s, { type: "heartbeat", seq: 1, geometry });
    expect(beat.quiet).toBe(true);
    expect(beat.frame).toBe(s.frame); // same reference: the image is not repainted
    expect(desktopStatusText(beat)).toBe("live · seq 1 · no change");
  });

  it("a heartbeat before any frame changes nothing", () => {
    const s = desktopReducer(initialDesktopState, { type: "heartbeat", seq: 0, geometry });
    expect(s).toBe(initialDesktopState);
  });

  it("stop keeps the last frame and does not reconnect", () => {
    const s = desktopReducer(live(3), { type: "stop" });
    expect([s.status, s.frame!.seq]).toEqual(["stopped", 3]);
    expect(desktopStatusText(s)).toBe("Stopped · last frame seq 3");
    // A later disconnect must not move a stopped stream back into retrying.
    expect(desktopReducer(s, { type: "disconnect" }).status).toBe("stopped");
  });

  it("501 is unsupported (no retry); other HTTP errors are errors", () => {
    const unsupported = desktopReducer(initialDesktopState, { type: "httpError", status: 501 });
    expect(unsupported.status).toBe("unsupported");
    expect(desktopErrorView(unsupported)?.title).toBe(DESKTOP_UNSUPPORTED);
    expect(desktopErrorView(unsupported)?.hint).toContain("Pick on page");
    const failed = desktopReducer(initialDesktopState, { type: "httpError", status: 500 });
    expect([failed.status, failed.error]).toEqual(["error", "The desktop stream answered HTTP 500."]);
  });

  it("a disconnect only flags a retry while the stream is meant to run", () => {
    expect(desktopReducer(live(), { type: "disconnect" }).reconnecting).toBe(true);
    expect(desktopStatusText(desktopReducer(live(), { type: "disconnect" }))).toBe("live · seq 1 · reconnecting…");
    expect(desktopReducer(desktopReducer(live(), { type: "disconnect" }), { type: "open" }).reconnecting).toBe(false);
  });

  it("an error payload shows the permission hint only when the message lacks one", () => {
    const withHint = desktopReducer(live(), { type: "error", message: "screencapture failed (exit 1): could not create image from display. Grant Screen Recording…" });
    expect(desktopErrorView(withHint)?.hint).toBeUndefined();
    const without = desktopReducer(live(), { type: "error", message: "boom" });
    expect(desktopErrorView(without)?.hint).toContain("Screen Recording");
  });
});

describe("desktop-preview: geometry", () => {
  it("the readout shows points and pixels, and says when the region is unknown", () => {
    expect(desktopGeometryText(geometry)).toBe("1512×982 pt → 1280×800 px");
    expect(desktopGeometryText({ region: null, pixels: { w: 1280, h: 800 } })).toBe("1280×800 px (region unknown)");
    expect(desktopGeometryText({ region: null, pixels: null })).toBe("");
  });

  it("a drag maps to points with the measured scale, at 1x and 2x", () => {
    const displayed = { w: 1280, h: 800 };
    const drag = { x: 100, y: 50, w: 200, h: 100 };
    // Retina: 1512 points over 1280 px.
    expect(regionArg(regionFromDrag(drag, displayed, geometry)!)).toBe("118,61,236,123");
    // Non-Retina: the region is exactly the pixels.
    expect(regionArg(regionFromDrag(drag, displayed, { region: { x: 0, y: 0, width: 1280, height: 800 }, pixels: { w: 1280, h: 800 } })!)).toBe("100,50,200,100");
  });

  it("no drag mapping without both region and pixels (the drag stays off)", () => {
    expect(regionFromDrag({ x: 0, y: 0, w: 10, h: 10 }, { w: 1280, h: 800 }, { region: null, pixels: { w: 1280, h: 800 } })).toBeNull();
    expect(regionFromDrag({ x: 0, y: 0, w: 10, h: 10 }, { w: 1280, h: 800 }, { region: { x: 0, y: 0, width: 100, height: 100 }, pixels: null })).toBeNull();
    expect(regionFromDrag({ x: 0, y: 0, w: 10, h: 10 }, { w: 0, h: 0 }, geometry)).toBeNull();
  });

  it("a drag at the far edge never leaves the captured region", () => {
    const r = regionFromDrag({ x: 1270, y: 790, w: 400, h: 400 }, { w: 1280, h: 800 }, geometry)!;
    expect(r.x + r.width).toBeLessThanOrEqual(1512);
    expect(r.y + r.height).toBeLessThanOrEqual(982);
    expect(r.width).toBeGreaterThan(0);
  });

  it("the privacy copy names the whole desktop", () => {
    expect(DESKTOP_PRIVACY).toContain("Everything on screen");
    expect(DESKTOP_PRIVACY).toContain("macOS only");
  });
});
