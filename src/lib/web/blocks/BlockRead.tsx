import {
  BlockFold,
  DiffBody,
  toolPath,
  useToolBlock,
  type ToolBlockProps,
} from "./BlockFold";

export default function BlockRead({ tool, sessionName }: ToolBlockProps) {
  const { fold, input, resultHtml } = useToolBlock(tool, sessionName);
  return (
    <BlockFold
      label="Click to view read"
      dynLabel={toolPath(input)}
      fold={fold}
    >
      {(loading) => <DiffBody resultHtml={resultHtml} loading={loading} />}
    </BlockFold>
  );
}
