# Alerts

Failsafe calls a webhook when an issue has enough events in a time. A member makes the rules.

## Sub-features

- Create, edit, and delete the rules of a project: number of events, minutes, environments, and webhooks.
- Send a test to a webhook before you save the rule.
- An issue that meets a rule sends one alert for that rule, with a link to the issue. A regression does not send another one.
- A failed delivery is tried again: 5 attempts in about 36 minutes. The page of the rule shows the result.
- Webhooks cannot reach the network of the server, unless the operator sets `ALLOW_PRIVATE_WEBHOOKS`.

## How to get to it (user POV)

Log in, and select "Alerts". The page of a project also has the link "Create an alert rule".

## Driving it with a local receiver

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

Automated proof: `cd e2e && npx playwright test alerts`. It compares the conditions with recorded behavior of GlitchTip.

## Gotchas

- Failsafe evaluates the rules every 15 seconds.
- An issue sends only one alert for a rule. To see another alert, send a different error or make a new rule.
- A receiver can get a message two times if the server dies before it stores the answer. The header `Failsafe-Delivery` is then the same.
- In the log, an address that a member entered does not appear, because it can contain a secret.
