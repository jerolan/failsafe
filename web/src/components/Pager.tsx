import { Link } from "react-router";

/** Links to the pages before and after this one. A cursor is empty at the ends of the list. */
export function Pager({ page, link }: { page: { previous: string; next: string }; link: (name: "before" | "after", cursor: string) => string }) {
  if (!page.previous && !page.next) return null;
  return (
    <nav className="pager list-pager" aria-label="Pages">
      {([["Previous", "before", page.previous], ["Next", "after", page.next]] as const).map(([text, name, cursor]) =>
        cursor ? (
          <Link key={text} className="button" to={link(name, cursor)}>
            {text}
          </Link>
        ) : (
          <span key={text} className="button" aria-disabled="true">
            {text}
          </span>
        ),
      )}
    </nav>
  );
}
