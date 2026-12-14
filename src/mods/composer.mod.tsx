import React from "react";
import ChatInput from "../web/my/session/[name]/ChatInput.client";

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
