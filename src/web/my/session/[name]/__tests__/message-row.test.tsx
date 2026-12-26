import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render } from "reshow-unit";
import OptimisticEntryRow, { type OptimisticEntry } from "../OptimisticEntry.client";
import SessionView from "../SessionView.client";
import { readInstruction } from "../../../../../lib/image-attach-text";
import { parseTranscript } from "../../../../../lib/transcript";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";

/**
 * T6: a pending row and the message it becomes are the same row. Each test
 * renders one message both ways and compares the whole markup, minus the few
 * things only a pending row has. A change to one side alone fails here.
 */
const SEND_ID = "0a4e8c1e-4f7b-4a39-9d1c-3f0c5a7e2b11";
const TEXT = "first line\n  <b>second</b> & a_very_long_word_" + "x".repeat(80) + "\n\nlast";
const sse = createSseTestSession();
let originalFetch: typeof fetch;
let originalGetComputedStyle: unknown;
let savedUploads: string | undefined;
let image = "";

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalGetComputedStyle = (globalThis as any).getComputedStyle;
  if (!originalGetComputedStyle) (globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => "" });
  sse.reset();
  globalThis.fetch = sse.fetchMock(async () => ({ json: async () => ({}) }));
  savedUploads = process.env.USE_CODE_CLI_UPLOADS_DIR;
  process.env.USE_CODE_CLI_UPLOADS_DIR = mkdtempSync(join(tmpdir(), "row-uploads-"));
  image = join(process.env.USE_CODE_CLI_UPLOADS_DIR, "shot.png");
  writeFileSync(image, "x");
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  if (originalGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
  else (globalThis as any).getComputedStyle = originalGetComputedStyle;
  if (savedUploads === undefined) delete process.env.USE_CODE_CLI_UPLOADS_DIR;
  else process.env.USE_CODE_CLI_UPLOADS_DIR = savedUploads;
});

/** The row's markup without what only a pending row has, classes in one order. */
function shape(row: HTMLElement): string {
  const copy = row.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("[data-pending-extra], button").forEach((el) => el.remove());
  for (const el of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
    for (const a of ["data-optimistic", "data-status", "data-entry-key"]) el.removeAttribute(a);
    const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter((c) => c && c !== "opacity-60");
    if (classes.length) el.setAttribute("class", classes.sort().join(" "));
  }
  return copy.outerHTML;
}

const pendingRow = async (over: Partial<OptimisticEntry> = {}) => {
  const { container } = render(
    <OptimisticEntryRow
      entry={{ localId: "optimistic-1", sendId: SEND_ID, text: TEXT, baseCount: 0, status: "sent", ...over }}
      onRetry={() => {}}
      onDismiss={() => {}}
    />,
  );
  await act();
  return container.querySelector("[data-optimistic]") as HTMLElement;
};
const recordedRow = async (records: any[]) => {
  const entries = parseTranscript(records.map((r) => JSON.stringify(r)));
  expect(entries).toHaveLength(1);
  const initial = { success: true, data: { name: "alpha", entries, online: true, status: "idle" } } as any;
  const { container } = render(<SessionView name="alpha" initial={initial} />);
  await act();
  return container.querySelector("[data-entry-key]") as HTMLElement;
};

const typed = (text: string) => ({ type: "user", origin: { kind: "human" }, message: { role: "user", content: text } });
const sent = (text: string) => [
  { type: "user", promptHistoryOnly: true, webSendId: SEND_ID, message: { role: "user", content: text } },
  { type: "user", origin: { kind: "peer", from: "unknown", msg_id: SEND_ID }, message: { role: "user", content: text } },
];
const typedWithImage = (text: string) => [
  { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: `[Image #2]${text}` }, { type: "image", source: {} }] } },
  { type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: `[Image: source: ${image}]` }] } },
];

describe("T6: a pending row and its message are one row", () => {
  it("GUARD: a typed message", async () => {
    expect(shape(await pendingRow())).toBe(shape(await recordedRow([typed(TEXT)])));
  });

  it("GUARD: a message sent over the socket", async () => {
    expect(shape(await pendingRow({ outcome: "held" }))).toBe(shape(await recordedRow(sent(TEXT))));
  });

  it("GUARD: a typed message with an image shows the same picture at the same size", async () => {
    const row = await recordedRow(typedWithImage(TEXT));
    expect(row.querySelector("img")?.getAttribute("src")).toBe("/my/api/upload-list/shot.png");
    expect(shape(await pendingRow({ imagePath: image }))).toBe(shape(row));
  });

  it("GUARD: a socket message with an image shows the picture, not talk's added text", async () => {
    const row = await recordedRow(sent(`${TEXT}\n\n[image: ${image}]\n\n${readInstruction([image])}`));
    expect(row.textContent).not.toContain("Read the attached");
    expect(shape(await pendingRow({ imagePath: image }))).toBe(shape(row));
  });

  it("the extras of a pending row are only its status, note and buttons", async () => {
    const row = await pendingRow({ status: "failed", outcome: "unsubmitted" });
    const extras = Array.from(row.querySelectorAll("[data-pending-extra], button"), (el) => el.textContent!.trim());
    expect(extras).toEqual([
      "⚠ failed",
      "Typed into the terminal, but Enter was not accepted. Press Enter there.",
      "Dismiss",
    ]);
    expect(row.hasAttribute("data-entry-key")).toBe(false);
  });

  it('no page file writes "❯ You" itself: the label has one source', () => {
    const dir = join(import.meta.dir, "..");
    const withLabel = readdirSync(dir)
      .filter((f) => /\.tsx?$/.test(f))
      .filter((f) => readFileSync(join(dir, f), "utf8").includes("❯ You"));
    expect(withLabel).toEqual([]);
  });
});
