# Archived events

1. On an isolated installation, send two SDK events in the same issue. Save the first event URL and its Event JSON. Keep a second issue for deletion.
2. Once their receipt day is old enough, enable the shared directory or bucket on every upgraded server as in `docs/archive.md`. Confirm that objects appear and the log has no archive errors.
3. Restart the server. Open the saved URL, compare Event JSON, follow Next and Previous, and open All events and All tags. Verify the same event from another replica.
4. Delete the second issue. Check that its URL stops working and the corresponding object disappears at the next cleanup. Keep the first event until retention expires.

5. Make one object unreadable. Its event answers 503. Restore the object, and the event opens again. Without the archive configuration, all archived events answer 503. Check that retention pauses until you restore access to the archive.
6. Merge and split issues with archived events. Tags, feedback, and Event JSON follow the events.

`compose.yaml` does not pass the archive settings, so `instance.sh` alone cannot turn it on. For an accelerated run, `e2e/tests/archive.spec.ts` ages the receipt day on a disposable database. Set `ARCHIVE_SCREENSHOT` to an absolute PNG path for the browser proof and `ARCHIVE_MINIO_IMAGE` to a MinIO image for both S3 addressing modes.
