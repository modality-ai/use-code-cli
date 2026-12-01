import React from "react";
import ScheduleDetail, { type ScheduleDetailPayload } from "./ScheduleDetail.client";

export interface ScheduleDetailPageProps {
  id?: string;
  initial?: ScheduleDetailPayload | null;
}

export default function ScheduleDetailPage({ id, initial }: ScheduleDetailPageProps) {
  return <ScheduleDetail id={id ?? ""} initial={initial ?? null} />;
}

export async function loadData(props?: {
  params?: Record<string, string>;
  id?: string;
  initial?: ScheduleDetailPayload | null;
}): Promise<ScheduleDetailPageProps> {
  const id = props?.id || props?.params?.id || "";
  return { id, initial: props?.initial ?? null };
}
