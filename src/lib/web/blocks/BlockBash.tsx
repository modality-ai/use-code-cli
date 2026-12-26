import {
  BlockFold,
  ToolBody,
  useToolBlock,
  type ToolBlockProps,
} from "./BlockFold";
import { FileChangeList } from "./BlockFileChanges";

export default function BlockBash({ tool, sessionName }: ToolBlockProps) {
  const { fold, input, result, resultHtml, fileDiffs, fetchResult, canFetch } =
    useToolBlock(tool, sessionName);
  const description =
    typeof input?.description === "string"
      ? input.description.trim().replace(/\s+/g, " ")
      : "";
  return (
    <>
      <BlockFold
        label="Click to view bash"
        dynLabel={description}
        fold={fold}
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
      <FileChangeList
        changes={tool.fileChanges}
        diffs={fileDiffs}
        fetchDiffs={fetchResult}
        canFetch={canFetch}
      />
    </>
  );
}
