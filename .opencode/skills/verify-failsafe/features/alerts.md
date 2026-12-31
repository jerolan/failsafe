# Alerts

Failsafe sends an email or calls a webhook when an issue has enough events in a time. A member makes the rules.

## Sub-features

- Create, edit, and delete the rules of a project: number of events, minutes, environments, and recipients.
- Send a test to a recipient before you save the rule. It shows the newest issue of the project, or "Failsafe test" if there is none.
- An issue that meets a rule sends one alert for that rule, with a link to the issue. A regression does not send another one. Issues that meet the rule at the same time share one alert.
- A failed delivery is tried again: 5 attempts in about 36 minutes. Check for retries after connection failures and HTTP 408, 429 and 5xx. Feishu, Zulip and Slack can also trigger a retry if a successful response cannot be read. The page of the rule shows the result.
- Each email address gets its own email. Without `SMTP_HOST`, Failsafe works, and the form explains that email is not configured.
- Webhooks cannot reach the network of the server, unless the operator sets `ALLOW_PRIVATE_WEBHOOKS`.

## How to get to it (user POV)

Log in, and select "Alerts". The page of a project also has the link "Create an alert rule".

Without SMTP, open **Create an alert rule**. Check that the signed-in request to `GET /internal/alert-settings` returns `{"email":false}` and the form explains why email is unavailable.

## Driving webhooks with a local receiver

1. Start the instance so that it can call this computer: `ALLOW_PRIVATE_WEBHOOKS=true instance.sh up`. Then run `instance.sh setup` and `instance.sh dsn`.
2. Start a receiver that prints each request, in another terminal:

   ```sh
   node -e 'require("http").createServer((q,r)=>{let b="";q.on("data",c=>b+=c).on("end",()=>{console.log(q.headers["failsafe-delivery"],b);r.writeHead(+process.env.CODE||200).end()})}).listen(18290)'
   ```

3. From the container, the address of this computer is the gateway of its network: `docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' failsafe-verify-default-failsafe-1`.
4. Open `/projects/demo`, select "Create an alert rule", enter a name and `http://<gateway>:18290/`, and select "Send test". The receiver prints "Failsafe test".
5. Select "Create rule", and send an error: `cd e2e && node sdks.ts node crash "<dsn>"`. In less than 30 seconds, the receiver prints an alert with a link to the issue, and the page of the rule shows "Delivered".
6. Start the receiver with `CODE=503`, and send another error (`python crash`). The page shows "Trying again". Start it without `CODE`: the page shows "Delivered after 2 attempts".
7. Edit the rule, look at it at 390 px width, and delete it.
8. Run `instance.sh up` without the variable. "Send test" to the same address now shows the reason and the setting.

## Driving email with a local SMTP server

1. In another terminal, run `cd e2e && node smtp.ts 18291`. It is a real SMTP server that prints each email.
2. Start the instance with it: `SMTP_HOST=host.docker.internal SMTP_PORT=18291 SMTP_ENCRYPTION=none SMTP_FROM='Failsafe <alerts@example.com>' instance.sh up`. Then run `instance.sh setup` and `instance.sh dsn`.
3. Open `/alerts/new`. The first recipient is your own email address. Select "Send test": the server prints "Failsafe test", and the form shows "The email server accepted the test".
4. Add a second email address, select "Create rule", and send an error. The server prints one email for each address, with a link that opens the issue.
5. Start the server with `CODE=451`, and send another error. The page shows "Trying again" with the answer of the server. Start it without `CODE`: the page shows "Delivered after 2 attempts".
6. Run `instance.sh up` without the settings. "Add email" is disabled, and the form tells which settings are necessary.

Encryption and login need a trusted certificate, so only the automated proof covers them.

Automated proof: `cd e2e && npx playwright test alerts email`. It compares the conditions with recorded behavior of GlitchTip.

## Gotchas

- Failsafe evaluates the rules every 15 seconds.
- A new rule also sends an alert for an older issue that gets its events in the time of the rule. Wait one minute after the last event before you create a rule for a test.
- An issue sends only one alert for a rule. To see another alert, send a different error or make a new rule.
- A receiver or a person can get a message two times if the server dies before it stores the answer. The header `Failsafe-Delivery`, or the `Message-ID` of the email, is then the same.
- In the log, an address that a member entered does not appear, because it can contain a secret.

## Chat formats

Use the local receiver above with no production credentials. Select **Feishu (Lark)** in **Format**. Change the receiver to answer with a body: HTTP 200 with `{"code":19024,"msg":"Key Words Not Found"}` and select **Send test**. Check the refusal below the button. Return `{"code":0}` and try again. Save the rule and reload to check the format. For all seven formats, run `tests/chat.spec.ts` in `e2e/` against the built image. Its local HTTP server checks requests and returns example replies. Another format in **Format** removes the address that you entered. Members who can edit a rule can read its addresses and keys.

## Team alert email

In Profile, clear **Email me by default** and set one project to **On**. Reload and check both settings. In Alerts, create a rule with **Add team members** and remove the fixed address. Send a new error. Check that each subscribed team member receives a separate message with a Profile link. Add the same address as a fixed recipient and send another new error. Expect one message. Without SMTP, Profile still saves both settings and explains why no email leaves.
