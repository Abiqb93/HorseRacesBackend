/**
 * The Yulong routes end to end against a real MySQL/MariaDB. Runs only with YULONG_TEST_DB set
 * (a throwaway database: "host:port/name", user from YULONG_TEST_DB_USER, default root, no password);
 * otherwise skipped, so `npm test` on a machine without one passes on the unit tests alone.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import mysql from "mysql";
import bcrypt from "bcrypt";
import { createRouter } from "./router.mjs";

const SPEC = process.env.YULONG_TEST_DB;
const skip = !SPEC && "YULONG_TEST_DB not set";

let db, server, base;
const env = { YULONG_OWNER: "tomtest", YULONG_MEMBERS: "dannytest" };

before(async () => {
  if (skip) return;
  const [hostPort, name] = SPEC.split("/");
  const [host, port] = hostPort.split(":");
  db = mysql.createPool({ host, port: Number(port) || 3306, user: process.env.YULONG_TEST_DB_USER || "root", password: "", database: name });
  const q = (sql, p = []) => new Promise((ok, no) => db.query(sql, p, (e, r) => (e ? no(e) : ok(r))));
  await q("CREATE TABLE IF NOT EXISTS UserAccounts (user_id VARCHAR(64), name VARCHAR(100), email VARCHAR(200), password_hash VARCHAR(100))");
  await q("DELETE FROM UserAccounts");
  for (const t of ["yl_members", "yl_sessions", "yl_horses", "yl_care_log"]) await q(`DROP TABLE IF EXISTS ${t}`);
  const hash = await bcrypt.hash("right-password", 4);
  await q("INSERT INTO UserAccounts VALUES ('tomtest','Tom Test','tom@example.test',?),('dannytest','Danny Test','danny@example.test',?),('outsider','Out Sider','out@example.test',?)", [hash, hash, hash]);
  const app = express();
  app.use("/api/yulong", createRouter({ db, bcrypt, env }));
  await new Promise((ok) => (server = app.listen(0, ok)));
  base = `http://127.0.0.1:${server.address().port}/api/yulong`;
});

after(async () => {
  if (skip) return;
  server?.close();
  db?.end();
});

const call = async (method, path, { token, body } = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const login = async (who) => (await call("POST", "/login", { body: { login: who, password: "right-password" } })).body;

test("nothing is readable without a session", { skip }, async () => {
  for (const p of ["/me", "/team", "/horses", "/horses/616999/log"]) {
    assert.equal((await call("GET", p)).status, 401, p);
    assert.equal((await call("GET", p, { token: "x".repeat(43) })).status, 401, p);
  }
});

test("sign-in: wrong password, outsider, owner, member", { skip }, async () => {
  assert.equal((await call("POST", "/login", { body: { login: "tom@example.test", password: "wrong" } })).status, 401);
  assert.equal((await call("POST", "/login", { body: { login: "out@example.test", password: "right-password" } })).status, 403);
  const tom = await login("TOM@example.test");
  assert.equal(tom.role, "admin");
  const danny = await login("dannytest");
  assert.equal(danny.role, "member");
  assert.equal((await call("GET", "/me", { token: danny.token })).body.userId, "dannytest");
  assert.equal((await call("POST", "/logout", { token: danny.token })).status, 200);
  assert.equal((await call("GET", "/me", { token: danny.token })).status, 401);
});

test("a horse's stage and care log, stamped by who wrote them", { skip }, async () => {
  const tom = (await login("tomtest")).token;
  const danny = (await login("dannytest")).token;
  assert.equal((await call("PUT", "/horses/616999", { token: danny, body: { horse_name: "Angel Capital", stage: "resting" } })).status, 400);
  const st = await call("PUT", "/horses/616999", { token: danny, body: { horse_name: "Angel Capital", stage: "spelling" } });
  assert.equal(st.body.stage, "spelling");
  assert.equal(st.body.updated_by, "dannytest");
  assert.equal((await call("GET", "/horses", { token: tom })).body.data.length, 1);

  assert.equal((await call("POST", "/horses/616999/log", { token: danny, body: { at: "2026-12-01", kind: "vet", text: "" } })).status, 400);
  const e = await call("POST", "/horses/616999/log", { token: danny, body: { at: "2026-12-01", kind: "vet", text: "Scoped clean" } });
  assert.equal(e.status, 201);
  assert.equal(e.body.at, "2026-12-01");
  assert.equal(e.body.created_by, "dannytest");
  const log = await call("GET", "/horses/616999/log", { token: tom });
  assert.deepEqual(log.body.data.map((r) => r.text), ["Scoped clean"]);

  // only its author or an admin deletes it
  await call("PUT", "/team/outsider", { token: tom, body: { role: "member" } });
  const out = (await login("outsider")).token;
  assert.equal((await call("DELETE", `/log/${e.body.id}`, { token: out })).status, 403);
  assert.equal((await call("DELETE", `/log/${e.body.id}`, { token: tom })).status, 200);
  assert.equal((await call("GET", "/horses/616999/log", { token: tom })).body.data.length, 0);
});

test("the team: only admins change it, the owner stays", { skip }, async () => {
  const tom = (await login("tomtest")).token;
  const danny = (await login("dannytest")).token;
  assert.equal((await call("PUT", "/team/outsider", { token: danny, body: { role: "admin" } })).status, 403);
  assert.equal((await call("DELETE", "/team/tomtest", { token: tom })).status, 400);
  assert.equal((await call("DELETE", "/team/outsider", { token: tom })).status, 200);
  assert.equal((await call("POST", "/login", { body: { login: "outsider", password: "right-password" } })).status, 403);
});
