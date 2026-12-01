import React from "react";
import ScheduleTrashApp, { type ScheduleTrashPayload } from "./ScheduleTrashApp.client";

export interface ScheduleTrashPageProps {
  initial?: ScheduleTrashPayload | null;
}

export default function ScheduleTrashPage({ initial }: ScheduleTrashPageProps) {
  return <ScheduleTrashApp initial={initial ?? null} />;
}

export async function loadData(props?: { initial?: ScheduleTrashPayload | null }): Promise<ScheduleTrashPageProps> {
  return { initial: props?.initial ?? null };
}
