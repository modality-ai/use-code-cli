import { describe, expect, it } from "bun:test";
import { desktopErrorView, initialDesktopState } from "../../web/my/session/[name]/desktop-preview";
import { captureDesktop } from "../desktop-capture";
import { missingScreenPermission, SCREEN_NOT_ALLOWED, screenNotAllowedMessage } from "../screen-permission";

const fails = async () => ({ exitCode: 1, stderr: "could not create image from display" });

describe("a capture without permission", () => {
  it("says so only when macOS says so", async () => {
    expect(await missingScreenPermission(async () => ({ screenRecording: false }))).toStartWith(SCREEN_NOT_ALLOWED);
    for (const screenRecording of [true, null]) expect(await missingScreenPermission(async () => ({ screenRecording }))).toBeNull();
  });

  it("gives the steps for the app or for a terminal", () => {
    expect(screenNotAllowedMessage("/Applications/x.app/Contents/MacOS/use-code-cli")).toContain("Allow Screenshots (Screen Recording)…");
    expect(screenNotAllowedMessage("/opt/homebrew/bin/bun")).toContain("terminal app that started this server");
  });

  it("replaces the unclear words of screencapture, and becomes the title on the capture page", async () => {
    const message = screenNotAllowedMessage();
    const shot = await captureDesktop("/x.png", undefined, fails, undefined, async () => message);
    expect(shot).toEqual({ success: false, error: message });
    expect(desktopErrorView({ ...initialDesktopState, status: "error", error: message })).toMatchObject({ title: SCREEN_NOT_ALLOWED });
    const other = await captureDesktop("/x.png", undefined, fails, undefined, async () => null);
    expect(other).toMatchObject({ success: false, error: expect.stringContaining("could not create image") });
  });
});
