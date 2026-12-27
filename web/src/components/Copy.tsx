import { useState } from "react";

/** Shows text with a button that copies it. */
export function Copy({ label, text }: { label: string; text: string }) {
  const [state, setState] = useState("Copy");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("Copied");
    } catch {
      // Browsers allow the clipboard only on HTTPS and localhost.
      setState("Select the text to copy it");
    }
    setTimeout(() => setState("Copy"), 2000);
  };
  return (
    <div className="copy">
      <pre aria-label={label} tabIndex={0}>
        {text}
      </pre>
      <button onClick={copy} aria-label={state === "Copy" ? `Copy: ${label}` : undefined}>
        {state}
      </button>
    </div>
  );
}
