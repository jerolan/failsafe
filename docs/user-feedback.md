# User feedback

Choose **Feedback** to read reports across projects, newest first. Open the linked issue to see what people were doing when the error happened. A report can arrive first: refresh after the error arrives. A report without an associated event stays on the Feedback page.

In a browser app with a Sentry SDK and a Failsafe DSN, ask for details after an error:

```js
const eventId = Sentry.captureException(error);
Sentry.showReportDialog({ eventId, title: "What went wrong at checkout?" });
```

The dialog requires a name, an email address and a description. Another submission for the same event replaces the previous answer. To translate the form, set `lang` and supply `title`, `subtitle`, `subtitle2`, `labelName`, `labelEmail`, `labelComments`, `labelClose`, `labelSubmit`, `successMessage`, `errorGeneric` and `errorFormEntry`. The theme follows the device unless you pass `theme: "light"` or `theme: "dark"`. Allow the Failsafe origin in the application's `script-src` and `connect-src` policies.

For reports at any time, add `Sentry.feedbackIntegration()` to the SDK's integrations or call `Sentry.captureFeedback({ message, associatedEventId: eventId })`. The event ID is optional here. These submissions have separate IDs and do not create error issues. Failsafe keeps the text (up to 4,096 characters), name (128) and email (75). It does not save screenshots.

Anyone with a public DSN can submit feedback. Treat the sender's identity as unverified. Only signed-in organization members can read reports. Reports expire according to `RETENTION_DAYS` from submission. Deleting a project removes its reports; deleting an issue removes reports linked to its stored events.

On an issue, **User feedback** above the event shows its newest report. **Other feedback** below the event lists the remaining reports, including reports from other events on the same issue.

With an API token that has `event:read`, `event:write` or `event:admin`, use `GET /api/0/issues/{id}/user-reports/` or `GET /api/0/organizations/{org}/issues/{id}/user-reports/`. Follow the `Link` header for older reports. Issue detail includes `userReportCount`. Event detail includes `userReport`, or `null` when there is no answer.
