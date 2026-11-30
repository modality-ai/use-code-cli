import BlockBash from "./BlockBash";
import BlockEdit from "./BlockEdit";
import BlockGeneric from "./BlockGeneric";
import BlockRead from "./BlockRead";
import BlockWrite from "./BlockWrite";
import type { ToolBlockProps } from "./BlockFold";

/** Tool names are matched case-insensitively; anything else uses the generic
 *  input/result block while preserving its original name in the label. */
export function ToolBlock({ tool, sessionName }: ToolBlockProps) {
  const toolName = String(tool?.name ?? "")
    .trim()
    .toLowerCase();
  const Tools = {
    bash: <BlockBash tool={tool} sessionName={sessionName} />,
    edit: <BlockEdit tool={tool} sessionName={sessionName} />,
    read: <BlockRead tool={tool} sessionName={sessionName} />,
    write: <BlockWrite tool={tool} sessionName={sessionName} />,
  };

  let el = <BlockGeneric tool={tool} sessionName={sessionName} />;

  for (const tool of Object.keys(Tools)) {
    if (-1 !== toolName.indexOf(tool)) {
      el = Tools[tool as keyof typeof Tools];
      break;
    }
  }
  return el;
}
