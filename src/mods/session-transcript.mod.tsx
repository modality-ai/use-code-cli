import React from "react";
import { PageContentContext, SessionTailContext } from "../lib/web/layout-screen";

/**
 * The transcript slot of the session page.
 *
 * The page's own content (the transcript, the running row, the controls) is
 * interactive and streams its data, so it stays in SessionView; the layout
 * owns where it sits by naming this mod in the block. The block draws whatever
 * page content LayoutScreen was given, so a layout file decides placement
 * without knowing the page's internals.
 * Props: none. The page may also hand a "tail" (the running row with
 * Interrupt) through SessionTailContext: it is drawn just below the scroll
 * area, not inside it, so the control stays reachable without scrolling the
 * transcript while still rendering once.
 */
export default function SessionTranscriptMod(_props: { props: Record<string, unknown> }) {
  const content = React.useContext(PageContentContext);
  const tail = React.useContext(SessionTailContext);
  // The page is the only scroller here: this block used to be
  // overflow-y-auto, which nested a second scroll container inside the page
  // one (the composer below it then scrolled away with the page while the
  // transcript scrolled on its own). No tabIndex either: a non-scrolling div
  // needs no tab stop for PageDown - the page scroll it belongs to is
  // keyboard-reachable already. role="log" because the content is an
  // append-only conversation.
  return (
    <>
      <div id="message-window" role="log" aria-label="Session transcript" className="flex flex-1 flex-col">
        {content}
      </div>
      {tail}
    </>
  );
}
