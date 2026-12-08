import TerminalApp from "./TerminalApp.client";

export interface TerminalPageProps {
  jobId?: string;
}

export default function TerminalPage({ jobId }: TerminalPageProps) {
  return <TerminalApp jobId={jobId ?? ""} />;
}

export async function loadData(props?: {
  params?: Record<string, string>;
  jobId?: string;
}): Promise<TerminalPageProps> {
  const jobId = props?.jobId || props?.params?.jobId || "";
  return { jobId };
}
