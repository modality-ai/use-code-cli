import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Avatar from "../Avatar.client";

describe("Avatar", () => {
  it("shows the hero initial, falls back to >_ without a hero, and tags the status dot", () => {
    const html = [
      renderToStaticMarkup(<Avatar hero="  james" status="busy" />),
      renderToStaticMarkup(<Avatar hero="   " status="shell" />),
      renderToStaticMarkup(<Avatar />),
    ];
    const summary = html.map((h) => ({
      text: h.replace(/<[^>]+>/g, ""),
      dot: h.match(/data-status-dot="([^"]+)"/)?.[1],
    }));
    expect(summary).toEqual([
      { text: "J", dot: "busy" },
      { text: "&gt;_", dot: "shell" },
      { text: "&gt;_", dot: "unknown" },
    ]);
  });
});
