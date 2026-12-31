import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import React from "react";
import { takeScheduleNotice } from "../../schedule-model";
import {
  clearScheduleStorage,
  clickButton,
  query,
  setFieldValue,
  submitButton,
  typeInto,
} from "../../__tests__/helpers";
import ScheduleAddPage from "../ScheduleAddPage.client";
import { named } from "../../../../../lib/__tests__/named-cases";

const date = "2026-11-22";
let navigated: string | null = null;
let fetchCalls: Array<{ url: string; method?: string }> = [];
let postedBodies: unknown[] = [];
let originalFetch: typeof fetch;

beforeEach(() => {
  navigated = null;
  clearScheduleStorage();
  fetchCalls = [];
  postedBodies = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    fetchCalls.push({ url: String(input), method: init?.method });
    if (typeof init?.body === "string") postedBodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanIt({ withoutJsdom: true });
  clearScheduleStorage();
  globalThis.fetch = originalFetch;
});

const mount = async (project: string | null = "foo") => {
  let result: ReturnType<typeof render>;
  await act(() => {
    result = render(<ScheduleAddPage date={date} project={project ?? undefined} navigate={(href) => { navigated = href; }} />);
  });
  // REASON: React.lazy resolves the form chunk asynchronously, so the test waits until Suspense settles.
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

/** INFO: Resets routes and state between two cases of one test. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  clearScheduleStorage();
  navigated = null;
  fetchCalls = [];
  postedBodies = [];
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
    expect(whatLabel.textContent).toBe("What to do");

    const save = submitButton(container);
    expect(save.textContent).toBe("Add to schedule");
    expect(save.disabled).toBe(true);
    expect(save.getAttribute("aria-describedby")).toBe("schedule-save-hint");
    expect(text).toContain("Enter what to do and fix any highlighted fields to continue.");
    expect(save.parentElement?.className).toContain("sticky");
    expect(save.className).toContain("bg-orange");

    const what = query(container, "#schedule-what") as HTMLTextAreaElement;
    expect(what.tagName).toBe("TEXTAREA");
    expect(what.getAttribute("rows")).toBe("1");
    await act(() => { typeInto(what, "Pay\nthe bills"); });
    expect(save.disabled).toBe(false);
    expect(query(container, "#schedule-save-hint")).toBeNull();
  });

  it("saves on the server, newlines kept, then leaves a notice and goes back", async () => {
    await named("saves a multi-line whatToDo with the newline preserved", async () => {
      const { container } = await mount();
      const what = query(container, "#schedule-what") as HTMLTextAreaElement;
      await act(() => { typeInto(what, "Pay\nthe bills"); });
      await submitAndWait(container);

      const posted = postedBodies.at(-1) as { whatToDo?: unknown; item?: { whatToDo?: unknown } };
      expect(posted.whatToDo).toBe("Pay\nthe bills");
      expect(posted.item?.whatToDo).toBe("Pay\nthe bills");
      expect(takeScheduleNotice()).toBe('Added "Pay · the bills" for foo.');
    });
    fresh();
    await named("submits a Once item, shows a notice, and navigates back", async () => {
      const { container } = await mount();
      await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Pay the bills"); });
      await submitAndWait(container);

      expect(fetchCalls).toEqual([{ url: "/my/api/schedule", method: "POST" }]);
      expect(navigated).toBe("/my/schedule");
      expect(window.localStorage.getItem("schedule:local-adds")).toBeNull();
      expect(takeScheduleNotice()).toContain("for foo");
    });
    fresh();
    await named("adds a daily routine locally", async () => {
      const { container } = await mount();
      await clickButton(container, "Routine");
      await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Evening walk"); });
      await submitAndWait(container);

      expect(navigated).toBe("/my/schedule");
    });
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
  });

  it("Enabled is on by default and saved when turned off, for both kinds", async () => {
    await named("renders a default-on Enabled switch in both Once and Routine modes", async () => {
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
    fresh();
    await named("persists enabled=false when the switch is turned off for a Once item", async () => {
      const { container } = await mount();
      await act(() => { (query(container, '[role="switch"]') as HTMLButtonElement).click(); });
      expect((query(container, '[role="switch"]') as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
      await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Disabled bill"); });
      await submitAndWait(container);
      expect(postedBodies.at(-1)).toMatchObject({ kind: "once", enabled: false, item: { enabled: false } });
    });
    fresh();
    await named("persists enabled=false when the switch is turned off for a Routine item", async () => {
      const { container } = await mount();
      await clickButton(container, "Routine");
      await act(() => { (query(container, '[role="switch"]') as HTMLButtonElement).click(); });
      expect((query(container, '[role="switch"]') as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
      await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Disabled stretch"); });
      await submitAndWait(container);
      expect(postedBodies.at(-1)).toMatchObject({ kind: "routine", enabled: false, item: { enabled: false }, routine: { enabled: false } });
    });
  });

  it("a routine shows its rule, days, state and end as they are chosen", async () => {
    await named("switches to routine fields and a teal Add button", async () => {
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
      expect(text).toContain("Crond job");
      expect(text).toContain("Next runs");
      expect(text).not.toContain("Cron equivalent");
      expect(text).toContain("0 9 * * *");
      expect(submitButton(container).className).toContain("bg-accent-collaboration");
    });
    fresh();
    await named("renders weekly day pills, summary, and cron equivalent", async () => {
      const { container } = await mount();
      await clickButton(container, "Routine");
      await clickButton(container, "Weekly");
      const text = container.textContent ?? "";
      expect(text).toContain("On");
      expect(text).toContain("Every Mon, Wed, Fri at 09:00");
      expect(text).toContain("Crond job");
      expect(text).toContain("Next runs");
      expect(text).not.toContain("Cron equivalent");
      expect(text).toContain("0 9 * * 1,3,5");
      expect((query(container, 'button[aria-label="Monday"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
      expect((query(container, 'button[aria-label="Sunday"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("false");

      for (const weekday of ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) {
        const button = query(container, `button[aria-label="${weekday}"]`) as HTMLButtonElement;
        expect(button).not.toBeNull();
        expect(button.getAttribute("title")).toBe(weekday);
      }
    });
    fresh();
    await named("shows a Crond job and routine preview only for the routine type", async () => {
      const { container } = await mount();
      // INFO: Once mode keeps its own fields and shows no cron or routine preview.
      expect(query(container, '[data-testid="crond-job"]')).toBeNull();
      expect(query(container, '[data-testid="routine-preview"]')).toBeNull();

      await clickButton(container, "Routine");
      const preview = query(container, 'section[aria-label="Schedule preview"]')!;
      const crond = query(preview as HTMLElement, '[data-testid="crond-job"]')!;
      expect(crond).not.toBeNull();
      expect(crond.querySelector("code")?.textContent).toBe("0 9 * * *");
      expect(crond.textContent).toBe("0 9 * * *");
      expect((preview as HTMLElement).textContent).toContain("Every day at 09:00");

      const routine = query(preview as HTMLElement, '[data-testid="routine-preview"]')!;
      expect(routine).not.toBeNull();
      expect(routine.textContent).toContain("Enabled");
      expect(routine.textContent).toContain("No end");
      expect((preview as HTMLElement).textContent).toContain("Next runs");
      // INFO: Every day at 09:00 lights all seven day pills.
      const activeDays = [...routine.querySelectorAll('[data-day]')].filter(
        (pill) => pill.getAttribute("data-active") === "true",
      );
      expect(activeDays.length).toBe(7);
    });
    fresh();
    await named("shows routine days, enabled state and end date for weekly routines", async () => {
      const { container } = await mount();
      await clickButton(container, "Routine");
      await clickButton(container, "Weekly");

      const routine = query(container, '[data-testid="routine-preview"]')!;
      const activeDays = [...routine.querySelectorAll('[data-day]')]
        .filter((pill) => pill.getAttribute("data-active") === "true")
        .map((pill) => pill.getAttribute("data-day"));
      expect(activeDays).toEqual(["1", "3", "5"]); // INFO: 1 = Mon, 3 = Wed, 5 = Fri.

      await act(() => { (query(container, '[role="switch"]') as HTMLButtonElement).click(); });
      expect(query(container, '[data-testid="routine-preview"]')!.textContent).toContain("Disabled");

      await act(() => { setFieldValue(query(container, "#schedule-ends") as HTMLSelectElement, "On a date"); });
      expect(query(container, '[data-testid="routine-preview"]')!.textContent).toContain(`Ends ${date}`);
    });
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
    expect(text).toContain("Crond job");
    expect(query(container, '[data-testid="crond-job"] code')?.textContent).toBe("30 7 * * 1-5");
    const cronDays = [...query(container, '[data-testid="routine-preview"]')!.querySelectorAll('[data-day][data-active="true"]')].map(
      (pill) => pill.getAttribute("data-day"),
    );
    expect(cronDays).toEqual(["1", "2", "3", "4", "5"]);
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
    expect(postedBodies.at(-1)).toMatchObject({ item: { endsOn: "2026-12-01" }, routine: { endsOn: "2026-12-01" } });

    expect(navigated).toBe("/my/schedule");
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

  it("a session can be named for both kinds, and is saved", async () => {
    await named("shows the Session ID / Name field in both Once and Routine modes", async () => {
      const { container } = await mount();
      const input = query(container, "#schedule-session") as HTMLInputElement;
      expect(input).not.toBeNull();
      expect(input.placeholder).toBe("Session id or name");
      expect((query(container, 'label[for="schedule-session"]') as HTMLLabelElement).textContent).toBe("Session ID / Name");
      await clickButton(container, "Routine");
      expect(query(container, "#schedule-session")).not.toBeNull();
    });
    fresh();
    await named("persists a filled session value to a Once item", async () => {
      const { container } = await mount();
      await act(() => { typeInto(query(container, "#schedule-session") as HTMLInputElement, "  custom-session  "); });
      await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Pay the bills"); });
      await submitAndWait(container);
      expect(postedBodies.at(-1)).toMatchObject({ item: { sessionIdOrName: "custom-session" } });
    });
    fresh();
    await named("persists a filled session value to a Routine item and routine", async () => {
      const { container } = await mount();
      await clickButton(container, "Routine");
      await act(() => { typeInto(query(container, "#schedule-session") as HTMLInputElement, "routine-session"); });
      await act(() => { typeInto(query(container, "#schedule-what") as HTMLInputElement, "Stretch"); });
      await submitAndWait(container);
      expect(postedBodies.at(-1)).toMatchObject({ item: { sessionIdOrName: "routine-session" }, routine: { sessionIdOrName: "routine-session" } });
    });
  });

  it("redirects to the project picker when no project is selected", async () => {
    const { container } = await mount(null);
    expect(navigated).toBe("/my/projects?from=schedule-add");
    expect(container.textContent).toContain("Choose a project first");
    expect(container.textContent).toContain("Redirecting to the picker");
    expect(query(container, "#schedule-what")).toBeNull();
  });
});
