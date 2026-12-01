import React from "react";

interface EnabledSwitchProps {
  enabled: boolean;
  onToggle: () => void;
  disabled?: boolean;
  label?: string;
  labelledBy?: string;
  testId?: string;
}

export default function EnabledSwitch({
  enabled,
  onToggle,
  disabled = false,
  label = "Enabled",
  labelledBy,
  testId,
}: EnabledSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      {...(labelledBy ? { "aria-labelledby": labelledBy } : { "aria-label": label })}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      className={`group relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition duration-200 ease-out focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none hover:enabled:brightness-110 active:enabled:brightness-95 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none ${
        enabled ? "bg-accent-collaboration" : "bg-border"
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute top-0.5 left-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-white shadow-sm ring-1 ring-border/40 transition-transform duration-200 ease-out motion-reduce:transition-none ${
          enabled ? "translate-x-5" : "translate-x-0"
        }`}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`h-2.5 w-2.5 text-accent-collaboration transition-opacity duration-200 motion-reduce:transition-none ${
            enabled ? "opacity-100" : "opacity-0"
          }`}
        >
          <path d="m2.5 6.5 2 2 5-5" />
        </svg>
      </span>
    </button>
  );
}
