import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { act, render, waitFor } from "reshow-unit";
import { readLocalAdds, takeScheduleNotice } from "../../schedule-model";
import {
  clearScheduleStorage,
  clickButton,
  query,
  setFieldValue,
  submitButton,
  typeInto,
} from "../../__tests__/helpers";
import ScheduleAddPage from "../ScheduleAddPage.client";

const date = "2026-11-22";
let navigated: string | null = null;
let fetchCalls: Array<{ url: string; method?: string }> = [];
let originalFetch: typeof fetch;

beforeEach(() => {
  navigated = null;
  clearScheduleStorage();
  fetchCalls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    fetchCalls.push({ url: String(input), method: init?.method });
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  clearScheduleStorage();
  globalThis.fetch = originalFetch;
});

const mount = async (project: string | null = "foo") => {
  let result: ReturnType<typeof render>;
  await act(() => {
    result = render(<ScheduleAddPage date={date} project={project ?? undefined} navigate={(href) => { navigated = href; }} />);
  });
  // React.lazy resolves the form chunk asynchronously; wait until Suspense settles.
  await waitFor(() => {
    if (project === null) return true;
    return !result!.container.textContent?.includes("Loading form…");
  });
  await act(async () => {});
  return result!;
};

const submitAndWait = async (container: HTMLElement) => {
  await act(() => { submitButton(container).click(); });
  await waitFor(() => navigated === "/my/schedule");
};

describe("schedule add page", () => {
  it("renders one exit, one heading, and an accessible standalone form", async () => {
    const { container } = await mount();
    const text = container.textContent ?? "";
    const backLinks = [...container.querySelectorAll('a[href="/my/projects?from=schedule-add"]')];
    expect(backLinks.length).toBe(1);
    expect(container.querySelector("h1")?.textContent).toBe("Add schedule item");
    expect(query(container, '[data-testid="selected-project"]')?.textContent).toBe("Project: foo");
    expect(text).not.toContain("Cancel");
    expect(text).not.toContain("New item");
    expect(query(container, '[role="dialog"]')).toBeNull();
    expect(query(container, '[role="tablist"][aria-label="Item type"]')).toBeNull();
    expect(query(container, '[role="group"][aria-label="Item type"]')).not.toBeNull();

    const whatLabel = query(container, 'label[for="schedule-what"]') as HTMLLabelElement;
    expect(whatLabel).not.toBeNull();
    expect(whatLabel.textContent).toBe("What");

    const save = submitButton(container);
    expect(save.textContent).toBe("Add to schedule");
    expect(save.disabled).toBe(true);
    expect(save.getAttribute("aria-describedby")).toBe("schedule-save-hint");
    expect(text).toContain("Enter a title and fix any highlighted fields to continue.");
    expect(save.parentElement?.className).toContain("sticky");
    expect(save.className).toContain("bg-orange");

    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Pay the bills"); });
    expect(save.disabled).toBe(false);
    expect(query(container, "#schedule-save-hint")).toBeNull();
  });

  it("submits a Once item, shows a notice, and navigates back", async () => {
    const { container } = await mount();
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Pay the bills"); });
    await submitAndWait(container);

    expect(fetchCalls).toEqual([{ url: "/my/api/schedule", method: "POST" }]);
    expect(navigated).toBe("/my/schedule");
    const adds = readLocalAdds(date);
    expect(adds.length).toBe(1);
    expect(adds[0]?.title).toBe("Pay the bills");
    expect(adds[0]?.kind).toBe("once");
    expect(adds[0]?.project).toBe("foo");
    expect(adds[0]?.targetDate).toBe(date);
    expect(adds[0]?.item.sessionId).toBe("foo");
    expect(adds[0]?.item.sessionName).toBe("foo");
    expect(adds[0]?.item.href).toBe("/my/project/foo");
    expect(adds[0]?.enabled).toBe(true);
    expect(adds[0]?.item.enabled).toBe(true);
    expect(takeScheduleNotice()).toContain("for foo");
  });

  it("shows an error and does not navigate when the API rejects the save", async () => {
    globalThis.fetch = (async () => ({
      ok: false,
      status: 500,
      json: async () => ({ success: false, error: "store unavailable" }),
    })) as unknown as typeof fetch;
    const { container } = await mount();
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Reject me"); });
    await act(() => { submitButton(container).click(); });
    await waitFor(() => (container.textContent ?? "").includes("Could not save"));
    expect(navigated).toBeNull();
    expect(container.textContent).toContain("store unavailable");
    expect(readLocalAdds(date)).toHaveLength(0);
  });

  it("renders a default-on Enabled switch in both Once and Routine modes", async () => {
    const { container } = await mount();
    const getSwitch = () => query(container, '[role="switch"]') as HTMLButtonElement;
    expect(getSwitch()).not.toBeNull();
    expect(getSwitch().tagName).toBe("BUTTON");
    expect(getSwitch().getAttribute("aria-checked")).toBe("true");
    const labelId = getSwitch().getAttribute("aria-labelledby");
    expect(labelId).not.toBeNull();
    expect(query(container, `#${labelId}`)?.textContent).toBe("Enabled");
    await clickButton(container, "Routine");
    expect(getSwitch().getAttribute("aria-checked")).toBe("true");
    await clickButton(container, "Once");
    expect(getSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("persists enabled=false when the switch is turned off for a Once item", async () => {
    const { container } = await mount();
    await act(() => { (query(container, '[role="switch"]') as HTMLButtonElement).click(); });
    expect((query(container, '[role="switch"]') as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Disabled bill"); });
    await submitAndWait(container);
    const adds = readLocalAdds(date);
    expect(adds.length).toBe(1);
    expect(adds[0]?.enabled).toBe(false);
    expect(adds[0]?.item.enabled).toBe(false);
  });

  it("persists enabled=false when the switch is turned off for a Routine item", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    await act(() => { (query(container, '[role="switch"]') as HTMLButtonElement).click(); });
    expect((query(container, '[role="switch"]') as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Disabled stretch"); });
    await submitAndWait(container);
    const adds = readLocalAdds(date);
    expect(adds.length).toBe(1);
    expect(adds[0]?.kind).toBe("routine");
    expect(adds[0]?.enabled).toBe(false);
    if (adds[0]?.kind === "routine") {
      expect(adds[0].item.enabled).toBe(false);
      expect(adds[0].routine.enabled).toBe(false);
    }
  });

  it("switches to routine fields and a teal Add button", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    const text = container.textContent ?? "";
    expect(text).toContain("Repeats");
    expect(text).toContain("Daily");
    expect(text).toContain("Weekly");
    expect(text).toContain("Cron");
    expect(text).toContain("Time");
    expect(text).toContain("Ends");
    expect(text).toContain("Never");
    expect(text).toContain("Every day at 09:00");
    expect(text).toContain("Next runs");
    expect(text).toContain("Cron equivalent");
    expect(text).toContain("0 9 * * *");
    expect(submitButton(container).className).toContain("bg-accent-collaboration");
  });

  it("renders weekly day pills, summary, and cron equivalent", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    await clickButton(container, "Weekly");
    const text = container.textContent ?? "";
    expect(text).toContain("On");
    expect(text).toContain("Every Mon, Wed, Fri at 09:00");
    expect(text).toContain("Next runs");
    expect(text).toContain("Cron equivalent");
    expect(text).toContain("0 9 * * 1,3,5");
    expect((query(container, 'button[aria-label="Monday"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
    expect((query(container, 'button[aria-label="Sunday"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("false");

    for (const weekday of ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) {
      const button = query(container, `button[aria-label="${weekday}"]`) as HTMLButtonElement;
      expect(button).not.toBeNull();
      expect(button.getAttribute("title")).toBe(weekday);
    }
  });

  it("renders cron chips, live summary, and validation", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    await clickButton(container, "Cron");
    const text = container.textContent ?? "";
    expect(text).toContain("Cron rule");
    expect(text).toContain("* any");
    expect(text).toContain("min");
    expect(text).toContain("hour");
    expect(text).toContain("weekday");
    expect(text).toContain("At 07:30, Monday to Friday");
    expect(text).toContain("Next runs");
    expect(text).toContain("Ends");

    const ruleInput = query(container, "#schedule-cron") as HTMLInputElement;
    expect(ruleInput.value).toBe("30 7 * * 1-5");
    expect(ruleInput.getAttribute("aria-invalid")).toBe("false");
    await act(() => { typeInto(ruleInput, "bad"); });
    expect(ruleInput.getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain("Enter a valid 5-field cron rule");
    expect(submitButton(container).disabled).toBe(true);
  });

  it("validates and stores the routine end date", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Language course"); });
    const ends = query(container, "#schedule-ends") as HTMLSelectElement;
    expect([...ends.options].map((option) => option.value)).toEqual(["Never", "On a date"]);
    expect(container.textContent).not.toContain("After 4 weeks");
    await act(() => { setFieldValue(ends, "On a date"); });

    const endDate = query(container, "#schedule-end-date") as HTMLInputElement;
    expect(endDate.value).toBe(date);
    expect(endDate.getAttribute("min")).toBe(date);
    const endsCard = query(container, '[data-testid="ends-control"]')!;
    expect(endsCard.contains(ends)).toBe(true);
    expect(endsCard.contains(endDate)).toBe(true);
    const dateLabel = query(container, 'label[for="schedule-end-date"]') as HTMLLabelElement;
    expect(dateLabel.textContent).toBe("Ends on date");
    expect(dateLabel.parentElement).toBe(endDate.parentElement);

    await act(() => { setFieldValue(endDate, "2026-11-21"); });
    expect(container.textContent).toContain("Choose today or a later date.");
    expect(endDate.getAttribute("aria-invalid")).toBe("true");
    expect(submitButton(container).disabled).toBe(true);

    await act(() => { setFieldValue(endDate, "2026-12-01"); });
    expect(endDate.getAttribute("aria-invalid")).toBe("false");
    expect(submitButton(container).disabled).toBe(false);
    await submitAndWait(container);

    expect(navigated).toBe("/my/schedule");
    const adds = readLocalAdds(date);
    expect(adds.length).toBe(1);
    expect(adds[0]?.kind).toBe("routine");
    expect(adds[0]?.project).toBe("foo");
    if (adds[0]?.kind === "routine") {
      expect(adds[0].routine.endsOn).toBe("2026-12-01");
      expect(adds[0].routine.sessionId).toBe("foo");
      expect(adds[0].routine.href).toBe("/my/project/foo");
    }
  });

  it("limits routine preview runs to the inclusive end date", async () => {
    const start = new Date();
    start.setSeconds(0, 0);
    start.setMinutes(start.getMinutes() + 1);
    const firstRun = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 9, 0, 0, 0);
    if (firstRun < start) firstRun.setDate(firstRun.getDate() + 1);
    const endRun = new Date(firstRun);
    endRun.setDate(endRun.getDate() + 2);
    const endDate = `${endRun.getFullYear()}-${String(endRun.getMonth() + 1).padStart(2, "0")}-${String(endRun.getDate()).padStart(2, "0")}`;
    const formatRunLabel = (run: Date) => {
      const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][run.getDay()];
      return `${weekday} ${run.getDate()} ${run.toLocaleString("en", { month: "short" })} • 09:00`;
    };

    const { container } = await mount();
    await clickButton(container, "Routine");
    await act(() => { setFieldValue(query(container, "#schedule-ends") as HTMLSelectElement, "On a date"); });
    await act(() => { setFieldValue(query(container, "#schedule-end-date") as HTMLInputElement, endDate); });
    expect(container.textContent).toContain(formatRunLabel(endRun));
    const afterEnd = new Date(endRun);
    afterEnd.setDate(afterEnd.getDate() + 1);
    expect(container.textContent).not.toContain(formatRunLabel(afterEnd));
  });

  it("adds a daily routine locally", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Evening walk"); });
    await submitAndWait(container);

    expect(navigated).toBe("/my/schedule");
    const adds = readLocalAdds(date);
    expect(adds.length).toBe(1);
    expect(adds[0]?.kind).toBe("routine");
    if (adds[0]?.kind === "routine") expect(adds[0].routine.cadence).toBe("Daily");
  });

  it("shows the Session ID / Name field in both Once and Routine modes", async () => {
    const { container } = await mount();
    const input = query(container, "#schedule-session") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.placeholder).toBe("Session id or name");
    expect((query(container, 'label[for="schedule-session"]') as HTMLLabelElement).textContent).toBe("Session ID / Name");
    await clickButton(container, "Routine");
    expect(query(container, "#schedule-session")).not.toBeNull();
  });

  it("persists a filled session value to a Once item", async () => {
    const { container } = await mount();
    await act(() => { typeInto(query(container, "#schedule-session") as HTMLInputElement, "  custom-session  "); });
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Pay the bills"); });
    await submitAndWait(container);
    const adds = readLocalAdds(date);
    expect(adds[0]?.item.sessionId).toBe("custom-session");
    expect(adds[0]?.item.sessionName).toBe("custom-session");
  });

  it("persists a filled session value to a Routine item and routine", async () => {
    const { container } = await mount();
    await clickButton(container, "Routine");
    await act(() => { typeInto(query(container, "#schedule-session") as HTMLInputElement, "routine-session"); });
    await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Stretch"); });
    await submitAndWait(container);
    const adds = readLocalAdds(date);
    if (adds[0]?.kind === "routine") {
      expect(adds[0].routine.sessionId).toBe("routine-session");
      expect(adds[0].item.sessionId).toBe("routine-session");
      expect(adds[0].item.sessionName).toBe("routine-session");
    }
  });

  it("redirects to the project picker when no project is selected", async () => {
    const { container } = await mount(null);
    expect(navigated).toBe("/my/projects?from=schedule-add");
    expect(container.textContent).toContain("Choose a project first");
    expect(container.textContent).toContain("Redirecting to the picker");
    expect(query(container, "#schedule-what")).toBeNull();
    expect(readLocalAdds(date).length).toBe(0);
  });
});
