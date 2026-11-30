import React from "react";
import ScheduleApp from "./ScheduleApp.client";
import { emptySchedule } from "./schedule-model";
import { todayKey } from "../../../lib/schedule-date";
import type { ScheduleData } from "../../../lib/schedule";

export interface SchedulePageProps {
  initial?: ScheduleData;
}

export default function SchedulePage({ initial }: SchedulePageProps) {
  return <ScheduleApp initial={initial} />;
}

// Render the shell immediately with an empty schedule; real data is fetched lazily on the client via /my/api/schedule.
export async function loadData(): Promise<SchedulePageProps> {
  return { initial: emptySchedule(todayKey()) };
}
