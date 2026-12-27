import Markdown from "react-markdown";

// Only render inert formatting and explicit web links. No HTML parser,
// images, embeds or other elements that make requests while reading.
export default function CommentBody({ text }: { text: string }) {
  return (
    <Markdown
      skipHtml
      allowedElements={["p", "br", "hr", "blockquote", "ul", "ol", "li", "em", "strong", "code", "pre", "a"]}
      unwrapDisallowed
      components={{
        a: ({ href, children }) => href && /^https?:\/\//i.test(href) ? <a href={href} rel="noreferrer nofollow ugc">{children}</a> : <>{children}</>,
      }}
    >
      {text}
    </Markdown>
  );
}
