/** The Winchell CRM's own tables: every statement the Mill Ridge router sends reaches wc_ tables, never mr_ ones. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { TABLES, ADDED_COLUMNS } from "../millridge/schema.mjs";
import { toWinchell, winchellDb, winchellEnv } from "./router.mjs";
import { EXAMPLES } from "./examples.mjs";
import { validate } from "../millridge/validate.mjs";

test("every table the schema makes is a wc_ table", () => {
  for (const t of TABLES) {
    const sql = toWinchell(t);
    assert.doesNotMatch(sql, /\bmr_/, sql.slice(0, 60));
    assert.match(sql, /CREATE TABLE IF NOT EXISTS wc_/);
  }
  assert.match(toWinchell("SELECT * FROM mr_tasks t JOIN mr_clients c ON c.id = t.client_id"), /FROM wc_tasks t JOIN wc_clients c/);
  // an index name or a value that merely contains mr_ is left alone
  assert.equal(toWinchell("KEY idx_mr_task_due (due_at)"), "KEY idx_mr_task_due (due_at)");
});

test("a table passed as a value is renamed, other values are not", () => {
  const seen = [];
  const db = winchellDb({ query: (sql, params, cb) => { seen.push([sql, params]); cb?.(null, []); } });
  for (const [table, col] of ADDED_COLUMNS) db.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_NAME = ? AND COLUMN_NAME = ?", [table, col], () => {});
  db.query("SELECT * FROM mr_clients WHERE name = ?", ["mr_smith"], () => {});
  db.query("SELECT 1", () => {});
  assert.ok(seen.slice(0, ADDED_COLUMNS.length).every(([, p]) => p[0].startsWith("wc_")));
  // a value shaped like a table name is renamed (the CRM passes table names only in the added-columns check)
  assert.deepEqual(seen.at(-2), ["SELECT * FROM wc_clients WHERE name = ?", ["wc_smith"]]);
  assert.equal(seen.at(-1)[0], "SELECT 1");
});

test("Mill Ridge's team settings never reach the Winchell router", () => {
  const env = winchellEnv({ MILLRIDGE_MEMBERS: "someone", MILLRIDGE_OWNER: "mr-owner", WINCHELL_MEMBERS: "a,b" });
  assert.equal(env.MILLRIDGE_OWNER, undefined);
  assert.equal(env.MILLRIDGE_MEMBERS, "a,b");
});

test("the examples pass the CRM's own checks and name no stallion or price", () => {
  const ex = EXAMPLES("2026-12-03");
  for (const [type, row] of [["client", ex.client], ["deal", ex.deal], ["mare", ex.mare], ["task", ex.task], ["interaction", ex.interaction]]) {
    assert.deepEqual(validate(type, type === "client" ? row : { ...row, client_id: 1 }).errors, [], type); // the router sets client_id on insert
  }
  assert.equal(ex.deal.value, null);
  assert.equal(ex.deal.stallion_id, null);
  for (const v of Object.values(ex)) assert.match(JSON.stringify(v), /[Ee]xample/);
});
