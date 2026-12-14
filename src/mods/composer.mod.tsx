import React from "react";
import ChatInput from "../web/my/session/[name]/ChatInput.client";
import { PageSlotsContext } from "../lib/web/layout-screen";

/**
 * The message composer.
 *
 * ChatInput owns its textarea, image upload and selector picker, so the mod
 * only wires the props the layout can supply: a ref, send state and callbacks.
 * In the preview the callbacks are no-ops (nothing is sent) - the composer is
 * rendered to compare its geometry, not to talk to a session.
 */
export default function Composer({ props }: { props: Record<string, unknown> }) {
  const chatRef = React.useRef<HTMLTextAreaElement | null>(null);
  // The real page pins its composer in the fixed controls bar (one instance,
  // one geometry: see SessionView), so here the block is a placement marker
  // that draws nothing. The static preview, which has no page behind it,
  // still draws the input to compare its geometry.
  if (props.pinned === true) return null;
  // The page's composer is the live one (its textarea ref, image upload and
  // send): when it provides the slot, draw that instead of an inert copy.
  const slots = React.useContext(PageSlotsContext);
  const slot = slots.composer;
  if (slot) return <>{slot}</>;
  return (
    <ChatInput
      chatOpen={props.chatOpen !== false}
      chatRef={chatRef}
      sending={props.sending === true}
      uploadedImage={null}
      onImageChange={() => {}}
      onSend={() => {}}
      resetSignal={0}
    />
  );
}
