import {
  BlockFold,
  ToolBody,
  useToolBlock,
  type ToolBlockProps,
} from "./BlockFold";

/** Counter tools: label the fold with the method name and lazy-load the full payload. */
export const BlockCounter = ({ tool, sessionName }: ToolBlockProps) => {
  const { fold, input, result, resultHtml } = useToolBlock(tool, sessionName);
  const method = typeof input?.method === "string" ? input.method.trim() : "";
  return (
    <BlockFold
      label={`Click to view ${tool?.name || "tool"}`}
      fold={fold}
      dynLabel={method}
    >
      {(loading) => (
        <ToolBody
          input={input}
          result={result}
          resultHtml={resultHtml}
          loading={loading}
        />
      )}
    </BlockFold>
  );
};
