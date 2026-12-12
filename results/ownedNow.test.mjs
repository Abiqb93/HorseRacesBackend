import test from "node:test";
import assert from "node:assert/strict";
import { latestOwnerRunsSql, namesStillOwnedBy } from "./ownedNow.mjs";

// What the database returns: each horse's latest run that names an owner.
// King's Gambit (593404) ran last for Wathnan Racing; the namesake KINGS
// GAMBIT (275374) last ran in 2012 for Mrs Fitri Hay. Names compare without
// case in the database, so the two arrive as one name in different case.
const LATEST = [
  { horseName: "KING'S GAMBIT", horseCode: "593404", ownerFullName: "Wathnan Racing" },
  { horseName: "CITY OF GOLD", horseCode: "651466", ownerFullName: "Mrs John Magnier" },
  { horseName: "CITY OF GOLD", horseCode: "602533", ownerFullName: "Ecurie Boisnard" },
];

test("a namesake's run does not take a horse off its owner's list", () => {
  assert.deepEqual(namesStillOwnedBy(LATEST, "WATHNAN RACING", ["King's Gambit"]), ["King's Gambit"]);
  assert.deepEqual(namesStillOwnedBy(LATEST, "Mrs John Magnier", ["City Of Gold"]), ["City Of Gold"]);
});

test("a horse sold on leaves the list, and one the owner never had stays off it", () => {
  assert.deepEqual(namesStillOwnedBy(LATEST, "Mrs Fitri Hay", ["King's Gambit"]), []);
  assert.deepEqual(namesStillOwnedBy(LATEST, "Wathnan Racing", ["City Of Gold"]), []);
});

test("the latest run is found per horse, not per name", () => {
  const sql = latestOwnerRunsSql(2);
  assert.match(sql, /GROUP BY horseName, horseCode/);
  assert.match(sql, /latest\.horseCode <=> a\.horseCode/);
  assert.match(sql, /IN \(\?, \?\)/);
});
