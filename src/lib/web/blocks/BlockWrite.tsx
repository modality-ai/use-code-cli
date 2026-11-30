import {
  BlockFold,
  DiffBody,
  toolPath,
  useToolBlock,
  type ToolBlockProps,
} from "./BlockFold";

export default function BlockWrite({ tool, sessionName }: ToolBlockProps) {
  const { fold, input, resultHtml } = useToolBlock(tool, sessionName);
  return (
    <BlockFold
      label="Click to view write"
      dynLabel={toolPath(input)}
      fold={fold}
    >
      {(loading) => <DiffBody resultHtml={resultHtml} loading={loading} />}
    </BlockFold>
  );
}
