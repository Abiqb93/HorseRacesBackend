import test from "node:test";
import assert from "node:assert/strict";
import { damNameOf, damKey, trackMareAsDam } from "./damTracking.mjs";

const fakeDb = (held = []) => {
  const calls = [];
  const runQuery = async (sql, args) => {
    calls.push({ sql, args });
    if (/^SELECT/.test(sql)) return held.map((damName) => ({ damName }));
    return { insertId: 1 };
  };
  return { runQuery, calls, inserts: () => calls.filter((c) => /^INSERT/.test(c.sql)) };
};

test("a dam's name loses its country, and capitals become title case", () => {
  assert.equal(damNameOf("SPIRIT OF BRITTANY"), "Spirit of Brittany");
  assert.equal(damNameOf("Angel Vision (IRE)"), "Angel Vision");
  assert.equal(damNameOf("Dainty's Daughter"), "Dainty's Daughter");
  assert.equal(damNameOf("  "), "");
});

test("names of one dam match whatever their casing or punctuation", () => {
  assert.equal(damKey("POET'S VANITY"), damKey("Poets Vanity"));
  assert.equal(damKey("Cash In The Hand"), damKey("Cash in the Hand"));
  assert.notEqual(damKey("Folk Song"), damKey("Folk Dance"));
});

test("a new mare is tracked as a dam with no horses, for the user who added her", async () => {
  const db = fakeDb();
  assert.equal(await trackMareAsDam({ runQuery: db.runQuery, userId: "richardbrown1", horseName: "WILD RYE" }), "added");
  const [ins] = db.inserts();
  assert.deepEqual(ins.args, ["Wild Rye", "[]", "richardbrown1"]);
});

test("a dam the user already tracks is not added twice", async () => {
  const db = fakeDb(["Cash In The Hand"]);
  assert.equal(await trackMareAsDam({ runQuery: db.runQuery, userId: "richardbrown1", horseName: "Cash in the Hand" }), "held");
  assert.equal(db.inserts().length, 0);
});

test("nothing is written without a user or a name", async () => {
  const db = fakeDb();
  assert.equal(await trackMareAsDam({ runQuery: db.runQuery, userId: "", horseName: "Wild Rye" }), "skipped");
  assert.equal(await trackMareAsDam({ runQuery: db.runQuery, userId: "u1", horseName: "" }), "skipped");
  assert.equal(db.calls.length, 0);
});
