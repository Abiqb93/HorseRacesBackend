import test from "node:test";
import assert from "node:assert/strict";
import { identityFromRuns, identityChanges } from "./trackerIdentity.mjs";

const run = (o) => ({ horseName: "DUSKAURA", horseCode: "628624", ...o });

test("Duskaura's details come from his own runs", () => {
  const id = identityFromRuns([
    run({ meetingDate: "2026-03-01", sireName: "TWILIGHT SON", damName: "ROYAL SEAL", trainerFullName: "Old Yard", silkCode: "00882181" }),
    run({ meetingDate: "2026-11-20", trainerFullName: "Tony Carroll", ownerFullName: "The Tricky Trees", horseAge: 3, silkCode: "" }),
  ], "Duskaura");
  assert.equal(id.sireName, "TWILIGHT SON");
  assert.equal(id.damName, "ROYAL SEAL");
  assert.equal(id.trainerFullName, "Tony Carroll");
  assert.equal(id.ownerFullName, "The Tricky Trees");
  assert.equal(id.horseAge, "3");
  assert.equal(id.silkCode, "00882181");
  assert.equal(id.lastRun, "2026-11-20");
});

test("refuses runs that are not one horse of the record's name", () => {
  assert.equal(identityFromRuns([], "DUSKAURA"), null);
  assert.equal(identityFromRuns([run({}), run({ horseCode: "1" })], "DUSKAURA"), null);
  assert.equal(identityFromRuns([run({ horseName: "DEFIANTLY" })], "DUSKAURA"), null);
  assert.ok(identityFromRuns([run({ horseName: "DUSKAURA (IRE)" })], "Duskaura"));
});

test("lists only the fields that change, and never blanks one", () => {
  const changes = identityChanges(
    [{ id: 1036, sireName: "KAMEKO", damName: "ROHERYN", horseAge: "3", silkCode: "871427" }],
    { sireName: "TWILIGHT SON", damName: "ROHERYN", horseAge: "3", silkCode: null },
  );
  assert.deepEqual(changes, [{ id: 1036, field: "sireName", from: "KAMEKO", to: "TWILIGHT SON" }]);
});
