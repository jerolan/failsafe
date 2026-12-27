// A real SMTP server on this computer, for tests.
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type ParsedMail, simpleParser } from "mailparser";
import { SMTPServer, type SMTPServerOptions } from "smtp-server";

export interface Mail {
  /** The recipients that the client named to the server. */
  to: string[];
  from: string;
  secure: boolean;
  user: string | undefined;
  /** The header List-Id. */
  list: string | undefined;
  mail: ParsedMail;
}

export const login = { username: "mailer", password: "p@ss: w%rd" };

let certificate: Promise<{ key: string; cert: string; file: string }> | undefined;
async function createCertificate() {
  const folder = await mkdtemp(join(tmpdir(), "failsafe-smtp-"));
  const [key, file] = [join(folder, "key.pem"), join(folder, "cert.pem")];
  await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=Failsafe test",
    "-addext", "subjectAltName=DNS:host.docker.internal", "-keyout", key, "-out", file,
  ]);
  await chmod(folder, 0o755); // The server in the container has another user.
  await chmod(file, 0o644);
  return { key: await readFile(key, "utf8"), cert: await readFile(file, "utf8"), file };
}

export class Smtp {
  readonly mails: Mail[] = [];
  /** Every try, also the ones that the server refuses. */
  readonly attempts: string[] = [];
  readonly logins: string[] = [];
  /** Returns the code of a refusal, or nothing to accept the recipient. */
  refuse: (to: string) => number | undefined | Promise<number | undefined> = () => undefined;
  port = 0;
  /** The file with the certificate that Failsafe must trust. */
  certificate = "";
  private server!: SMTPServer;

  static async start(options: SMTPServerOptions = {}, port = 0) {
    const smtp = new Smtp();
    const { key, cert, file } = await (certificate ??= createCertificate());
    smtp.certificate = file;
    smtp.server = new SMTPServer({
      key, cert, authOptional: true, allowInsecureAuth: true, disableReverseLookup: true,
      onAuth({ username, password, method }, _, done) {
        smtp.logins.push(method);
        if (username === login.username && password === login.password) done(null, { user: username });
        else done(Object.assign(new Error("Wrong login"), { responseCode: 535 }));
      },
      async onRcptTo({ address }, _, done) {
        smtp.attempts.push(address);
        const code = await smtp.refuse(address);
        done(code ? Object.assign(new Error(`<${address}> is refused`), { responseCode: code }) : null);
      },
      async onData(stream, { envelope, secure, user }, done) {
        const mail = await simpleParser(stream);
        smtp.mails.push({ to: envelope.rcptTo.map(({ address }) => address), from: (envelope.mailFrom as { address: string }).address, secure, user: user as string, list: mail.headerLines.find(({ key }) => key === "list-id")?.line.replace(/^.*: /, ""), mail });
        done();
      },
      ...options,
    });
    smtp.server.on("error", () => {}); // A client that leaves is normal here.
    await new Promise<void>((resolve) => smtp.server.listen(port, "0.0.0.0", resolve));
    smtp.port = (smtp.server.server.address() as AddressInfo).port;
    return smtp;
  }

  stop = () => new Promise<void>((resolve) => this.server.close(resolve));

  /** The settings of the operator, and the certificate file. */
  options = (env: Record<string, string> = {}) => ({
    env: {
      ALLOW_PRIVATE_WEBHOOKS: "true", SMTP_HOST: "host.docker.internal", SMTP_PORT: String(this.port), SMTP_FROM: "Failsafe <alerts@example.com>",
      SMTP_USERNAME: login.username, SMTP_PASSWORD: login.password, SSL_CERT_FILE: "/smtp.pem", ...env,
    },
    files: { "/smtp.pem": this.certificate },
  });

  recipients = () => this.mails.flatMap(({ to }) => to).sort();
}

// `node smtp.ts <port>` prints each email. With CODE=451, it refuses them.
if (import.meta.main) {
  const smtp = await Smtp.start({}, Number(process.argv[2]));
  smtp.refuse = (to) => {
    const code = Number(process.env.CODE) || undefined;
    if (code) console.log(`refused ${to} with ${code}`);
    return code;
  };
  smtp.mails.push = (...mails) => {
    for (const { to, mail } of mails) console.log(`--- to ${to}\nSubject: ${mail.subject}\n\n${mail.text}`);
    return 0;
  };
  console.log(`listening on port ${smtp.port}`);
}
