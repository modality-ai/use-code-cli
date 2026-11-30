import React from "react";
import { todayKey } from "../../../../lib/schedule-date";
import ScheduleAddPage from "./ScheduleAddPage.client";

export interface ScheduleAddRouteProps {
  date: string;
  project?: string;
}

export default function ScheduleAddRoute({ date, project }: ScheduleAddRouteProps) {
  return <ScheduleAddPage date={date} project={project} />;
}

export async function loadData(props?: { request?: Request }): Promise<ScheduleAddRouteProps> {
  const url = props?.request ? new URL(props.request.url) : undefined;
  const project = url?.searchParams.get("project") || undefined;
  return { date: todayKey(), project };
}
