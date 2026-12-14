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
      {/* The one place the screen's box is stated. #root's top padding (and,
          on small screens, the fixed nav's margin) is what the viewport height
          must be measured against, so it is expressed here once and read by
          LayoutScreen - restating it there is how the composer ended up 40px
          below a 390px-wide viewport. While a layout screen is mounted the
          root also drops its bottom padding and margin: the screen already
          fills to the viewport's edge, and the extra 40px only pushed the
          document past it. */}
      <style
        dangerouslySetInnerHTML={{
          __html: `:root { --layout-top: 1rem; --screen-height: calc(100dvh - var(--layout-top)); }
@media (max-width: 1023.98px) { :root { --layout-top: calc(1rem + 3rem); } }
#root:has([data-layout-screen]) { padding-bottom: 0; margin-bottom: 0; }`,
        }}
      />
      <body className="bg-paper text-text-primary font-body lg:pl-28">
        <div id="root" className="container my-6 mt-0 py-4 max-lg:mt-12">{children}</div>
      </body>
    </html>
  );
}

// Full HTML document render. Streaming SSR supplies the doctype for the <html>
// root and is required because the shared auto-lazy transform puts Suspense
// boundaries in both the server and browser trees.
//
// `waitForAll` renders every boundary to completion instead of streaming the
// shell first: the production path never sets it (a slow boundary should not
// delay the page), but a test that compares server HTML with the client tree
// needs the finished document - a still-pending boundary is a timing artifact.
export async function renderDocument({
  title,
  children,
  cssHref,
  bootProps,
  waitForAll,
}: RootLayoutProps & { waitForAll?: boolean }): Promise<string> {
  const stream = await renderToReadableStream(React.createElement(RootLayout, { title, children, cssHref, bootProps }), {
    ...(waitForAll ? { onError: () => {} } : {}),
  });
  if (waitForAll) await stream.allReady;
  return await new Response(stream).text();
}
