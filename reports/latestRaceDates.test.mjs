import test from "node:test";
import assert from "node:assert/strict";
import { REPORT_DATES, latestDateSql, isoDay, latestRaceDates } from "./latestRaceDates.mjs";

test("the SQL reads day-first and ISO dates and names only its own table", () => {
  const sql = latestDateSql("report_blacktype_fillies", "Last_Run_Date");
  assert.match(sql, /STR_TO_DATE\(LEFT\(`Last_Run_Date`, 10\), '%d-%m-%Y'\)/);
  assert.match(sql, /STR_TO_DATE\(LEFT\(`Last_Run_Date`, 10\), '%Y-%m-%d'\)/);
  assert.match(sql, /FROM `report_blacktype_fillies`$/);
  assert.throws(() => latestDateSql("x; DROP TABLE y", "d"));
});

test("a date comes back as YYYY-MM-DD, nothing as null", () => {
  assert.equal(isoDay(new Date("2026-12-13T00:00:00Z")), "2026-12-13");
  assert.equal(isoDay("2026-12-14 00:00:00"), "2026-12-14");
  assert.equal(isoDay(null), null);
  assert.equal(isoDay("13-12-2026"), null);
});

test("each report gets its latest race, and the time its table was written", async () => {
  const db = {
    query(sql, params, cb) {
      if (sql.includes("information_schema")) return cb(null, params[0].map((t) => ({ t, u: "2026-12-14T12:52:00Z" })));
      if (sql.includes("report_blacktype_fillies`")) return cb(null, [{ d: new Date("2026-12-13T00:00:00Z") }]);
      if (sql.includes("report_trainer_uplift_moves")) return cb(new Error("gone"));
      return cb(null, [{ d: "2026-12-14" }]);
    },
  };
  const got = await latestRaceDates(db);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(REPORT_DATES).sort());
  assert.deepEqual(got.blacktype_fillies, { race: "2026-12-13", rebuilt: "2026-12-14T12:52:00.000Z" });
  assert.equal(got.potential_stallions.race, null);
  assert.equal(got.potential_stallions.rebuilt, "2026-12-14T12:52:00.000Z");
  assert.equal(got.trainer_uplift.race, null);
});
