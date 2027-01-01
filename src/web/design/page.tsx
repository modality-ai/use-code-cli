import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appRoot } from "../../lib/app-root";

export interface DesignPageProps {
  rendered: string;
}

export default function DesignPage({ rendered }: DesignPageProps) {
  return (
    <div className="max-w-4xl mx-auto my-6 p-4">
      <article
        className="prose prose-neutral dark:prose-invert bg-surface border border-border rounded-xl p-6 min-w-full"
        dangerouslySetInnerHTML={{ __html: rendered }}
      />
    </div>
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function loadData(): Promise<DesignPageProps> {
  let rendered = "";
  try {
    const md = readFileSync(join(appRoot(), "DESIGN.md"), "utf8");
    rendered = (Bun as any).markdown.html(md);
  } catch (err) {
    rendered = `<p>Error reading DESIGN.md: ${escapeHtml(String(err))}</p>`;
  }
  return { rendered };
}
