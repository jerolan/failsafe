import type { ReactNode } from "react";

export function Loading() {
  return (
    <p className="loading" role="status">
      Loading…
    </p>
  );
}

export function ErrorMessage({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div className="notice error" role="alert">
      <span>{error.message}</span>
      {onRetry && <button onClick={onRetry}>Try again</button>}
    </div>
  );
}

/** Says why there is nothing to show. `page` is for an answer that is the whole page. */
export function Empty({ title, page, children }: { title: string; page?: boolean; children?: ReactNode }) {
  const Heading = page ? "h1" : "h2";
  return (
    <div className="empty">
      <Heading>{title}</Heading>
      {children}
    </div>
  );
}
