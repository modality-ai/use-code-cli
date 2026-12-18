import { describe, expect, it } from "bun:test";
import type { DisplayInfo } from "../desktop-capture";
import { listDisplaySpaces, mergeDisplaySpaces, parsePermissions, parseSpacesPrefs } from "../desktop-spaces";

// Every read below is a fake: no process is ever spawned.

const prefs = (monitors: unknown[]) => JSON.stringify({ SpacesDisplayConfiguration: { "Management Data": { Monitors: monitors } } });
const main = {
  "Display Identifier": "Main",
  "Current Space": { ManagedSpaceID: 570, uuid: "B" },
  Spaces: [{ ManagedSpaceID: 4, uuid: "" }, { ManagedSpaceID: 570, uuid: "B" }, { ManagedSpaceID: 248, uuid: "C" }],
};
const dell = { "Display Identifier": "dell-uuid", "Current Space": { ManagedSpaceID: 9 }, Spaces: [{ ManagedSpaceID: 9, uuid: "D" }] };
const collapsed = { "Display Identifier": "gone-uuid", "Collapsed Space": { ManagedSpaceID: 1 } };

describe("parseSpacesPrefs", () => {
  it("reads each monitor's Spaces in order and marks the Current Space", () => {
    expect(parseSpacesPrefs(prefs([main, collapsed, dell]))).toEqual([
      // managedId (ManagedSpaceID) is how SkyLight names a Space for the window -> Space mapping.
      { display: "Main", spaces: [{ index: 1, uuid: "managed-4", current: false, managedId: 4 }, { index: 2, uuid: "B", current: true, managedId: 570 }, { index: 3, uuid: "C", current: false, managedId: 248 }] },
      { display: "dell-uuid", spaces: [{ index: 1, uuid: "D", current: true, managedId: 9 }] },
    ]);
  });

  it("never throws: junk, missing keys and wrong types are []", () => {
    for (const junk of ["", "not json", "null", "[]", "{}", JSON.stringify({ SpacesDisplayConfiguration: { "Management Data": { Monitors: "x" } } }), prefs([{ Spaces: [] }, 5, null])]) {
      expect(parseSpacesPrefs(junk)).toEqual([]);
    }
  });
});

const d1: DisplayInfo = { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 }, uuid: "main-uuid" };
const d2: DisplayInfo = { index: 2, name: "DELL", width: 2560, height: 1440, origin: { x: 1512, y: -458 }, uuid: "DELL-UUID" };

describe("mergeDisplaySpaces / listDisplaySpaces", () => {
  it("Main is display 1; others match by UUID (case-insensitive); unknown is []", () => {
    const merged = mergeDisplaySpaces([d1, d2, { ...d2, index: 3, uuid: undefined }], parseSpacesPrefs(prefs([main, dell])));
    expect(merged.map((d) => d.spaces.length)).toEqual([3, 1, 0]);
  });

  it("reads each display's Spaces from com.apple.spaces", async () => {
    const listed = await listDisplaySpaces([d1, d2], { prefs: async () => prefs([main, dell]) });
    expect(listed.map((d) => d.spaces.length)).toEqual([3, 1]);
  });

  it("unreadable prefs leave spaces [] and never throw", async () => {
    const listed = await listDisplaySpaces([d1], { prefs: async () => { throw new Error("defaults"); } });
    expect(listed).toEqual([{ ...d1, spaces: [] }]);
  });
});

describe("permissions (read-only)", () => {
  it("reads Screen Recording only (window capture needs nothing else); anything unreadable is null", () => {
    expect(parsePermissions('{"screenRecording":true}')).toEqual({ screenRecording: true });
    expect(parsePermissions('{"screenRecording":"yes"}')).toEqual({ screenRecording: null });
    expect(parsePermissions(null)).toEqual({ screenRecording: null });
    expect(parsePermissions("execution error")).toEqual({ screenRecording: null });
  });
});
