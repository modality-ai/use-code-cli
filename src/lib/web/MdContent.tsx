/**
 * Markdown payload renderer. The arbitrary variants style the HTML generated
 * by the transcript parser; the shared overflow rules stay in index.css so
 * other preformatted surfaces (tool folds, lazy bodies) keep the same wrapping.
 */
const MD_CLASSES = [
  "[&_p]:mt-1",
  "[&_p]:mb-1",
  "[&_h1]:mt-2",
  "[&_h1]:mb-1",
  "[&_h1]:text-lg",
  "[&_h1]:font-semibold",
  "[&_h1:first-of-type]:mt-0",
  "[&_h2]:mt-2",
  "[&_h2]:mb-1",
  "[&_h2]:text-base",
  "[&_h2]:font-semibold",
  "[&_h2:first-of-type]:mt-0",
  "[&_h3]:mt-2",
  "[&_h3]:mb-1",
  "[&_h3]:text-sm",
  "[&_h3]:font-semibold",
  "[&_h3:first-of-type]:mt-0",
  "[&_h4]:mt-2",
  "[&_h4]:mb-1",
  "[&_h4]:text-sm",
  "[&_h4]:font-semibold",
  "[&_h4:first-of-type]:mt-0",
  "[&_h5]:mt-2",
  "[&_h5]:mb-1",
  "[&_h5]:text-sm",
  "[&_h5]:font-semibold",
  "[&_h5:first-of-type]:mt-0",
  "[&_h6]:mt-2",
  "[&_h6]:mb-1",
  "[&_h6]:text-sm",
  "[&_h6]:font-semibold",
  "[&_h6:first-of-type]:mt-0",
  "[&_blockquote]:my-2",
  "[&_blockquote]:border-l-2",
  "[&_blockquote]:border-border",
  "[&_blockquote]:pl-3",
  "[&_blockquote]:text-text-muted",
  "[&_hr]:my-2",
  "[&_hr]:border-border",
  "[&_ul]:list-disc",
  "[&_ul]:pl-6",
  "[&_ul]:mt-1",
  "[&_ul]:mb-1",
  "[&_ol]:list-decimal",
  "[&_ol]:pl-6",
  "[&_ol]:mt-1",
  "[&_ol]:mb-1",
  "[&_li]:mt-0.5",
  "[&_li]:mb-0.5",
  "[&_table]:border-collapse",
  "[&_table]:mt-2",
  "[&_table]:mb-2",
  "[&_th]:border",
  "[&_th]:border-border",
  "[&_th]:px-2.5",
  "[&_th]:py-1",
  "[&_th]:text-left",
  "[&_th]:font-semibold",
  "[&_td]:border",
  "[&_td]:border-border",
  "[&_td]:px-2.5",
  "[&_td]:py-1",
  "[&_td]:text-left",
  "[&_pre]:whitespace-pre-wrap",
  "[&_pre]:[overflow-wrap:anywhere]",
  "[&_pre]:[word-break:break-word]",
  "[&_pre]:min-w-0",
  "[&_pre]:max-w-full",
  "[&_pre_code]:whitespace-pre-wrap",
].join(" ");

interface MdContentProps {
  html: string;
  className?: string;
}

export default function MdContent({ html, className = "" }: MdContentProps) {
  return (
    <div
      className={className ? `${MD_CLASSES} ${className}` : MD_CLASSES}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
