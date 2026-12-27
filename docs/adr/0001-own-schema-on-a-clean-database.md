# Own schema on a clean database

The previous attempt added a GlitchTip compatibility layer on top of a different schema, and that layer made every later change harder. Failsafe owns its schema from the first migration and starts on an empty database. It never reads or writes GlitchTip tables at runtime.

## Consequences

- A GlitchTip database cannot be connected directly. Existing applications move by changing their DSN, and old issues stay behind.
- An importer can come later as a separate tool. It must not affect the runtime schema.
