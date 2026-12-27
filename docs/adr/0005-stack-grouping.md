# Match either stack fingerprint within a project

A line number, transaction or customer ID can change while the bug stays the same. Compare exception types and calls. Use application calls to tolerate library updates and all calls to tolerate changes in which frames the SDK marks as application code. When neither stack contributes, normalize changing values in the exception or message. An SDK can still set an explicit fingerprint or extend `{{ default }}`.

PostgreSQL owns the mapping from each fingerprint to one issue per project. Prefer the application fingerprint when both already point to different issues. Add missing fingerprints without merging existing issues. Keep the primary fingerprint on each new event so it can follow that fingerprint if an operator later splits an issue.

For a new fingerprint, serialize discovery per project before taking event or row locks. Recheck after waiting and between events in the same batch. A retry with another payload must not create an empty issue. Existing fingerprints bypass the project lock.

## Upgrade and source maps

Existing events and statuses stay in place. Literal SDK fingerprints keep their encoding. The first recurrence under the new default rules normally opens a new issue. Keep the old unique index for replicas still writing during an upgrade. Old events have no separate fingerprint; their issue retains it.

Only source maps available at ingestion affect grouping. Upload maps before releasing a build. Later uploads do not move stored events. The newest stored event supplies the issue title, culprit, severity and searchable text.
