import React from "react";

/**
 * The capture editor's function icons, drawn from the Duet design canvas
 * ("Capture editor, Preview-style markup"): 24px grid, round caps and joins,
 * stroked in currentColor so the pressed / disabled / hover colours apply.
 * A leaf module on purpose: no .client imports, so any editor file may use it.
 */
export type CaptureIconName =
  | "select"
  | "draw"
  | "rect"
  | "ellipse"
  | "text"
  | "zoomOut"
  | "zoomIn"
  | "undo"
  | "clear"
  | "edit"
  | "delete";

/** Size and line weight per icon, as the design sets them. */
const LOOK: Record<CaptureIconName, { size: number; stroke: number }> = {
  select: { size: 18, stroke: 1.7 },
  draw: { size: 18, stroke: 1.7 },
  rect: { size: 18, stroke: 1.7 },
  ellipse: { size: 18, stroke: 1.7 },
  text: { size: 18, stroke: 1.7 },
  zoomOut: { size: 16, stroke: 1.8 },
  zoomIn: { size: 16, stroke: 1.8 },
  undo: { size: 17, stroke: 1.7 },
  clear: { size: 17, stroke: 1.6 },
  edit: { size: 14, stroke: 1.8 },
  delete: { size: 14, stroke: 1.8 },
};

function Shape({ name }: { name: CaptureIconName }) {
  switch (name) {
    case "select":
      return <path d="M5.5 3.5l12.5 7-5.5 1.6 3.2 5.6-2.3 1.3-3.2-5.6-4.7 3.6z" />;
    case "draw":
      return (
        <>
          <path d="M15 4.5l4.5 4.5L9 19.5H4.5V15z" />
          <path d="M12.5 7l4.5 4.5" />
        </>
      );
    case "rect":
      return <rect x="4.5" y="4.5" width="15" height="15" rx="1.5" />;
    case "ellipse":
      return <circle cx="12" cy="12" r="8" />;
    case "text":
      return (
        <>
          <path d="M5 6V4.5h14V6" />
          <path d="M12 4.5v15" />
          <path d="M9 19.5h6" />
        </>
      );
    case "zoomOut":
      return <path d="M5 12h14" />;
    case "zoomIn":
      return (
        <>
          <path d="M5 12h14" />
          <path d="M12 5v14" />
        </>
      );
    case "undo":
      return (
        <>
          <path d="M9 7L4.5 11.5 9 16" />
          <path d="M5 11.5h9a5 5 0 010 10h-2" />
        </>
      );
    case "clear":
    case "delete":
      return (
        <>
          <path d="M4.5 7h15" />
          <path d="M9.5 7V4.8h5V7" />
          <path d="M6.5 7l1 12.5h9l1-12.5" />
        </>
      );
    case "edit":
      return <path d="M14.5 4.5l5 5L9 20H4v-5z" />;
  }
}

/** One function icon. Decorative: the button around it carries the name. */
export function CaptureIcon({ name, size }: { name: CaptureIconName; size?: number }) {
  const look = LOOK[name];
  const px = size ?? look.size;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={look.stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-capture-icon={name}
    >
      <Shape name={name} />
    </svg>
  );
}
