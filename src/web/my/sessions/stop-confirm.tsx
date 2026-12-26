import React from "react";
import ConfirmDialog from "../schedule/ConfirmDialog";

/**
 * S5: "Stop session" asks first, on the sessions page and in the session
 * switcher. A single click used to stop a live Claude session straight away;
 * synthetic clicks in live checks landed on it and ended real sessions (S4).
 * Focus starts on Cancel (ConfirmDialog), so a stray Enter or a second tap
 * never confirms; Cancel, Escape and the backdrop stop nothing.
 *
 * A leaf, not a .client module: both callers import it without importing each
 * other (no cross-.client imports), and it keeps SessionsApp under the
 * auto-split size threshold.
 */
export function StopSessionConfirm({ name, onConfirm, onCancel }: { name: string | null; onConfirm: () => void; onCancel: () => void }) {
  return (
    <ConfirmDialog
      open={name !== null}
      title={`Stop session ${name ?? ""}?`}
      message="Its Claude process ends; you can resume it later."
      confirmLabel="Stop session"
      danger
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
