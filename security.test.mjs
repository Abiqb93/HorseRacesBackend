// The general table routes (GET /api/:tableName, /api/going/:table) and the assistant serve every table in
// validTables to anyone, whole. A table of logins must never be one of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("./server.jsx", import.meta.url), "utf8");
const list = src.match(/const validTables = \[([\s\S]*?)\];/)[1];
const names = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);

test("no table of logins is served by the general table routes", () => {
  assert.ok(names.length > 20);
  for (const banned of ["UserAccounts", "mr_sessions", "mr_members", "yl_sessions", "yl_members", "profile_access"]) assert.ok(!names.includes(banned), banned);
});

test("the assistant's extra tables hold no logins", () => {
  const extra = src.match(/const AI_EXTRA_TABLES = \[([\s\S]*?)\];/)[1];
  assert.ok(!/UserAccounts|mr_sessions|yl_sessions/.test(extra));
});
