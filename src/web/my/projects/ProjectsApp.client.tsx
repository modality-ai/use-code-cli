"use client";

import React, { useState } from "react";
import { CalendarPlusIcon, ChatPlusIcon } from "../../../lib/web/icons";
import Breadcrumb, { type BreadcrumbItem } from "../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../lib/web/return-point";

export interface Project {
  dir?: string;
  cwd?: string;
  sessions?: number;
  active?: number;
  scheduleCount?: number;
  updatedAt?: string | null;
}

export type ProjectsMode = "schedule-add" | "session-create";

export interface ProjectsAppProps {
  initial?: Project[];
  mode?: ProjectsMode;
}

// The real workspace path is canonical; the encoded dir is only a fallback.
const projectPath = (project: Project) => project.cwd || project.dir || "";

const scheduleLabel = (count: number) => `${count} schedule item${count === 1 ? "" : "s"}`;

const pillClass =
  "mt-2 inline-flex items-center gap-1.5 rounded-pill border border-teal-line bg-teal-soft px-2.5 py-1 text-xs font-medium text-accent-collaboration transition-colors hover:border-accent-collaboration hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

/**
 * Each mode's breadcrumb (the pickers live under the page that opened
 * them), the label a page left from here offers, and the help line.
 */
const HEADER_COPY: Record<ProjectsMode | "browse", { trail: BreadcrumbItem[]; label: string; fallback: string; help?: string }> = {
  browse: {
    trail: [{ label: "Home", href: "/" }, { label: "Projects" }],
    label: "Projects",
    fallback: "/my/projects",
  },
  "schedule-add": {
    trail: [{ label: "Schedule", href: "/my/schedule" }, { label: "Choose a project" }],
    label: "Choose a project",
    fallback: "/my/projects?from=schedule-add",
    help: "Pick a project, then add a schedule item for it.",
  },
  "session-create": {
    trail: [{ label: "Sessions", href: "/my/sessions" }, { label: "Choose a project" }],
    label: "Choose a project",
    fallback: "/my/projects?from=session-create",
    help: "Pick a project, then start a session in it.",
  },
};

export default function ProjectsApp({ initial, mode: activeMode }: ProjectsAppProps) {
  const projects: Project[] = Array.isArray(initial) ? initial : [];
  const [filter, setFilter] = useState("");

  const term = filter.trim().toLowerCase();
  const visible = term
    ? projects.filter((project) =>
        [project.dir ?? "", project.cwd ?? ""].some((value) => value.toLowerCase().includes(term)),
      )
    : projects;

  const { trail, label, fallback, help } = HEADER_COPY[activeMode ?? "browse"];
  // The picker modes differ only by their query.
  const here = useHerePath(fallback);
  useReturnPoint(here, label);

  return (
    <div>
      <Breadcrumb
        className="mb-4 flex flex-wrap items-center gap-2"
        currentClassName="text-2xl font-semibold font-display"
        returnFor={here}
        items={trail}
      />

      {help && <p className="mb-4 text-sm text-text-muted">{help}</p>}

      {/* Every mode filters (browse too): it only narrows the list below.
          With no projects at all there is nothing to narrow. */}
      {projects.length > 0 && (
        <div className="mb-4">
          <label htmlFor="project-filter" className="block text-[10px] font-medium uppercase leading-[14px] tracking-[0.16em] text-text-muted">
            Filter projects
          </label>
          <input
            id="project-filter"
            type="search"
            value={filter}
            onInput={(event) => setFilter(event.currentTarget.value)}
            placeholder="Filter by project path"
            className="mt-1 h-11 w-full rounded-field border border-border bg-surface px-3 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          />
        </div>
      )}

      {projects.length === 0 ? (
        <p className="text-text-muted">No projects found.</p>
      ) : visible.length === 0 ? (
        <p className="text-text-muted">No projects match “{filter}”.</p>
      ) : (
        visible.map((p, i) => {
          const path = projectPath(p);
          return (
            <div className="border border-border rounded-sm p-3 mb-2 bg-surface" key={path || i}>
              <a
                href={"/my/project/" + encodeURIComponent(path)}
                className="font-semibold text-accent-collaboration hover:underline"
              >
                {p.cwd || p.dir}
              </a>
              <div className="font-code text-sm text-text-muted">
                {(p.sessions ?? 0) + " session" + ((p.sessions ?? 0) === 1 ? "" : "s") +
                  " · " + (p.active ?? 0) + " active"}
                {(p.scheduleCount ?? 0) > 0 && (
                  <span
                    className="ml-2 inline-flex items-center gap-1 align-middle text-text-muted"
                    title={scheduleLabel(p.scheduleCount ?? 0)}
                    aria-label={scheduleLabel(p.scheduleCount ?? 0)}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 24 24"
                      className="h-3.5 w-3.5 shrink-0"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      focusable="false"
                    >
                      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                      <line x1="16" y1="2" x2="16" y2="6" />
                      <line x1="8" y1="2" x2="8" y2="6" />
                      <line x1="3" y1="10" x2="21" y2="10" />
                    </svg>
                    <span aria-hidden="true">{p.scheduleCount}</span>
                  </span>
                )}
              </div>
              {p.updatedAt && (
                <div className="text-text-muted text-xs">Updated {new Date(p.updatedAt).toLocaleString()}</div>
              )}
              {activeMode === "schedule-add" && path && (
                <a href={`/my/schedule/add?project=${encodeURIComponent(path)}`} className={pillClass}>
                  <CalendarPlusIcon className="h-3.5 w-3.5 shrink-0" />
                  Add schedule item →
                </a>
              )}
              {activeMode === "session-create" && path && (
                <a href={`/my/sessions/new?project=${encodeURIComponent(path)}`} className={pillClass}>
                  <ChatPlusIcon className="h-3.5 w-3.5 shrink-0" />
                  New session →
                </a>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
