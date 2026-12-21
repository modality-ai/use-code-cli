import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render, act } from "reshow-unit";
import OptimisticEntryRow, { type OptimisticEntry } from "../OptimisticEntry.client";

afterEach(() => cleanup());

const entry = (over: Partial<OptimisticEntry> = {}): OptimisticEntry => ({
  localId: "optimistic-1",
  text: "hello",
  baseCount: 0,
  status: "sending",
  ...over,
});

const renderRow = (over: Partial<OptimisticEntry> = {}) => {
  const onRetry = mock((_id: string) => {});
  const { container } = render(
    <OptimisticEntryRow entry={entry(over)} onRetry={onRetry} />,
  );
  return { container, onRetry, row: () => container.querySelector("[data-optimistic]") as HTMLElement | null };
};

describe("OptimisticEntryRow", () => {
  it("renders the user label, status text and body", async () => {
    const { row } = renderRow({ status: "sending" });
    await act();
    expect(row()?.getAttribute("data-role")).toBe("user");
    expect(row()?.getAttribute("data-optimistic")).toBe("optimistic-1");
    expect(row()?.textContent).toContain("❯ You");
    expect(row()?.textContent).toContain("sending…");
    expect(row()?.textContent).toContain("hello");
  });

  it("dims only the header while pending and keeps the body at full contrast", async () => {
    const { row } = renderRow({ status: "sent" });
    await act();
    expect(row()?.textContent).toContain("sent");
    expect(row()?.className).not.toContain("opacity-60");
    const header = row()?.querySelector("div");
    expect(header?.className).toContain("opacity-60");
    const body = row()?.querySelector(".entry-body");
    expect(body?.className).not.toContain("opacity");
  });

  it("renders a thumbnail for an attached image", async () => {
    const { row } = renderRow({ imagePath: "/tmp/.use-code-cli/uploads/shot.png" });
    await act();
    const img = row()?.querySelector("img") as HTMLImageElement | null;
    expect(img?.getAttribute("src")).toBe("/my/api/upload-list/shot.png");
    expect(img?.getAttribute("alt")).toBe("Attached image");
  });

  it("renders no thumbnail without an image", async () => {
    const { row } = renderRow();
    await act();
    expect(row()?.querySelector("img")).toBeNull();
  });

  it("shows a retry button only when failed and calls onRetry with the id", async () => {
    const pending = renderRow({ status: "sending" });
    await act();
    expect(pending.container.querySelector("button")).toBeNull();

    cleanup();
    const failed = renderRow({ status: "failed" });
    await act();
    // Failure is signalled by the warning status text, not row opacity.
    expect(failed.row()?.querySelector("div")?.className).not.toContain("opacity-60");
    expect(failed.row()?.textContent).toContain("⚠ failed");
    const status = failed.row()?.querySelector("span");
    expect(status?.className).toContain("text-orange");
    const btn = failed.container.querySelector("button") as HTMLButtonElement;
    expect(btn?.textContent).toBe("Retry");
    expect(btn?.className).toContain("min-h-10");
    expect(btn?.className).toContain("focus-visible:ring-2");
    await act(() => { btn.click(); });
    expect(failed.onRetry).toHaveBeenCalledWith("optimistic-1");
  });
});
