"use client";
import { memo, useState, type ReactNode } from "react";

// Fixture client module for server-tree-page.test.tsx: state means it can only
// be a client component.
export function Counter({ start, children }: { start: number; children?: ReactNode }) {
  const [count] = useState(start);
  return (
    <section data-count={count}>
      {children}
    </section>
  );
}

export const Badge = memo(function Badge({ text }: { text: string }) {
  return <b>{text}</b>;
});
