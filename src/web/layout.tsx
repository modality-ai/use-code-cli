import React from "react";
import { renderToReadableStream } from "react-dom/server";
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
        <div id="root" className="container my-6 mt-0 py-4 max-lg:flex max-lg:flex-col">{children}</div>
      </body>
    </html>
  );
}

// Full HTML document render. Streaming SSR supplies the doctype for the <html>
// root and is required because the shared auto-lazy transform puts Suspense
// boundaries in both the server and browser trees.
export async function renderDocument({ title, children, cssHref, bootProps }: RootLayoutProps): Promise<string> {
  const stream = await renderToReadableStream(React.createElement(RootLayout, { title, children, cssHref, bootProps }));
  return await new Response(stream).text();
}
