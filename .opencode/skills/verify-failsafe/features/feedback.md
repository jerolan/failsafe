# Read user feedback

1. Sign in, create a browser project and open **Feedback**. Check the instructions for sending a first report.
2. On a different origin, initialize the browser SDK with that DSN and `Sentry.feedbackIntegration()`. Call `Sentry.showReportDialog({ eventId: Sentry.captureException(new Error("Checkout failed")) })`.
3. Tab through the form. Escape closes it and restores focus. Open it again, enter a name, email and description and send. Check the confirmation.
4. Send a second message through **Report a Bug** and another with `Sentry.captureFeedback({ message: "Missing receipt" })`.
5. Refresh **Feedback**. Check all three messages. Open **Checkout failed** and check the name, email and description under **User feedback**. Check the same steps in dark mode on a narrow screen.

Automated drive: `cd e2e && npx playwright test feedback.spec.ts`.

Send two events with the same fingerprint and answer both dialogs. Switch between events and check that only the current answer appears above the event. The other answer appears beside the comments. With an `event:read` token, check both reports at `/api/0/issues/{id}/user-reports/` and `userReportCount: 2` on the issue detail.
