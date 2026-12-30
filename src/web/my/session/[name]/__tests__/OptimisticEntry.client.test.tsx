import { afterEach, describe, expect, it, mock } from "bun:test";
import { render, act, cleanIt } from "reshow-unit";
import React from "react";
import OptimisticEntryRow, { type OptimisticEntry } from "../OptimisticEntry.client";
import { inTurn } from "../../../../../lib/__tests__/named-cases";
afterEach(() => cleanIt({ withoutJsdom: true }));

const entry = (over: Partial<OptimisticEntry> = {}): OptimisticEntry => ({
  localId: "optimistic-1",
  sendId: "0a4e8c1e-4f7b-4a39-9d1c-3f0c5a7e2b11",
  text: "hello",
  baseCount: 0,
  status: "sending",
  ...over,
});

const renderRow = (over: Partial<OptimisticEntry> = {}) => {
  const onRetry = mock((_id: string) => {});
  const onDismiss = mock((_id: string) => {});
  const { container } = render(
    <OptimisticEntryRow entry={entry(over)} onRetry={onRetry} onDismiss={onDismiss} />,
  );
  return { container, onRetry, onDismiss, row: () => container.querySelector("[data-optimistic]") as HTMLElement | null };
};

describe("OptimisticEntryRow", () => {
  it("shows the label, status and body; only the header dims while pending", () => inTurn({
    "renders the user label, status text and body": async () => {
      const { row } = renderRow({ status: "sending" });
      await act();
      expect(row()?.getAttribute("data-role")).toBe("user");
      expect(row()?.getAttribute("data-optimistic")).toBe("optimistic-1");
      expect(row()?.textContent).toContain("❯ You");
      expect(row()?.textContent).toContain("sending…");
      expect(row()?.textContent).toContain("hello");
    },
    "dims only the header while pending and keeps the body at full contrast": async () => {
      const { row } = renderRow({ status: "sent" });
      await act();
      expect(row()?.textContent).toContain("sent");
      expect(row()?.className).not.toContain("opacity-60");
      const header = row()?.querySelector("div");
      expect(header?.className).toContain("opacity-60");
      const body = row()?.querySelector(".entry-body");
      expect(body?.className).not.toContain("opacity");
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("a thumbnail only for an attached image", () => inTurn({
    "renders a thumbnail for an attached image": async () => {
      const { row } = renderRow({ imagePath: "/tmp/.use-code-cli/uploads/shot.png" });
      await act();
      const img = row()?.querySelector("img") as HTMLImageElement | null;
      expect(img?.getAttribute("src")).toBe("/my/api/upload-list/shot.png");
      expect(img?.getAttribute("alt")).toBe("Attached image");
    },
    "renders no thumbnail without an image": async () => {
      const { row } = renderRow();
      await act();
      expect(row()?.querySelector("img")).toBeNull();
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("shows a retry button only when failed and calls onRetry with the id", async () => {
    const pending = renderRow({ status: "sending" });
    await act();
    expect(pending.container.querySelector("button")).toBeNull();

    cleanIt({ withoutJsdom: true });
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

  it("each waiting state says what is true, with the buttons that help", () => inTurn({
    "each waiting state says what is true, with the buttons that help": async () => {
      const show = async (over: Partial<OptimisticEntry>) => {
        cleanIt({ withoutJsdom: true });
        const { container, row } = renderRow(over);
        await act();
        const text = row()!.textContent!;
        return { text, buttons: Array.from(container.querySelectorAll("button"), (b) => b.textContent) };
      };
      const held = { status: "sent", outcome: "held" } as const;
      expect(await show({ ...held })).toEqual({ text: "❯ You queuedhello", buttons: [] });
      expect(await show({ ...held, queue: "queued" })).toEqual({ text: "❯ You queuedhello", buttons: [] });
      for (const queue of ["discarded", "failed"] as const) {
        const lost = await show({ ...held, queue });
        expect(lost.text).toContain("⚠ not delivered");
        expect(lost.buttons).toEqual(["Retry", "Dismiss"]);
        expect((await show({ ...held, queue, status: "sending" })).text).toContain("sending…");
      }
      const late = await show({ status: "sent", outcome: "terminal", overdue: "message" });
      expect(late.text).toContain("Sent, not shown in the transcript yet.");
      expect(late.buttons).toEqual(["Dismiss"]);
      const command = await show({ status: "sent", outcome: "terminal", overdue: "command" });
      expect(command.text).toContain("Sent. A command may leave nothing in the transcript.");
      expect(command.buttons).toEqual(["Dismiss"]);
    },
    "an unsubmitted send explains itself: Dismiss, and no Retry": async () => {
      // Typed at once, or later from the queue: the same row.
      const queued = renderRow({ status: "sent", outcome: "held", queue: "unsubmitted" });
      await act();
      const fromQueue = queued.row()!.innerHTML;
      cleanIt({ withoutJsdom: true });
      const { row, onDismiss } = renderRow({ status: "failed", outcome: "unsubmitted" });
      await act();
      expect(fromQueue).toBe(row()!.innerHTML);
      expect(row()?.textContent).toContain("⚠ failed");
      expect(row()?.textContent).toContain("Typed into the terminal, but Enter was not accepted. Press Enter there.");
      expect(Array.from(row()!.querySelectorAll("button"), (b) => b.textContent)).toEqual(["Dismiss"]);
      await act(() => { row()!.querySelector("button")!.click(); });
      expect(onDismiss).toHaveBeenCalledWith("optimistic-1");
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("Dismiss names its row", async () => {
    const { container, onDismiss } = renderRow({ status: "sent", overdue: "message" });
    await act(() => { container.querySelector("button")!.click(); });
    expect(onDismiss).toHaveBeenCalledWith("optimistic-1");
  });
});
