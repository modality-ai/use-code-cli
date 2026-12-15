import React from "react";

/**
 * Layout for everything under /my (Next.js convention: a layout wraps its own
 * dir's page and every page below it). The runner composes nested layouts
 * outermost first - see layoutFilesFor in src/runner/server.ts.
 */
export default function MyLayout({ children }: { children?: React.ReactNode }) {
  return (
    <div data-layout="my" className="min-w-0">
      {children}
    </div>
  );
}
