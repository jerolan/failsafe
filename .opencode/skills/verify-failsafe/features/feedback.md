# Read user feedback

1. Sign in, create a browser project and open **Feedback**. Check the instructions for sending a first report.
2. On a different origin, initialize the browser SDK with that DSN and `Sentry.feedbackIntegration()`. Call `Sentry.showReportDialog({ eventId: Sentry.captureException(new Error("Checkout failed")) })`.
3. Tab through the form. Escape closes it and restores focus. Open it again, enter a name, email and description and send. Check the confirmation.
4. Send a second message through **Report a Bug** and another with `Sentry.captureFeedback({ message: "Missing receipt" })`.
5. Refresh **Feedback**. Check all three messages. Open **Checkout failed** and check the name, email and description under **User feedback**. Check the same steps in dark mode on a narrow screen.

Automated drive: `cd e2e && npx playwright test feedback.spec.ts`.

Send two events with the same fingerprint and answer both dialogs. Switch between events and check that only the current answer appears above the event. The other answer appears beside the comments. With an `event:read` token, check both reports at `/api/0/issues/{id}/user-reports/` and `userReportCount: 2` on the issue detail.

Send a dialog answer before its event arrives, then the event. The answer links to its issue. Send a correction through the same dialog. The answer changes, and there is still one. Widget messages always stay separate. **Older feedback** appends the next page. Check that the earlier rows stay visible. Merge and split issues, and check that each answer follows its event.

With **Hide email addresses** in [data scrubbing](projects.md#scrub-incoming-data), new feedback has no contact email. The rules for sensitive text also apply to names and messages.
