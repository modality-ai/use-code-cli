import React, { forwardRef, useLayoutEffect, useRef } from "react";

export interface AutoGrowTextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  maxHeight?: number;
}

/**
 * Single-row textarea that grows with its content up to `maxHeight`, then
 * scrolls internally. Mirrors the chat input's auto-grow behavior without its
 * Enter-to-send key handling, so newlines are inserted normally.
 */
const AutoGrowTextarea = forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  function AutoGrowTextarea(
    { maxHeight = 160, className, style, rows = 1, onInput, ...rest },
    forwardedRef,
  ) {
    const innerRef = useRef<HTMLTextAreaElement | null>(null);

    const assignRef = (node: HTMLTextAreaElement | null) => {
      innerRef.current = node;
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    };

    const cap = typeof style?.maxHeight === "number" ? style.maxHeight : maxHeight;

    const autoGrow = () => {
      const el = innerRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, cap) + "px";
    };

    // Programmatic value changes (e.g. a cleared edit field) do not fire input
    // events, so resync whenever the controlled value changes.
    useLayoutEffect(() => {
      autoGrow();
    }, [rest.value, cap]);

    return (
      <textarea
        {...rest}
        ref={assignRef}
        rows={rows}
        onInput={(event) => {
          onInput?.(event);
          autoGrow();
        }}
        className={`resize-none overflow-y-auto ${className ?? ""}`.trim()}
        style={{ ...style, maxHeight: cap }}
      />
    );
  },
);

export default AutoGrowTextarea;
