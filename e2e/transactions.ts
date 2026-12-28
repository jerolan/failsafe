import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { built } from "./sdks.ts";

const exec = promisify(execFile);

export async function sendTransactions(dsn: string) {
  const env = { PATH: process.env.PATH!, HOME: built, SENTRY_DSN: dsn };
  const jar = join(built, "sentry-8.22.0.jar");
  const bytes = await readFile(jar).catch(async () => {
    const response = await fetch("https://repo.maven.apache.org/maven2/io/sentry/sentry/8.22.0/sentry-8.22.0.jar");
    if (!response.ok) throw Error(`Cannot download Sentry Java: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  });
  if (createHash("sha256").update(bytes).digest("hex") !== "ed0273ce8b0146cbf2799926932a8b597880954900050702eb8ea9f1e33a18e1") throw Error("Unexpected Sentry Java archive");
  await writeFile(jar, bytes);
  const home = process.env.JAVA_HOME ?? await exec("mise", ["where", "java@corretto-21"]).then(result => result.stdout.trim(), () => undefined);
  await exec(home ? join(home, "bin", "java") : "java", ["-cp", jar, join(import.meta.dirname, "sdks/java/Checkout.java")], { env });
  await exec(process.execPath, [join(import.meta.dirname, "sdks/node/transaction.mjs")], { env });
}
