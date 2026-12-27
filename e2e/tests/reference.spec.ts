import { readFile } from "node:fs/promises";
import { createProject, dsnFor, expect, setUp, test } from "../harness.ts";
import { cases, type Observation, observe } from "../reference/cases.ts";

/** Failsafe differs from GlitchTip here on purpose. */
const decisions: Record<string, Observation & { why: string }> = {
  "envelope without a final slash": { status: 200, events: 1, why: "GlitchTip fails with an internal error" },
  "event id is not valid": { status: 200, events: 1, why: "A new ID keeps an error that GlitchTip drops without a message" },
  "wrong types in the event": { status: 200, events: 1, why: "One bad field must not lose the error" },
  "empty store event": { status: 200, events: 1, why: "The envelope endpoint of GlitchTip accepts the same event" },
  "unknown item before an event": { status: 200, events: 1, why: "The protocol tells servers to ignore unknown items, not the items after them" },
  // The SDK receives success only after its event is stored.
  "only an event that is not JSON": { status: 400, events: 0, why: "Nothing was stored" },
  "length over the end": { status: 400, events: 0, why: "Nothing was stored" },
  "event that is not JSON before an event": { status: 400, events: 1, why: "One of the events was not stored" },
};

test("Failsafe answers and stores like GlitchTip", async ({ server, database }) => {
  const session = await setUp(server);
  const projects = [];
  for (let i = 0; i <= (await cases()).length; i++) projects.push(await createProject(server, session));
  const observed = await observe(
    projects.map((project) => dsnFor(project, server)),
    async () => (await database.sql("select count(e) from projects p left join events e on e.project_id = p.id group by p.id order by p.id")).split("\n").map(Number),
  );
  const expected = JSON.parse(await readFile(new URL("../reference/ingest.json", import.meta.url), "utf8")) as Record<string, Observation>;
  for (const [name, { why: _, ...observation }] of Object.entries(decisions)) {
    expect(expected[name], `${name} is not a difference anymore`).not.toEqual(observation);
    expected[name] = observation;
  }
  expect(observed).toEqual(expected);
});
