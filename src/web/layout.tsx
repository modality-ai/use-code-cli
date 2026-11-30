import React from "react";
import { renderToString } from "react-dom/server";
import { readFileSync } from "node:fs";

export interface RootLayoutProps {
  children?: React.ReactNode;
  title?: string;
  cssHref?: string;
  bootProps?: unknown;
}

function resolveCssHref(): string {
  try {
    const manifestPath = new URL("../../public/dist/manifest.json", import.meta.url).pathname;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    return manifest.style ?? manifest.tailwind ?? "/dist/style.css";
  } catch {
    return "/dist/style.css";
  }
}

const themeVars = `body { margin: 0; }`;

export default function RootLayout({ children, title = "use-code-cli", cssHref, bootProps }: RootLayoutProps) {
  const href = cssHref ?? resolveCssHref();
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        <style dangerouslySetInnerHTML={{ __html: themeVars }} />
        <link rel="stylesheet" href={href} />
        {bootProps !== undefined && (
          <script
            id="__CLIENT_PROPS__"
            type="application/json"
            dangerouslySetInnerHTML={{ __html: JSON.stringify(bootProps).replace(/</g, "\\u003c") }}
          />
        )}
      </head>
      <body className="bg-paper text-text-primary font-body">
        <div id="root" className="max-w-240 mx-auto my-lg p-md mt-0">{children}</div>
      </body>
    </html>
  );
}

// Full HTML document render including the DOCTYPE declaration.
// React components cannot emit a top-level <!DOCTYPE html>, so the
// document shell (including doctype) is owned here in layout.tsx.
export function renderDocument({ title, children, cssHref, bootProps }: RootLayoutProps): string {
  return `<!DOCTYPE html>\n${renderToString(React.createElement(RootLayout, { title, children, cssHref, bootProps }))}`;
}
