import { describe, expect, it } from "bun:test";
import { SCREEN_RECORDING_HINT } from "../../../../../lib/desktop-capture";
import { inTurn } from "../../../../../lib/__tests__/named-cases";
import {
  DESKTOP_UNSUPPORTED,
  desktopErrorView,
  desktopGeometryText,
  desktopReducer,
  desktopStatusText,
  initialDesktopState,
  parseDesktopEvent,
  boxFromRegion,
  centeredRegion,
  containedBox,
  dragBox,
  nudgeRegion,
  moveRegion,
  resizeRegion,
  HANDLES,
  regionArg,
  regionFromDrag,
  regionLabel,
  regionDraftLabel,
  desktopMessage,
  desktopSeeCommand,
  desktopCaptureBody,
  desktopStreamUrl,
  displayRegionNote,
  parseSpacesReply,
  captureMenu,
  findCaptureOption,
  spaceShotNote,
  spaceRecaptureLabel,
  windowLabel,
  parseSpaceWindowsReply,
  desktopWindowMessage,
  type DesktopState,
} from "../desktop-preview";

const geometry = { region: { x: 0, y: 0, width: 1512, height: 982 }, pixels: { w: 1280, h: 800 } };
const frame = (seq = 1) => ({ type: "frame" as const, seq, mime: "image/jpeg", data: "AAAA", geometry });
const live = (seq = 1): DesktopState => desktopReducer(initialDesktopState, frame(seq));

describe("desktop-preview: parseDesktopEvent", () => {
  it("parseDesktopEvent: frame, heartbeat, error; junk and bad geometry are dropped", () => inTurn({
    "tells a frame from a heartbeat by shape (a frame carries the JPEG)": () => {
      expect(parseDesktopEvent({ seq: 1, ts: 400, mime: "image/jpeg", data: "AAAA", ...geometry })).toEqual(frame());
      expect(parseDesktopEvent({ seq: 1, ts: 1600, ...geometry })).toEqual({ type: "heartbeat", seq: 1, geometry });
    },
    "an error payload becomes an error event; junk is dropped": () => {
      expect(parseDesktopEvent({ error: "screencapture failed" })).toEqual({ type: "error", message: "screencapture failed" });
      for (const junk of [null, 3, "x", {}, { seq: "1" }]) expect(parseDesktopEvent(junk)).toBeNull();
    },
    "drops a region or pixels that is not a positive integer rectangle": () => {
      const parsed = parseDesktopEvent({ seq: 1, data: "AAAA", region: { x: 0, y: 0, width: 0, height: 10 }, pixels: { w: 0, h: 5 } });
      expect(parsed).toMatchObject({ type: "frame", geometry: { region: null, pixels: null } });
    },
  }));

});

describe("desktop-preview: reducer", () => {
  it("a frame goes live; a heartbeat never replaces the image, nor starts one", () => inTurn({
    "a frame goes live with a data URL; a heartbeat never replaces the image": () => {
      const s = live();
      expect(s.status).toBe("live");
      expect(s.frame!.dataUrl).toBe("data:image/jpeg;base64,AAAA");
      const beat = desktopReducer(s, { type: "heartbeat", seq: 1, geometry });
      expect(beat.quiet).toBe(true);
      expect(beat.frame).toBe(s.frame); // same reference: the image is not repainted
      expect(desktopStatusText(beat)).toBe("live · seq 1 · no change");
    },
    "a heartbeat before any frame changes nothing": () => {
      const s = desktopReducer(initialDesktopState, { type: "heartbeat", seq: 0, geometry });
      expect(s).toBe(initialDesktopState);
    },
  }));

  it("stop keeps the last frame and does not reconnect", () => {
    const s = desktopReducer(live(3), { type: "stop" });
    expect([s.status, s.frame!.seq]).toEqual(["stopped", 3]);
    expect(desktopStatusText(s)).toBe("Stopped · last frame seq 3");
    // A later disconnect must not move a stopped stream back into retrying.
    expect(desktopReducer(s, { type: "disconnect" }).status).toBe("stopped");
  });

  it("errors: 501 is final, others are errors, and the permission hint shows once", () => inTurn({
    "501 is unsupported (no retry); other HTTP errors are errors": () => {
      const unsupported = desktopReducer(initialDesktopState, { type: "httpError", status: 501 });
      expect(unsupported.status).toBe("unsupported");
      expect(desktopErrorView(unsupported)?.title).toBe(DESKTOP_UNSUPPORTED);
      expect(desktopErrorView(unsupported)?.hint).toContain("Pick on page");
      const failed = desktopReducer(initialDesktopState, { type: "httpError", status: 500 });
      expect([failed.status, failed.error]).toEqual(["error", "The desktop stream answered HTTP 500."]);
    },
    "an error payload shows the permission hint only when the message lacks one": () => {
      const withHint = desktopReducer(live(), { type: "error", message: "screencapture failed (exit 1): could not create image from display. Grant Screen Recording…" });
      expect(desktopErrorView(withHint)?.hint).toBeUndefined();
      const without = desktopReducer(live(), { type: "error", message: "boom" });
      // The CLI's own hint, not a second copy that could drift.
      expect(desktopErrorView(without)?.hint).toBe(SCREEN_RECORDING_HINT);
    },
  }));

  it("a disconnect only flags a retry while the stream is meant to run", () => {
    expect(desktopReducer(live(), { type: "disconnect" }).reconnecting).toBe(true);
    expect(desktopStatusText(desktopReducer(live(), { type: "disconnect" }))).toBe("live · seq 1 · reconnecting…");
    expect(desktopReducer(desktopReducer(live(), { type: "disconnect" }), { type: "open" }).reconnecting).toBe(false);
  });

});

describe("desktop-preview: status copy", () => {
  it("names every state in the plan's words", () => {
    expect(desktopStatusText(initialDesktopState)).toBe("Starting desktop capture…");
    expect(desktopStatusText(live(3))).toBe("live · seq 3");
    expect(desktopStatusText(desktopReducer(live(3), { type: "heartbeat", seq: 3, geometry }))).toBe("live · seq 3 · no change");
    expect(desktopStatusText(desktopReducer(live(3), { type: "stop" }))).toBe("Stopped · last frame seq 3");
    expect(desktopStatusText(desktopReducer(live(3), { type: "disconnect" }))).toBe("live · seq 3 · reconnecting…");
    expect(desktopStatusText(desktopReducer(initialDesktopState, { type: "httpError", status: 501 }))).toBe(DESKTOP_UNSUPPORTED);
  });
});

describe("desktop-preview: geometry", () => {
  it("the readouts: geometry and region", () => inTurn({
    "the readout shows points and pixels, and says when the region is unknown": () => {
      expect(desktopGeometryText(geometry)).toBe("1512×982 pt → 1280×800 px");
      expect(desktopGeometryText({ region: null, pixels: { w: 1280, h: 800 } })).toBe("1280×800 px (region unknown)");
      expect(desktopGeometryText({ region: null, pixels: null })).toBe("");
    },
    "the region label is full screen or x,y · w×h": () => {
      expect(regionLabel(null)).toBe("Region: full screen");
      expect(regionLabel({ x: 10, y: 20, width: 300, height: 200 })).toBe("Region: 10,20 · 300×200");
      // The draft line matches the selection tag exactly.
      expect(regionDraftLabel({ x: 10, y: 20, width: 300, height: 200 })).toBe("Region: 10,20,300,200");
    },
  }));

  it("a drag maps to region points: scaled, clamped, and off without a measured scale", () => inTurn({
    "a drag maps to points with the measured scale, at 1x and 2x": () => {
      const displayed = { w: 1280, h: 800 };
      const drag = { x: 100, y: 50, w: 200, h: 100 };
      // Retina: 1512 points over 1280 px.
      expect(regionArg(regionFromDrag(drag, displayed, geometry)!)).toBe("118,61,236,123");
      // Non-Retina: the region is exactly the pixels.
      expect(regionArg(regionFromDrag(drag, displayed, { region: { x: 0, y: 0, width: 1280, height: 800 }, pixels: { w: 1280, h: 800 } })!)).toBe("100,50,200,100");
    },
    "no drag mapping without both region and pixels (the drag stays off)": () => {
      expect(regionFromDrag({ x: 0, y: 0, w: 10, h: 10 }, { w: 1280, h: 800 }, { region: null, pixels: { w: 1280, h: 800 } })).toBeNull();
      expect(regionFromDrag({ x: 0, y: 0, w: 10, h: 10 }, { w: 1280, h: 800 }, { region: { x: 0, y: 0, width: 100, height: 100 }, pixels: null })).toBeNull();
      expect(regionFromDrag({ x: 0, y: 0, w: 10, h: 10 }, { w: 0, h: 0 }, geometry)).toBeNull();
    },
    "a drag at the far edge never leaves the captured region": () => {
      const r = regionFromDrag({ x: 1270, y: 790, w: 400, h: 400 }, { w: 1280, h: 800 }, geometry)!;
      expect(r.x + r.width).toBeLessThanOrEqual(1512);
      expect(r.y + r.height).toBeLessThanOrEqual(982);
      expect(r.width).toBeGreaterThan(0);
    },
    "a drag that starts outside the picture is shortened, not shifted": () => {
      // 50 px of the drag are left of the image: only 0..150 px is real.
      const r = regionFromDrag({ x: -50, y: 0, w: 200, h: 100 }, { w: 1280, h: 800 }, { region: { x: 0, y: 0, width: 1280, height: 800 }, pixels: { w: 1280, h: 800 } })!;
      expect(regionArg(r)).toBe("0,0,150,100");
    },
    "a drag on an already-cropped frame lands inside that region, at 1x and 2x": () => {
      // ?region=100,200,400,300 captured at 2x: the JPEG is 800x600 px, shown at 400x300.
      const retina = { region: { x: 100, y: 200, width: 400, height: 300 }, pixels: { w: 800, h: 600 } };
      expect(regionArg(regionFromDrag({ x: 40, y: 30, w: 200, h: 150 }, { w: 400, h: 300 }, retina)!)).toBe("140,230,200,150");
      // Same region at 1x: 400x300 px, shown at 200x150 -> every displayed px is 2 points.
      const plain = { region: { x: 100, y: 200, width: 400, height: 300 }, pixels: { w: 400, h: 300 } };
      expect(regionArg(regionFromDrag({ x: 20, y: 15, w: 100, h: 75 }, { w: 200, h: 150 }, plain)!)).toBe("140,230,200,150");
    },
  }));

  it("boxes on the picture: letterbox, drag direction, and back from a region", () => inTurn({
    "containedBox finds the painted image inside a letterboxed element": () => {
      // A 1280x800 JPEG in a 1000x800 box: 1000x625, centred vertically.
      expect(containedBox({ w: 1000, h: 800 }, { w: 1280, h: 800 })).toEqual({ x: 0, y: 87.5, w: 1000, h: 625 });
      expect(containedBox({ w: 0, h: 0 }, { w: 1280, h: 800 })).toBeNull();
    },
    "dragBox normalises any drag direction and clamps to the picture": () => {
      expect(dragBox({ x: 300, y: 200 }, { x: 100, y: 50 }, { w: 640, h: 400 })).toEqual({ x: 100, y: 50, w: 200, h: 150 });
      expect(dragBox({ x: 600, y: 380 }, { x: 900, y: 900 }, { w: 640, h: 400 })).toEqual({ x: 600, y: 380, w: 40, h: 20 });
    },
    "boxFromRegion is the inverse used to draw the selection": () => {
      expect(boxFromRegion({ x: 378, y: 246, width: 756, height: 491 }, { w: 1512, h: 982 }, geometry.region)).toEqual({ x: 378, y: 246, w: 756, h: 491 });
      expect(boxFromRegion({ x: 140, y: 230, width: 200, height: 150 }, { w: 400, h: 300 }, { x: 100, y: 200, width: 400, height: 300 })).toEqual({ x: 40, y: 30, w: 200, h: 150 });
      expect(boxFromRegion({ x: 0, y: 0, width: 10, height: 10 }, { w: 400, h: 300 }, null)).toBeNull();
    },
  }));

  it("keyboard editing moves and resizes inside the captured region", () => {
    const bounds = { x: 0, y: 0, width: 1512, height: 982 };
    const start = centeredRegion(bounds);
    expect(start).toEqual({ x: 378, y: 246, width: 756, height: 491 });
    expect(nudgeRegion(start, bounds, "ArrowRight", false)).toEqual({ ...start, x: 388 });
    expect(nudgeRegion(start, bounds, "ArrowDown", true)).toEqual({ ...start, height: 501 });
    // Never past an edge, never smaller than one step.
    expect(nudgeRegion({ x: 1500, y: 0, width: 12, height: 10 }, bounds, "ArrowRight", false).x).toBe(1500);
    expect(nudgeRegion({ x: 0, y: 0, width: 12, height: 10 }, bounds, "ArrowLeft", true).width).toBe(10);
    expect(nudgeRegion({ x: 1500, y: 0, width: 12, height: 10 }, bounds, "ArrowRight", true).width).toBe(12);
  });

  it("a chosen display is named in the command line, the stream URL and the capture body", () => inTurn({
    "the re-capture command always names the display, and the region only when one is applied": () => {
      expect(desktopSeeCommand(null, 1)).toBe("use-code-cli see --desktop --display 1");
      expect(desktopSeeCommand({ x: 10, y: 20, width: 300, height: 200 }, 1)).toBe("use-code-cli see --desktop --display 1 --region 10,20,300,200");
    },
    "a chosen display is named in the command line, the stream URL and the capture body": () => {
      const r = { x: 10, y: 20, width: 300, height: 200 };
      expect(desktopSeeCommand(null, 2)).toBe("use-code-cli see --desktop --display 2");
      expect(desktopSeeCommand(r, 2)).toBe("use-code-cli see --desktop --display 2 --region 10,20,300,200");
      expect(desktopStreamUrl(null, 1)).toBe("/my/api/see/desktop/stream?display=1");
      expect(desktopStreamUrl(r, 1)).toBe("/my/api/see/desktop/stream?region=10,20,300,200&display=1");
      expect(desktopStreamUrl(null, 2)).toBe("/my/api/see/desktop/stream?display=2");
      expect(desktopStreamUrl(r, 2)).toBe("/my/api/see/desktop/stream?region=10,20,300,200&display=2");
      expect(desktopCaptureBody(null, 1)).toEqual({ display: 1 });
      expect(desktopCaptureBody(r, 2)).toEqual({ region: "10,20,300,200", display: 2 });
    },
  }));

  it("desktopMessage: exact blocks with a picture, without one, and for a Space", () => inTurn({
    "task 5: a region capture with its picture is the 4-line labeled block": () => {
      expect(desktopMessage({ x: 10, y: 20, width: 300, height: 200 }, 1, null, "/u/desk.png")).toBe(
        [
          "Desktop capture (from the desktop preview):",
          "- Screenshot: [image: /u/desk.png]",
          "- Re-capture: to take this picture again, run: use-code-cli see --desktop --display 1 --region 10,20,300,200",
          "- Where: display 1",
        ].join("\n"),
      );
    },
    "task 5: no picture (attach failed) => no Screenshot line, and the run line does not claim one": () => {
      expect(desktopMessage(null, 1)).toBe(
        "Desktop capture (from the desktop preview):\n- Re-capture: to take this picture, run: use-code-cli see --desktop --display 1\n- Where: display 1",
      );
    },
    "a Space capture's block records the Space on the Where line and says the CLI never switches": () => {
      expect(desktopMessage(null, 1, 2)).toBe(
        [
          "Desktop capture (from the desktop preview):",
          "- Re-capture: the CLI captures whichever space is showing and never switches spaces; to capture display 1 as it is now, run: use-code-cli see --desktop --display 1",
          "- Where: display 1, space 2",
        ].join("\n"),
      );
    },
  }));

  it("task 5: no backticks and no leading ! in any desktop block", () => {
    const blocks = [
      desktopMessage({ x: 1, y: 2, width: 3, height: 4 }, 2, 3, "/u/d.png"),
      desktopMessage(null, 1),
      desktopWindowMessage(1, 2, "Safari", "/u/w.png"),
      desktopWindowMessage(1, 2, ""),
    ];
    for (const b of blocks) {
      expect(b).not.toContain("`");
      expect(b).not.toContain("!use-code-cli");
      for (const l of b.split("\n")) expect(l.startsWith("!")).toBe(false);
    }
  });

  it("parseSpacesReply keeps well-formed displays/Spaces; missing Spaces are [], missing permissions null", () => {
    const ok = { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 } };
    const sp = { index: 1, uuid: "a", current: true };
    expect(parseSpacesReply({ success: true, displays: [{ ...ok, spaces: [sp, { uuid: "x" }] }, { index: "2" }, { ...ok, index: 2, origin: { x: "1" } }], permissions: {} })).toEqual({
      displays: [{ ...ok, spaces: [sp] }, { ...ok, index: 2, origin: null, spaces: [] }],
      permissions: { screenRecording: null },
    });
    expect(parseSpacesReply({ success: false, error: "macOS only" })).toBeNull();
    expect(parseSpacesReply(null)).toBeNull();
  });

  describe("captureMenu (screen / Space menu)", () => {
    const d1 = { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 }, spaces: [{ index: 1, uuid: "a", current: true }, { index: 2, uuid: "b", current: false }] };
    const d2 = { index: 2, name: "DELL", width: 2560, height: 1440, origin: null, spaces: [] };
    const granted = { screenRecording: true };
    const rows = (menu: ReturnType<typeof captureMenu>) => menu.groups.map((g) => [g.label, g.options.map((o) => [o.value, o.label, o.otherSpace, o.disabled])]);

    it("captureMenu: Spaces then the whole screen; other Spaces need Screen Recording", () => inTurn({
      "per display: each Space (current marked), then whole screen; Space-less displays keep phase 1; no merged option": () => {
        const menu = captureMenu([d1, d2], granted);
        expect(rows(menu)).toEqual([
          ["Display 1 (Color LCD, 1512×982)", [["1:1", "Display 1 space 1 · current", true, false], ["1:2", "Display 1 space 2", true, false], ["1", "Display 1 whole screen", false, false]]],
          ["Display 2 (DELL, 2560×1440)", [["2", "Display 2 · current screen", false, false]]],
        ]);
        expect(findCaptureOption(menu, "all")).toBeNull();
        expect(menu.hasOtherSpaces).toBe(true);
        expect(findCaptureOption(menu, "1:1")!.choice).toEqual({ display: 1, space: 1 });
        expect(findCaptureOption(menu, "1:2")!.choice).toEqual({ display: 1, space: 2 });
      },
      "without Screen Recording, other Spaces stay listed but disabled, with the reason in the label": () => {
        for (const permissions of [{ screenRecording: false }, { screenRecording: null }, null]) {
          const menu = captureMenu([d1], permissions);
          expect(rows(menu)[0]![1]).toEqual([
            ["1:1", "Display 1 space 1 · current", true, false],
            ["1:2", "Display 1 space 2 (Needs Screen Recording permission)", true, true],
            ["1", "Display 1 whole screen", false, false],
          ]);
        }
      },
      "one Space only: no other Space, no Space privacy line needed": () => {
        expect(captureMenu([{ ...d1, spaces: [d1.spaces[0]!] }], granted).hasOtherSpaces).toBe(false);
      },
    }));

    it("the window note: capturing, captured (no switch), or the server's own failure with a retry", () => {
      expect(spaceShotNote({ status: "failed", space: 2, error: "Could not capture that window: x.", window: "Notes" })).toBe("Could not capture that window: x.");
      expect(spaceRecaptureLabel("Notes")).toBe("Capture Notes again");
    });
  });

  it("displayRegionNote: only a chosen display without an origin explains itself", () => {
    const list = [{ index: 1, name: "A", width: 1, height: 1, origin: { x: 0, y: 0 } }, { index: 2, name: "B", width: 1, height: 1, origin: null }];
    expect(displayRegionNote(list, 1)).toBeNull();
    // The main display's origin is known even before (or without) a listing.
    expect(displayRegionNote(null, 1)).toBeNull();
    expect(displayRegionNote(list, 2)).toBe("Region selection is unavailable on screen 2: its position on the desktop could not be read.");
  });

  it("a region change marks the frame stale until a new frame arrives; a plain restart does not", () => {
    const stale = desktopReducer(live(4), { type: "start", regionChanged: true });
    expect(stale.stale).toBe(true);
    expect(stale.frame?.seq).toBe(4);
    expect(desktopReducer(stale, { type: "heartbeat", seq: 4, geometry }).stale).toBe(true);
    expect(desktopReducer(stale, frame(1)).stale).toBe(false);
    expect(desktopReducer(live(4), { type: "start" }).stale).toBe(false);
  });

});

describe("desktop-preview: windows from another Space (no switch)", () => {
  it("labels a window by app and title, falling back to the app or its id", () => {
    expect(windowLabel({ id: 1, app: "Safari", title: "Docs" })).toBe("Safari — Docs");
    expect(windowLabel({ id: 2, app: "Notes", title: "" })).toBe("Notes");
    expect(windowLabel({ id: 3, app: "", title: "" })).toBe("Window 3");
  });

  it("parseSpaceWindowsReply: the list, the server's own failure, or null", () => {
    expect(parseSpaceWindowsReply({ success: true, windows: [{ id: 1, app: "A", title: "T", width: 2, height: 3 }, { id: "x" }] })).toEqual({ success: true, windows: [{ id: 1, app: "A", title: "T", width: 2, height: 3 }] });
    expect(parseSpaceWindowsReply({ success: false, error: "Can't tell which windows are on space 2: x." })).toEqual({ success: false, error: "Can't tell which windows are on space 2: x." });
    expect(parseSpaceWindowsReply(null)).toBeNull();
  });

  it("the note and the Add line name the window, and say no switch happened", () => {
    expect(spaceShotNote({ status: "capturing", space: 2, window: "Safari — Docs" })).toBe("Capturing Safari — Docs from space 2…");
    expect(spaceShotNote({ status: "captured", space: 2, display: 1, path: "/p", url: "/u", window: "Safari — Docs", app: "Safari" })).toBe("Captured Safari — Docs from space 2 without switching. Add to message attaches it.");
    expect(desktopWindowMessage(1, 2, "Safari", "/u/w.png")).toBe(
      [
        "Window capture (from the desktop preview):",
        "- Screenshot: [image: /u/w.png]",
        "- Where: display 1, space 2, window: Safari",
        "- Note: the CLI cannot re-capture a single window or switch spaces; for the whole display as it is now, run: use-code-cli see --desktop --display 1",
      ].join("\n"),
    );
    expect(desktopWindowMessage(1, 2, "")).toContain("- Where: display 1, space 2, window: unnamed");
    expect(desktopWindowMessage(1, 2, "")).not.toContain("- Screenshot:");
  });
});

describe("moveRegion / resizeRegion (§2.3, D17)", () => {
  const bounds = { x: 0, y: 0, width: 1000, height: 800 };
  const r = { x: 200, y: 150, width: 300, height: 200 };

  it("moveRegion clamps at each edge and keeps the size", () => {
    expect(moveRegion(r, -9999, 0, bounds)).toEqual({ ...r, x: 0 });
    expect(moveRegion(r, 9999, 0, bounds)).toEqual({ ...r, x: 700 });
    expect(moveRegion(r, 0, -9999, bounds)).toEqual({ ...r, y: 0 });
    expect(moveRegion(r, 0, 9999, bounds)).toEqual({ ...r, y: 600 });
    // inside: rounded to whole region units
    expect(moveRegion(r, 10.4, -20.6, bounds)).toEqual({ ...r, x: 210, y: 129 });
    expect(moveRegion(r, 10, 10, bounds)).toMatchObject({ width: 300, height: 200 });
  });

  it("resizeRegion: only the handle's own edges move, down to the minimum and up to the bounds", () => inTurn({
    "resizeRegion: each handle keeps the opposite edges fixed": () => {
      const min = { width: 48, height: 38 };
      const right = r.x + r.width;
      const bottom = r.y + r.height;
      for (const handle of HANDLES) {
        const out = resizeRegion(r, handle, 20, 20, bounds, min);
        if (handle.includes("w")) expect(out.x + out.width).toBe(right);
        else expect(out.x).toBe(r.x);
        if (handle.includes("n")) expect(out.y + out.height).toBe(bottom);
        else expect(out.y).toBe(r.y);
        // only the handle's own edges moved
        if (!handle.includes("w")) expect(out.x).toBe(r.x);
        if (!handle.includes("e")) expect(out.x + out.width).toBe(right);
        if (!handle.includes("n")) expect(out.y).toBe(r.y);
        if (!handle.includes("s")) expect(out.y + out.height).toBe(bottom);
      }
    },
    "resizeRegion respects the minimum and never flips": () => {
      const min = { width: 48, height: 38 };
      // drag the se handle far past the nw corner
      const se = resizeRegion(r, "se", -9999, -9999, bounds, min);
      expect(se.width).toBe(min.width);
      expect(se.height).toBe(min.height);
      expect(se.x).toBe(r.x);
      expect(se.y).toBe(r.y);
      // and the nw handle far past the se corner stops at the minimum too
      const nw = resizeRegion(r, "nw", 9999, 9999, bounds, min);
      expect(nw.width).toBe(min.width);
      expect(nw.height).toBe(min.height);
      expect(nw.x + nw.width).toBe(r.x + r.width);
      expect(nw.y + nw.height).toBe(r.y + r.height);
      // an edge handle only shrinks its own axis
      const e = resizeRegion(r, "e", -9999, 9999, bounds, min);
      expect(e.height).toBe(r.height);
      expect(e.width).toBe(min.width);
    },
    "resizeRegion respects the bounds": () => {
      const min = { width: 48, height: 38 };
      const se = resizeRegion(r, "se", 9999, 9999, bounds, min);
      expect(se.x + se.width).toBe(bounds.width);
      expect(se.y + se.height).toBe(bounds.height);
      const nw = resizeRegion(r, "nw", -9999, -9999, bounds, min);
      expect(nw.x).toBe(bounds.x);
      expect(nw.y).toBe(bounds.y);
    },
  }));

});
