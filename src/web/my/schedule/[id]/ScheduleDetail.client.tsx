"use client";

import React, { useCallback, useEffect, useState } from "react";
import { cronSummary, cronWeekdays, isCronValid, nextCronRuns, nextCronTime } from "../../../../lib/cron";
import { cadenceForDays } from "../../../../lib/schedule";
import AutoGrowTextarea from "../AutoGrowTextarea";
import Breadcrumb from "../../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../../lib/web/return-point";
import MdContent from "../../../../lib/ui/molecules/MdContent";
import ConfirmDialog from "../ConfirmDialog";
import EnabledSwitch from "../EnabledSwitch";
import { SchedulePreview } from "../SchedulePreview.client";
import { parseDate, WEEKDAYS } from "../../../../lib/schedule-date";
import type { ScheduleEntry } from "../../../../lib/stores/helper/schedule-entry";
import { dash, formatDeletedAt, scheduleTitle } from "../schedule-model";
import WhatToDoText from "../WhatToDoText";

export type ScheduleRecovery = {
  state: "ok" | "recovered" | "corrupt";
  writesPaused: boolean;
};

export type ScheduleDetailPayload =
  | {
    success: true;
    data: { entry: ScheduleEntry; notesHtml?: string | null; recovery: ScheduleRecovery };
  }
  | { success?: false; error?: string; data?: { recovery?: ScheduleRecovery } };

interface ScheduleDetailProps {
  id: string;
  initial?: ScheduleDetailPayload | null;
  navigate?: (href: string) => void;
  confirmDelete?: (title: string) => boolean;
}

type EditableField = "whatToDo" | "notes" | "cron";

const INVALID_CRON = "Enter a valid 5-field cron expression (minute hour day month weekday), e.g. 0 9 * * *.";

/** INFO: `cronCell` replaces the read-only Cron value, e.g. with an edit control. */
function entryRows(entry: ScheduleEntry, cronCell?: React.ReactNode): Array<[string, React.ReactNode]> {
  const timing = entry.timing;
  const routine = timing.kind === "routine";
  const cron = timing.cron;
  const days = routine ? cronWeekdays(cron) : [];
  const time = nextCronTime(cron);
  const weekdays = days.length > 0 && days.length < 7
    ? days.map((day) => WEEKDAYS[day] ?? "").join(", ")
    : "-";

  // INFO: A dispatch resolves and stores the live session id; the user-entered name
  // stays as the fallback for entries that have never dispatched.
  const sessionRef = entry.sessionId ?? entry.sessionIdOrName;

  return [
    ["What to do", <WhatToDoText key="whatToDo" text={entry.whatToDo} />],
    ["Project", dash(entry.project)],
    ["Kind", routine ? "Routine" : "Once"],
    ["Time", time],
    ["Date", routine ? "-" : dash(entry.endsOn)],
    ["Weekdays", weekdays],
    // INFO: The list page says "Today only" for a once entry; here it reads "Once".
    ["Cadence", routine ? cadenceForDays(days, true) : "Once"],
    [
      "Cron",
      cronCell ?? (
        <span key="cron" className="font-code tabular-nums">
          {cron}
        </span>
      ),
    ],
    ["Ends On", dash(entry.endsOn)],
    ["Time Zone", dash(timing.timeZone)],
    ["Created At", dash(entry.createdAt)],
    ["Updated At", dash(entry.updatedAt)],
    [
      "Session",
      sessionRef ? (
        <a
          href={`/my/session/${encodeURIComponent(sessionRef)}`}
          className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {dash(sessionRef)}
        </a>
      ) : "-",
    ],
  ];
}

function emptyLabelFor(routine: boolean, until: Date | undefined): string {
  if (!routine) return "No upcoming run";
  if (until) return "No upcoming runs before this end date";
  return "No upcoming runs in the next 2 years";
}

/**
 * REASON: While the Cron row is being edited, the draft is passed instead of the
 * saved rule so the preview follows typing; nextCronRuns returns no runs for an
 * invalid draft, and the other helpers tolerate it.
 */
function previewFor(entry: ScheduleEntry, cron = entry.timing.cron): React.ReactNode {
  const timing = entry.timing;
  const routine = timing.kind === "routine";
  const days = routine ? cronWeekdays(cron) : [];
  // REASON: A once entry's cron ("M H D Mo *") repeats every year, so bounding
  // the preview by endsOn (the run date) keeps later years out.
  let until: Date | undefined;
  if (entry.endsOn) {
    const parsed = parseDate(entry.endsOn);
    if (!Number.isNaN(parsed.getTime())) {
      parsed.setHours(23, 59, 59, 999);
      until = parsed;
    }
  }
  return (
    <SchedulePreview
      summary={cronSummary(cron)}
      runs={nextCronRuns(cron, new Date(), 3, until)}
      expression={cron}
      routine={routine}
      days={days}
      enabled={entry.enabled}
      ends={routine && entry.endsOn ? "On a date" : "Never"}
      endsOn={routine ? entry.endsOn ?? undefined : undefined}
      emptyLabel={emptyLabelFor(routine, until)}
    />
  );
}

function recoveryMessage(recovery: ScheduleRecovery | undefined): string | null {
  if (!recovery || (recovery.state === "ok" && !recovery.writesPaused)) return null;
  if (recovery.state === "corrupt" || recovery.writesPaused) {
    return "Schedule storage is corrupt — writes are paused until it is resolved. Schedule changes are unavailable.";
  }
  return "Schedule storage was recovered from a backup. Review this item before making changes.";
}

export default function ScheduleDetail({
  id,
  initial = null,
  navigate,
  confirmDelete,
}: ScheduleDetailProps) {
  const [payload, setPayload] = useState<ScheduleDetailPayload | null>(initial);
  const [loading, setLoading] = useState(!initial);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"delete" | "restore" | "toggle" | "test" | null>(null);
  const [editingField, setEditingField] = useState<EditableField | null>(null);
  const [editValue, setEditValue] = useState("");
  const [savingField, setSavingField] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<null | {
    title: string;
    message: React.ReactNode;
    confirmLabel: string;
    onConfirm: () => void;
  }>(null);

  const navigateTo = useCallback((href: string) => {
    if (navigate) navigate(href);
    else window.location.assign(href);
  }, [navigate]);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const activeUrl = `/my/api/schedule?id=${encodeURIComponent(id)}`;
      let response = await fetch(activeUrl);
      let body = (await response.json().catch(() => null)) as ScheduleDetailPayload | null;
      if (response.status === 404) {
        response = await fetch(`${activeUrl}&includeTrashed=1`);
        body = (await response.json().catch(() => null)) as ScheduleDetailPayload | null;
      }
      setPayload(body);
      setNotFound(response.status === 404);
      if (!response.ok && response.status !== 404) {
        const message = body && "error" in body && typeof body.error === "string" && body.error
          ? body.error
          : "Could not load this schedule item.";
        setError(message);
      }
    } catch (cause) {
      setPayload(null);
      setNotFound(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (initial) {
      setPayload(initial);
      setNotFound(false);
      setLoading(false);
      return;
    }
    void loadDetail();
  }, [initial, loadDetail]);

  const entry = payload?.success === true ? payload.data.entry : null;
  const title = entry ? scheduleTitle(entry.whatToDo) : "";
  const isTrashed = entry !== null && entry.deletedAt !== null;
  const recovery = payload?.data?.recovery;
  const notesHtml = payload?.success === true ? payload.data.notesHtml ?? null : null;
  const banner = recoveryMessage(recovery);

  const performDelete = async () => {
    if (!entry) return;
    setBusyAction("delete");
    setError(null);
    try {
      const url = `/my/api/schedule?id=${encodeURIComponent(entry.id)}&expectedUpdatedAt=${encodeURIComponent(entry.updatedAt)}`
        + (isTrashed ? "&permanent=1" : "");
      const response = await fetch(url, { method: "DELETE" });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before deleting.");
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not delete this schedule item.");
        return;
      }
      navigateTo(isTrashed ? "/my/trash" : "/my/schedule");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteWithConfirm = async () => {
    if (!entry) return;
    if (confirmDelete) {
      const message = isTrashed
        ? `Permanently delete "${title}" from Trash? This cannot be undone.`
        : `Move "${title}" to Trash? You can restore it later.`;
      if (!confirmDelete(message)) return;
      await performDelete();
      return;
    }
    setConfirmDialog({
      title: isTrashed ? "Permanently delete item?" : "Move to Trash?",
      message: (
        <>
          <p>
            {isTrashed ? "Permanently delete " : "Move "}<strong className="break-words">{title}</strong>
            {isTrashed ? " from Trash?" : " to Trash?"}
          </p>
          <p className="mt-2 text-text-muted">
            {isTrashed ? "This cannot be undone." : "You can restore it later."}
          </p>
        </>
      ),
      confirmLabel: isTrashed ? "Delete permanently" : "Move to trash",
      onConfirm: () => {
        setConfirmDialog(null);
        void performDelete();
      },
    });
  };

  const handleTest = async () => {
    if (!entry) return;
    setBusyAction("test");
    setError(null);
    try {
      const response = await fetch("/my/api/schedule/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: entry.id }),
      });
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not test this schedule item.");
        return;
      }
      setNotice("Test dispatch sent.");
      // INFO: A test dispatch may persist a newly resolved sessionId, so the detail is reloaded.
      await loadDetail();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestore = async () => {
    if (!entry) return;
    setBusyAction("restore");
    setError(null);
    try {
      const response = await fetch("/my/api/schedule", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch: { restore: true },
        }),
      });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before restoring.");
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not restore this schedule item.");
        return;
      }
      navigateTo(`/my/schedule/${encodeURIComponent(entry.id)}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleEnabled = async () => {
    if (!entry || entry.deletedAt !== null) return;
    setBusyAction("toggle");
    setError(null);
    try {
      const response = await fetch("/my/api/schedule", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch: { enabled: !entry.enabled },
        }),
      });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before changing it.");
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as { data?: ScheduleEntry; error?: unknown } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not update this schedule item.");
        return;
      }
      if (!body?.data) {
        await loadDetail();
        return;
      }
      const updated = body.data;
      setPayload((current) =>
        current?.success === true ? { success: true, data: { ...current.data, entry: updated } } : current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const canEdit = entry !== null && !isTrashed && !recovery?.writesPaused;

  const startEditField = (field: EditableField) => {
    if (!entry || !canEdit) return;
    setEditingField(field);
    if (field === "whatToDo") setEditValue(entry.whatToDo);
    else if (field === "cron") setEditValue(entry.timing.cron);
    else setEditValue(entry.notes ?? "");
    setError(null);
  };

  const cancelEditField = () => {
    if (savingField) return;
    setEditingField(null);
    setEditValue("");
  };

  const handleSaveField = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!entry || !editingField || savingField || !canEdit) return;
    const value = editValue.trim();
    if (editingField === "whatToDo" && value === "") return;
    if (editingField === "cron" && (value.split(/\s+/).length !== 5 || !isCronValid(value))) {
      setError(INVALID_CRON);
      return;
    }
    setSavingField(true);
    setError(null);
    try {
      let patch: Record<string, string | null>;
      if (editingField === "whatToDo") patch = { whatToDo: value };
      else if (editingField === "cron") patch = { cron: value };
      else patch = { notes: value === "" ? null : value };
      const response = await fetch("/my/api/schedule", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          patch,
        }),
      });
      if (response.status === 409) {
        setNotice("This item changed on the server. The latest version was loaded; review before saving.");
        setEditingField(null);
        await loadDetail();
        return;
      }
      const body = (await response.json().catch(() => null)) as {
        data?: ScheduleEntry;
        notesHtml?: string | null;
        error?: unknown;
      } | null;
      if (!response.ok) {
        setError(typeof body?.error === "string" && body.error ? body.error : "Could not save this schedule item.");
        return;
      }
      if (!body?.data) {
        setEditingField(null);
        await loadDetail();
        return;
      }
      const updated = body.data;
      setPayload((current) =>
        current?.success === true
          ? { success: true, data: { ...current.data, entry: updated, notesHtml: body.notesHtml ?? null } }
          : current);
      setEditingField(null);
      setEditValue("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingField(false);
    }
  };

  // REASON: A prompt whose text is longer than its title gets the full card width for its detail row.
  const wide = (label: string) =>
    label === "What to do" && entry?.whatToDo.trim() !== title ? " col-span-2" : "";

  const editDisabled = savingField || busyAction !== null;
  const renderEditActions = (saveDisabled: boolean) => (
    <div className="mt-2 flex items-center gap-2">
      <button
        type="submit"
        disabled={saveDisabled}
        className="cursor-pointer rounded-[10px] border border-teal-line px-2 py-1 text-xs font-medium text-accent-collaboration disabled:cursor-not-allowed disabled:opacity-50"
      >
        {savingField ? "Saving…" : "Save"}
      </button>
      <button
        type="button"
        onClick={cancelEditField}
        disabled={savingField}
        className="cursor-pointer rounded-[10px] border border-border px-2 py-1 text-xs font-medium text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );

  const editButtonClass = "cursor-pointer rounded-[10px] border border-border px-2 py-1 text-xs font-medium text-text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50";

  const cronCell = (current: string) => {
    if (editingField === "cron") {
      return (
        <form onSubmit={handleSaveField} aria-label="Edit cron" className="space-y-2">
          <label htmlFor="schedule-detail-cron" className="sr-only">Cron</label>
          <input
            id="schedule-detail-cron"
            type="text"
            value={editValue}
            onInput={(event) => setEditValue(event.currentTarget.value)}
            disabled={savingField}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            className="w-full rounded-[8px] border border-border bg-surface px-2 py-1.5 font-code text-sm tabular-nums text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
          />
          {renderEditActions(savingField || editValue.trim() === "")}
        </form>
      );
    }
    return (
      <div className="flex flex-wrap items-start gap-2">
        <span data-testid="schedule-detail-cron-value" className="font-code tabular-nums">{current}</span>
        {canEdit && (
          <button
            type="button"
            onClick={() => startEditField("cron")}
            aria-label="Edit cron"
            disabled={editDisabled}
            className={editButtonClass}
          >
            Edit
          </button>
        )}
      </div>
    );
  };

  const breadcrumbTitle = title || id || "Schedule item";
  const here = useHerePath(`/my/schedule/${encodeURIComponent(id ?? "")}`);
  useReturnPoint(here, breadcrumbTitle);

  return (
    <main className="schedule-page w-full max-w-[440px] pb-16 md:max-w-[720px]" data-testid="schedule-detail">
      <Breadcrumb
        className="flex flex-wrap items-center gap-2"
        currentAs="span"
        returnFor={here}
        items={[
          { label: "Home", href: "/" },
          { label: isTrashed ? "Trash" : "Schedule", href: isTrashed ? "/my/trash" : "/my/schedule" },
          { label: breadcrumbTitle, truncate: true },
        ]}
      />

      {loading && !entry && (
        <p className="mt-6 text-sm text-text-muted" role="status">Loading schedule item…</p>
      )}

      {notFound && (
        <div className="mt-6 rounded-[16px] border border-border bg-surface p-4" role="status">
          <h1 className="text-xl font-semibold font-display text-text-primary">Schedule item not found</h1>
          {/* INFO: The way out is the breadcrumb (Schedule / Trash crumb). */}
          <p className="mt-2 text-sm text-text-muted">It may have been deleted or is no longer available.</p>
        </div>
      )}

      {error && (
        <p className="mt-4 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">{error}</p>
      )}

      {isTrashed && (
        <div
          className="mt-4 rounded-[12px] border border-border bg-shell p-3 text-sm text-text-primary"
          role="status"
          aria-label="In Trash"
          data-testid="schedule-detail-trash"
        >
          <p className="font-medium">In Trash</p>
          <p className="mt-1 text-text-muted">
            Deleted:{" "}
            <time dateTime={typeof entry?.deletedAt === "string" ? entry.deletedAt : undefined} title={typeof entry?.deletedAt === "string" ? entry.deletedAt : undefined}>
              {formatDeletedAt(entry?.deletedAt)}
            </time>
          </p>
        </div>
      )}

      {notice && (
        <p className="mt-4 rounded-[12px] border border-teal-line bg-teal-soft p-3 text-sm text-accent-collaboration" role="status">{notice}</p>
      )}

      {banner && (
        <p className="mt-4 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert" data-testid="schedule-detail-recovery">{banner}</p>
      )}

      {entry && (
        <section className="mt-5 rounded-[16px] border border-border bg-surface p-4">
          <div className="flex items-start justify-between gap-2">
            <h1
              title={title}
              className="line-clamp-2 min-w-0 flex-1 break-words text-xl font-semibold font-display text-text-primary md:text-2xl"
            >
              {title}
            </h1>
            {canEdit && editingField !== "whatToDo" && (
              <button
                type="button"
                onClick={() => startEditField("whatToDo")}
                aria-label="Edit what to do"
                disabled={editDisabled}
                className="shrink-0 cursor-pointer rounded-[10px] border border-border px-2 py-1 text-xs font-medium text-text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
              >
                Edit
              </button>
            )}
          </div>
          {editingField === "whatToDo" && (
            <form
              onSubmit={handleSaveField}
              aria-label="Edit what to do"
              className="mt-3 rounded-[12px] border border-border bg-shell p-3"
            >
              <label
                htmlFor="schedule-detail-whatToDo"
                className="block text-xs font-medium uppercase tracking-[0.08em] text-text-muted"
              >
                What to do
              </label>
              <AutoGrowTextarea
                id="schedule-detail-whatToDo"
                value={editValue}
                onInput={(event) => setEditValue(event.currentTarget.value)}
                disabled={savingField}
                autoFocus
                maxHeight={400}
                className="mt-1 w-full rounded-[8px] border border-border bg-surface px-2 py-1.5 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
              />
              {renderEditActions(savingField || editValue.trim() === "")}
            </form>
          )}
          {!isTrashed && (
            <div className="mt-4 flex items-center justify-between rounded-[12px] border border-border bg-shell px-3 py-2">
              <span id="schedule-detail-enabled-label" className="text-sm font-medium text-text-primary">Enabled</span>
              <EnabledSwitch
                enabled={entry.enabled}
                onToggle={() => { void handleToggleEnabled(); }}
                disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                labelledBy="schedule-detail-enabled-label"
                testId="schedule-detail-enabled-switch"
              />
            </div>
          )}
          <dl className="mt-4 grid grid-cols-[minmax(96px,auto)_1fr] gap-x-4 gap-y-2 text-sm">
            {entryRows(entry, cronCell(entry.timing.cron)).map(([label, value]) => (
              <React.Fragment key={label}>
                <dt className={`font-medium uppercase tracking-[0.08em] text-text-muted${wide(label)}`}>{label}</dt>
                <dd className={`min-w-0 break-words text-text-primary${wide(label)}`}>{value}</dd>
              </React.Fragment>
            ))}
            <dt className="font-medium uppercase tracking-[0.08em] text-text-muted">Notes</dt>
            <dd className="min-w-0 break-words text-text-primary">
              {editingField === "notes" ? (
                <form onSubmit={handleSaveField} aria-label="Edit notes" className="space-y-2">
                  <label htmlFor="schedule-detail-notes" className="sr-only">Notes</label>
                  <textarea
                    id="schedule-detail-notes"
                    value={editValue}
                    onInput={(event) => setEditValue(event.currentTarget.value)}
                    disabled={savingField}
                    rows={3}
                    autoFocus
                    className="w-full rounded-[8px] border border-border bg-surface px-2 py-1.5 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  {renderEditActions(savingField)}
                </form>
              ) : (
                <div className="flex flex-wrap items-start gap-2">
                  <div
                    data-testid="schedule-detail-notes-value"
                    className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] [word-break:break-word]"
                  >
                    {notesHtml ? <MdContent html={notesHtml} /> : dash(entry.notes)}
                  </div>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => startEditField("notes")}
                      aria-label="Edit notes"
                      disabled={editDisabled}
                      className="cursor-pointer rounded-[10px] border border-border px-2 py-1 text-xs font-medium text-text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Edit
                    </button>
                  )}
                </div>
              )}
            </dd>
          </dl>
          {previewFor(entry, editingField === "cron" ? editValue.trim() : undefined)}
          <div className="mt-5 flex flex-wrap items-center gap-3">
            {isTrashed ? (
              <>
                <button
                  type="button"
                  onClick={() => { void handleRestore(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-teal-line px-3 py-2 text-sm font-medium text-accent-collaboration disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "restore" ? "Restoring…" : "Restore"}
                </button>
                <button
                  type="button"
                  onClick={() => { void handleDeleteWithConfirm(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "delete" ? "Deleting…" : "Delete permanently"}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => { void handleTest(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-teal-line px-3 py-2 text-sm font-medium text-accent-collaboration disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "test" ? "Testing…" : "Test"}
                </button>
                <button
                  type="button"
                  onClick={() => { void handleDeleteWithConfirm(); }}
                  disabled={busyAction !== null || Boolean(recovery?.writesPaused)}
                  className="cursor-pointer rounded-[12px] border border-orange px-3 py-2 text-sm font-medium text-orange disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === "delete" ? "Moving…" : "Move to trash"}
                </button>
              </>
            )}
          </div>
        </section>
      )}

      <ConfirmDialog
        open={confirmDialog !== null}
        title={confirmDialog?.title ?? ""}
        message={confirmDialog?.message ?? null}
        confirmLabel={confirmDialog?.confirmLabel ?? "Confirm"}
        danger
        onConfirm={() => {
          const action = confirmDialog?.onConfirm;
          if (action) action();
        }}
        onCancel={() => setConfirmDialog(null)}
      />
    </main>
  );
}
