import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRecord, recordOut } from "./records.mjs";

test("a record's shares are percentages that add up to no more than 100", () => {
  assert.deepEqual(checkRecord("horse", { status: "owned", own_share: "50", partners: [{ name: " Spendthrift Farm ", share: 50 }] }).errors, []);
  assert.equal(checkRecord("horse", { own_share: 60, partners: [{ name: "A", share: 41 }] }).errors.length, 1);
  assert.equal(checkRecord("horse", { own_share: 120 }).errors.length, 1);
  assert.equal(checkRecord("horse", { status: "band" }).errors.length, 1);
  assert.equal(checkRecord("mare", { status: "moved" }).errors.length, 0);
  assert.equal(checkRecord("stallion", {}).errors[0], "Unknown kind.");
  const v = checkRecord("horse", { partners: [{ name: "" }, { name: "B", share: "", client_id: "7" }] }).value;
  assert.deepEqual(v.partners, [{ name: "B", share: null, client_id: 7 }]);
  assert.equal(v.own_share, null);
});

test("a stored row reads back with its partners", () => {
  const r = recordOut({ kind: "horse", horse_key: "x", name: "X", status: "sold", own_share: "33.300", partners: '[{"name":"A","share":66.7}]', notes: null });
  assert.equal(r.own_share, 33.3);
  assert.equal(r.partners[0].name, "A");
  assert.deepEqual(recordOut({ partners: "not json", own_share: null }).partners, []);
});
