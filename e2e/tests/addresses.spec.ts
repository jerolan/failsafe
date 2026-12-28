import { expect, owner, Server, setUp, test, until } from "../harness.ts";
import { queuedWrites } from "../queued-writes.ts";
import { Smtp } from "../smtp.ts";

const path = "/api/0/users/me/emails/";
function call(s: Server, cookie: string, method: string, body?: object, route = path) {
  return fetch(s.url + route, { method, headers: { cookie }, body: JSON.stringify(body) });
}

test("two replicas confirm only one owner, then switch and remove", async ({ database }) => {
  const smtp = await Smtp.start();
  try {
    const options = smtp.options({ ENABLE_USER_REGISTRATION: "true" });
    const a = await Server.start(database, options);
    const { cookie } = await setUp(a);
    const b = await Server.start(database, options);
    const post = (route: string, body: object, session = "") => call(a, session, "POST", body, "/internal/" + route);
    async function proof(index: number) {
      await until("mail arrives", async () => smtp.mails.length > index);
      return { token: new URL(smtp.mails[index]!.mail.text!.match(/https?:\/\/\S+/)![0]).hash.slice(1) };
    }
    expect((await call(a, cookie, "GET")).status).toBe(200);
    await post("resend-confirmation", {}, cookie);
    await post("confirm-email", await proof(0));
    const second = await post("register", { ...owner, email: "second@example.com" });
    const other = second.headers.get("set-cookie")!.split(";")[0]!;
    await post("confirm-email", await proof(1));
    const address = { email: "shared@example.com" };
    const write = (method: string) => call(a, cookie, method, address);
    expect(await (await write("POST")).json()).toEqual({ ...address, isPrimary: false, isVerified: false });
    expect((await write("PUT")).status).toBe(400);
    await proof(2);
    expect((await call(a, cookie, "POST", address, path + "confirm/")).status).toBe(204);
    const first = await proof(3);
    expect((await call(b, other, "POST", address)).status).toBe(201);
    const last = await proof(4);
    const race = await queuedWrites(database, () => post("confirm-email", first), () => call(b, "", "POST", last, "/internal/confirm-email"));
    expect(race.map(r => r.status).sort()).toEqual([204, 400]);
    const winner = race[0]!.status === 204 ? cookie : other;
    const old = winner === cookie ? owner : { ...owner, email: "second@example.com" };
    const login = await post("login", old);
    const extra = login.headers.get("set-cookie")!.split(";")[0]!;
    await post("recover", { email: old.email });
    const reset = await proof(5);
    expect(await (await call(b, winner, "PUT", address)).json()).toEqual({ ...address, isPrimary: true, isVerified: true });
    expect((await call(a, extra, "GET")).status).toBe(401);
    expect((await call(a, "", "PUT", { ...reset, passwordNew: "golden bicycle", passwordVerify: "golden bicycle" }, "/internal/reset-password")).status).toBe(400);
    await until("old mailbox notified", async () => smtp.mails.length > 6);
    expect(smtp.mails[6]!.mail.to).toMatchObject({ value: [{ address: old.email }] });
    expect((await call(b, winner, "DELETE", address)).status).toBe(400);
    expect((await call(b, winner, "DELETE", { email: old.email })).status).toBe(204);
    expect(await (await call(a, winner, "GET")).json()).toEqual([{ ...address, isPrimary: true, isVerified: true }]);
  } finally { await smtp.stop(); }
});
