import {
  BlockFold,
  ToolBody,
  useToolBlock,
  type ToolBlockProps,
} from "./BlockFold";

/** Fallback for tool names outside the known set; keeps the original name in
 *  the label instead of collapsing it to "tool". */
export default function BlockGeneric({ tool, sessionName }: ToolBlockProps) {
  const { fold, input, result, resultHtml } = useToolBlock(tool, sessionName);
  return (
    <BlockFold label={`Click to view ${tool?.name || "tool"}`} fold={fold}>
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
}
