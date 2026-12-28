# Send alerts to chat

Open **Alerts**, create or edit a rule, and select **Add webhook** if you need another recipient. Choose a format. Existing webhooks keep the generic JSON format with `text` and `attachments`.

| Format | Address and access |
| --- | --- |
| Slack | Incoming webhook URL for the channel |
| Discord | Channel webhook URL, including the webhook token |
| Google Chat | Space webhook URL, including `key` and `token` |
| Microsoft Teams | Workflows URL for **When a Teams webhook request is received**, with **Anyone** allowed. The workflow must post the Adaptive Card. Acceptance confirms receipt by the workflow. |
| ntfy | Topic URL with permission to publish |
| Zulip | Server URL, bot email, bot API key and channel name. Subscribe the bot to the channel. Use a separate rule for each channel on the same server. Messages use the **Failsafe alerts** topic. |
| Feishu (Lark) | Custom bot webhook URL. Allow the server IP or the keyword `Failsafe`. Signature verification is unsupported. |

Use HTTPS. Members with access to the rule can read its addresses and credentials. Use a dedicated bot. Rotate credentials if an address leaks.

Enter additional tag names separated by commas. Select **Send test** to send the newest issue or a sample if the project has no issues. If the tool refuses it, check the short reply below the button. Save the rule to enable delivery.

Chat messages show the issue link, project, issue ID, culprit and available tags. Failsafe displays event data as literal text and shortens long messages, so a batch may show fewer issues than the count. Open the rule for delivery history. Redirects are blocked. The same private network restrictions and retry schedule apply to chat and generic webhooks.
