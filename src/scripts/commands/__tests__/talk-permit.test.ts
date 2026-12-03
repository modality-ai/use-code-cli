import { describe, expect, it } from "bun:test";
import { formatGate, type InboundGateResolution } from "../../../lib/inbound-gate";

describe("formatGate", () => {
  it("shows the effective gate, every source, and the override note", () => {
    const resolution: InboundGateResolution = {
      value: "hold",
      decidedBy: "project",
      sources: [
        { source: "policy", present: false },
        { source: "flag", present: false },
        { source: "user", path: "/home/.claude/settings.json", present: true, value: "accept" },
        { source: "local", path: "/repo/.claude/settings.local.json", present: true, invalid: true },
        { source: "project", path: "/repo/.claude/settings.json", present: true, value: "hold" },
      ],
      notes: ["this repository may only tighten the gate, never loosen it"],
    };

    const lines = formatGate(resolution).split("\n");
    expect(lines[0]).toBe(
      "crossSessionInbound: hold — decided by project (.claude/settings.json)",
    );
    expect(lines).toContain("  user (~/.claude/settings.json): accept  /home/.claude/settings.json");
    expect(lines).toContain(
      "  local (.claude/settings.local.json): (invalid)  /repo/.claude/settings.local.json",
    );
    expect(lines).toContain(
      "  note: this repository may only tighten the gate, never loosen it",
    );
  });

  it("names an unset and an invalid decision without a value", () => {
    const unset = formatGate({
      value: null,
      decidedBy: null,
      sources: [{ source: "user", present: false }],
      notes: [],
    });
    expect(unset).toContain(
      "crossSessionInbound: unset — decided by unset (mode parity applies)",
    );

    const held = formatGate({ value: "hold", decidedBy: "invalid", sources: [], notes: [] });
    expect(held).toContain("decided by invalid value (held)");
  });
});
