# One image with an embedded React UI

One Go binary serves ingestion, the API, background work, and the UI, and applies its own migrations at startup. The UI is React and TypeScript, built with Vite and embedded in the binary, because a dense interface with filters, charts, and stack traces is easier to maintain that way than with server templates. Node.js is needed only at build time.

## Consequences

Several replicas can start at the same time, so migrations and scheduled work must hold a database lock.
