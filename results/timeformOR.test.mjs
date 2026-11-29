import test from "node:test";
import assert from "node:assert/strict";
import { attachTimeformOR, runKey } from "./timeformOR.mjs";

test("each run gets the official rating timeform_symbols holds for that horse on that day", async () => {
  const rows = [
    { horseName: "ABASHIRI", meetingDate: "2026-05-03 00:00:00" },
    { horseName: "ABASHIRI", meetingDate: "2026-05-24 00:00:00" },
    { horseName: "KON TIKI", meetingDate: new Date("2026-11-19T00:00:00Z") },
  ];
  const asked = [];
  const runQuery = async (sql, args) => {
    asked.push({ sql, args });
    return [
      { horseName: "Abashiri", day: "2026-05-03", officialRating: 104 },
      { horseName: "KON TIKI", day: "2026-11-19", officialRating: 98 },
    ];
  };
  await attachTimeformOR(rows, { runQuery });
  assert.deepEqual(rows.map((r) => r.timeformOR), [104, null, 98]);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].args, ["ABASHIRI", "KON TIKI", "2026-05-03 00:00:00", "2026-05-24 00:00:00", "2026-11-19 00:00:00"]);
});

test("no runs, no query", async () => {
  let called = false;
  await attachTimeformOR([], { runQuery: async () => { called = true; return []; } });
  assert.equal(called, false);
});

test("the key ignores case and the time of day", () => {
  assert.equal(runKey("Abashiri", "2026-05-03 00:00:00"), runKey("ABASHIRI", "2026-05-03"));
});
