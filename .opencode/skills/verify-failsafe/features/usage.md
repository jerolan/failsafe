# Event trends and usage

1. Send an SDK error as in [ingestion](ingestion.md). On Issues, find the chart by its image role. Check the accessible name gives one event and hourly counts. Switch **Trend period** to **14 days** and check the daily counts.
2. Open the issue. Check both periods with the keyboard, including in dark mode at 360 px.
3. Send a malformed envelope with the same DSN, then with a wrong key. Expect 400 and 403. After the next two-second flush open **Usage**. Only the first refusal counts. Session updates and attachments must leave Discarded at zero. Send a client report with three discarded errors and check for three after the flush. Check the project link and both periods.
4. Restart and refresh. The stored event and flushed refusal should still appear. See [usage](../../../../docs/usage.md) for the units.
5. Check that the selector is named **Period** and that a gap separates the explanation from the table. Verify [event limits](ingestion.md#event-limits) on this page.
6. Open an extension report as in [browser security reports](projects.md#browser-security-reports) and check that only Filtered increases. Discarded, Refused, and Filtered are estimates: a server that dies can lose the last two seconds.
