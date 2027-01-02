import test from "node:test";
import assert from "node:assert/strict";
import { fillDescriptions, sameYear, shareDescription, siblingRows } from "./sharedMares.mjs";

// 2 January 2027: "ensure any notes, descriptions, pictures of mares are shared across all accounts"
function db(rows) {
  const run = async (sql, args) => {
    if (/WHERE id = \? LIMIT 1/.test(sql)) return rows.filter((r) => r.id === args[0]);
    if (/WHERE name_key = \?$/.test(sql)) return rows.filter((r) => r.name_key === args[0]);
    if (/physical IS NOT NULL/.test(sql)) return rows.filter((r) => args.includes(r.name_key) && r.physical).sort((a, b) => b.id - a.id);
    if (/^UPDATE my_mares SET physical/.test(sql)) {
      const [text, ...ids] = args;
      for (const r of rows) if (ids.includes(r.id)) r.physical = text;
      return { affectedRows: ids.length };
    }
    throw new Error(sql);
  };
  return run;
}

test("two rows are the same mare when their years agree or one is not known", () => {
  assert.ok(sameYear(2015, 2015));
  assert.ok(sameYear(null, 2015));
  assert.ok(!sameYear(2015, 2009));
});

test("a description another account wrote shows on a row without one, and a save reaches every account", async () => {
  const rows = [
    { id: 1, user_id: "TomBiggs", name_key: "SERONA", foaling_year: 2015, physical: "Big, scopey bay; walks well" },
    { id: 2, user_id: "richardbrown1", name_key: "SERONA", foaling_year: 2015, physical: null },
    { id: 3, user_id: "StuartBoman", name_key: "SERONA", foaling_year: 2009, physical: null },
  ];
  const run = db(rows);
  assert.deepEqual((await siblingRows(run, 2)).map((r) => r.id), [2, 1]);
  const list = [{ ...rows[1] }, { ...rows[2] }];
  await fillDescriptions(run, list);
  assert.equal(list[0].physical, "Big, scopey bay; walks well");
  assert.equal(list[0].physicalShared, true);
  assert.equal(list[1].physical, null, "a mare of the name foaled in 2009 is another mare");
  assert.equal(await shareDescription(run, 2, "Richard's read"), 1);
  assert.equal(rows[0].physical, "Richard's read");
  assert.equal(rows[2].physical, null);
});
