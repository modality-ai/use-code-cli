import { describe, expect, it } from "bun:test";
import { ambiguousSessionMessage, chooseSessionMessage, describeSessionCandidates } from "../session-candidates";

const named = { name: "po-mcp-qdrant", sessionId: "7f3c1a2b-0000-4000-8000-abcdef123456", cwd: "/w/po-mcp-qdrant" };
const unnamed = { sessionId: "11111111-2222-4333-8444-555555555555", cwd: "/w/plain" };

describe("describeSessionCandidates", () => {
  it("lists the sessionId, never the pid", () => {
    const out = describeSessionCandidates([named]);
    expect(out).toBe(`  po-mcp-qdrant  id=${named.sessionId}  /w/po-mcp-qdrant`);
    expect(out).not.toContain("pid=");
  });

  it("falls back to the sessionId as the label when a session has no name", () => {
    const out = describeSessionCandidates([unnamed]);
    expect(out).toBe(`  ${unnamed.sessionId}  id=${unnamed.sessionId}  /w/plain`);
  });

  it("renders one indented line per session, in order", () => {
    const out = describeSessionCandidates([named, unnamed]);
    expect(out.split("\n")).toEqual([
      `  po-mcp-qdrant  id=${named.sessionId}  /w/po-mcp-qdrant`,
      `  ${unnamed.sessionId}  id=${unnamed.sessionId}  /w/plain`,
    ]);
  });

  it("accepts a custom label function", () => {
    const out = describeSessionCandidates([named], (s) => `[${s.sessionId.slice(0, 8)}]`);
    expect(out).toBe(`  [7f3c1a2b]  id=${named.sessionId}  /w/po-mcp-qdrant`);
  });

  it("returns an empty string for no candidates", () => {
    expect(describeSessionCandidates([])).toBe("");
  });
});

describe("ambiguousSessionMessage", () => {
  it("suggests the name or sessionId, not the pid", () => {
    const out = ambiguousSessionMessage("po-mcp", [named]);
    expect(out).toContain('"po-mcp" is ambiguous');
    expect(out).toContain("use a full name or sessionId");
    expect(out).not.toContain("pid");
    expect(out).toContain(`id=${named.sessionId}`);
  });

  it("passes a custom label through", () => {
    const out = ambiguousSessionMessage("x", [named], (s) => s.name!.toUpperCase());
    expect(out).toContain("  PO-MCP-QDRANT  id=");
  });
});

describe("chooseSessionMessage", () => {
  it("renders the prefix followed by the candidate rows", () => {
    const out = chooseSessionMessage("Multiple sessions match; specify a target", [named, unnamed]);
    const lines = out.split("\n");
    expect(lines[0]).toBe("Multiple sessions match; specify a target:");
    expect(lines[1]).toContain(named.sessionId);
    expect(lines[2]).toContain(unnamed.sessionId);
  });
});
