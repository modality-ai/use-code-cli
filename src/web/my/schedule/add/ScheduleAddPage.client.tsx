"use client";

import React, { useCallback, useEffect, useState } from "react";
import Breadcrumb from "../../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../../lib/web/return-point";
import ScheduleCreateForm from "../ScheduleCreateForm";
import { scheduleTitle, setScheduleNotice, type ScheduleDraft } from "../schedule-model";

export interface ScheduleAddPageProps {
  date: string;
  project?: string;
  navigate?: (href: string) => void;
}

const PICKER_HREF = "/my/projects?from=schedule-add";

export const SCHEDULE_ADD_CRUMBS = [{ label: "Schedule", href: "/my/schedule" }, { label: "Add schedule item" }];
export const SCHEDULE_ADD_LABEL = "Add schedule item";

export default function ScheduleAddPage({ date = "", project, navigate }: ScheduleAddPageProps) {
  const here = useHerePath(project ? `/my/schedule/add?project=${encodeURIComponent(project)}` : "/my/schedule/add");
  useReturnPoint(here, SCHEDULE_ADD_LABEL);
  const [error, setError] = useState<string | null>(null);
  const navigateTo = useCallback((href: string) => {
    if (navigate) navigate(href);
    else window.location.assign(href);
  }, [navigate]);

  useEffect(() => {
    if (!project) navigateTo(PICKER_HREF);
  }, [project, navigateTo]);

  const handleSave = async (draft: ScheduleDraft) => {
    let response: Response | null = null;
    let detail = "";
    try {
      response = await fetch("/my/api/schedule", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draft),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: unknown } | null;
        if (typeof payload?.error === "string" && payload.error) detail = ` ${payload.error}`;
      }
    } catch (cause) {
      detail = ` ${cause instanceof Error ? cause.message : String(cause)}`;
    }
    if (!response?.ok) {
      setError(`Could not save the schedule item.${detail || " The server rejected the change."}`);
      return;
    }
    setScheduleNotice(`Added "${scheduleTitle(draft.whatToDo)}" for ${draft.project}.`);
    navigateTo("/my/schedule");
  };

  if (!project) {
    return (
      <main className="w-full max-w-[440px]">
        <h1 className="text-2xl font-semibold font-display text-text-primary">Choose a project first</h1>
        <p className="mt-3 text-sm text-text-muted" role="status">
          Schedule items belong to a project. Redirecting to the picker…
        </p>
        <a
          href={PICKER_HREF}
          className="mt-4 inline-flex text-sm text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Open the project picker
        </a>
      </main>
    );
  }

  return (
    <main className="w-full">
      {/* REASON: The Back chip needs room beside the breadcrumb trail, so this row is full width while only the form keeps the narrow column. */}
      <Breadcrumb items={SCHEDULE_ADD_CRUMBS} returnFor={here} />
      <div className="max-w-[440px]" data-testid="schedule-add-column">
        {/* INFO: This control moves forward to the picker rather than back, so it has no arrow. */}
        <a
          href={PICKER_HREF}
          className="mt-1 inline-flex items-center gap-1 text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Choose another project
        </a>
        <p className="mt-1 text-sm text-text-muted" data-testid="selected-project">Project: {project}</p>
        {error && (
          <p className="mt-3 rounded-[12px] border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">
            {error}
          </p>
        )}
        <div className="mt-3">
          <ScheduleCreateForm date={date} project={project} onSave={handleSave} />
        </div>
      </div>
    </main>
  );
}
