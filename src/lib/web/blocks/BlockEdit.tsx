import {
  BlockFold,
  DiffBody,
  toolPath,
  useToolBlock,
  type ToolBlockProps,
} from "./BlockFold";

export default function BlockEdit({ tool, sessionName }: ToolBlockProps) {
  const { fold, input, resultHtml } = useToolBlock(tool, sessionName);
  return (
    <BlockFold
      label="Click to view edit"
      dynLabel={toolPath(input)}
      fold={fold}
    >
      {(loading) => <DiffBody resultHtml={resultHtml} loading={loading} />}
    </BlockFold>
  );
}
