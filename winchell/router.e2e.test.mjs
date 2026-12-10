/**
 * The Winchell routes end to end against a real MySQL/MariaDB, beside Mill Ridge's on the same database: each site
 * sees only its own records. Runs only with MILLRIDGE_TEST_DB set (as millridge/router.test.mjs); otherwise skipped.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import mysql from "mysql";
import bcrypt from "bcrypt";
import { createRouter as millRidge } from "../millridge/router.mjs";
import { createRouter as winchell } from "./router.mjs";

const SPEC = process.env.MILLRIDGE_TEST_DB;
const skip = !SPEC && "MILLRIDGE_TEST_DB not set";
const TABLES = ["members", "sessions", "clients", "interactions", "deals", "campaigns", "campaign_clients", "content", "mares", "tasks", "meta", "breeder_horses", "owner_horses", "horse_records"];
let db, server, q, mr, wc;

before(async () => {
  if (skip) return;
  const [hostPort, name] = SPEC.split("/");
  const [host, port] = hostPort.split(":");
  db = mysql.createPool({ host, port: Number(port) || 3306, user: process.env.MILLRIDGE_TEST_DB_USER || "root", password: "", database: name });
  q = (sql, p = []) => new Promise((ok, no) => db.query(sql, p, (e, r) => (e ? no(e) : ok(r))));
  await q("CREATE TABLE IF NOT EXISTS UserAccounts (user_id VARCHAR(64), name VARCHAR(100), email VARCHAR(200), password_hash VARCHAR(100))");
  await q("DELETE FROM UserAccounts");
  for (const t of TABLES) for (const p of ["mr_", "wc_"]) await q(`DROP TABLE IF EXISTS ${p}${t}`);
  const hash = await bcrypt.hash("right-password", 4);
  await q("INSERT INTO UserAccounts VALUES ('wcowner','W Owner','w@example.test',?),('mrowner','M Owner','m@example.test',?)", [hash, hash]);
  const app = express();
  app.use("/api/millridge", millRidge({ db, bcrypt, env: { MILLRIDGE_OWNER: "mrowner" } }));
  app.use("/api/winchell", winchell({ db, bcrypt, env: { WINCHELL_OWNER: "wcowner", MILLRIDGE_OWNER: "mrowner" } }));
  await new Promise((ok) => (server = app.listen(0, ok)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const client = (site) => async (method, path, { token, body } = {}) => {
    const r = await fetch(`${base}/${site}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  mr = client("millridge");
  wc = client("winchell");
});

after(async () => {
  if (skip) return;
  server?.close();
  db?.end();
});

test("Winchell's tables are its own, with its own one example a list", { skip }, async () => {
  assert.equal((await wc("GET", "/clients")).status, 200);
  assert.equal((await mr("GET", "/clients")).status, 200);
  const have = (await q("SHOW TABLES")).map((r) => Object.values(r)[0]);
  for (const t of TABLES) {
    assert.ok(have.includes(`wc_${t}`), `wc_${t}`);
    assert.ok(have.includes(`mr_${t}`), `mr_${t}`);
  }
  const ex = (await wc("GET", "/clients")).body.data.filter((c) => c.is_example);
  assert.equal(ex.length, 1);
  assert.equal(ex[0].name, "Example Partner");
  assert.equal((await mr("GET", "/clients")).body.data.find((c) => c.is_example).name, "Example Client");
});

test("a record made on one site is not on the other", { skip }, async () => {
  const made = await wc("POST", "/clients", { body: { name: "Winchell Co-owner", segment: "owner" } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.ok((await wc("GET", "/clients")).body.data.some((c) => c.name === "Winchell Co-owner"));
  assert.ok(!(await mr("GET", "/clients")).body.data.some((c) => c.name === "Winchell Co-owner"));
  const task = await wc("POST", "/tasks", { body: { title: "Call the trainer", due_at: "2026-12-04" } });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  assert.ok(!(await mr("GET", "/tasks")).body.data.some((t) => t.title === "Call the trainer"));
  assert.equal((await q("SELECT COUNT(*) n FROM mr_tasks WHERE title = 'Call the trainer'"))[0].n, 0);
  assert.equal((await q("SELECT COUNT(*) n FROM wc_tasks WHERE title = 'Call the trainer'"))[0].n, 1);
});

test("the Winchell team signs in to Winchell only", { skip }, async () => {
  const w = await wc("POST", "/login", { body: { email: "w@example.test", password: "right-password" } });
  assert.equal(w.status, 200);
  assert.equal(w.body.role, "admin");
  assert.equal((await wc("POST", "/login", { body: { email: "m@example.test", password: "right-password" } })).status, 403);
  // a Winchell token is no Mill Ridge session
  assert.equal((await mr("GET", "/clients", { token: w.body.token })).status, 401);
});

test("the team's record of a horse: partners and shares, kept on Winchell's table only", { skip }, async () => {
  const put = await wc("PUT", "/records/horse/tiztastic", {
    body: { name: "Tiztastic", status: "owned", own_share: 50, partners: [{ name: "Mrs. John Magnier", share: 25 }, { name: "Derrick Smith", share: 25 }], notes: "As agreed" },
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.data.own_share, 50);
  assert.equal(put.body.data.partners.length, 2);
  assert.equal((await wc("GET", "/records/horse/tiztastic")).body.data.partners[1].name, "Derrick Smith");
  assert.equal((await mr("GET", "/records/horse/tiztastic")).body.data, null);
  assert.equal((await wc("GET", "/records/horse")).body.data.length, 1);
  const over = await wc("PUT", "/records/horse/tiztastic", { body: { own_share: 80, partners: [{ name: "A", share: 30 }] } });
  assert.equal(over.status, 400);
  assert.equal((await wc("PUT", "/records/mare/some-mare", { body: { status: "owned" } })).status, 400);
  assert.equal((await wc("PUT", "/records/mare/some-mare", { body: { status: "retired" } })).status, 200);
  assert.equal((await wc("GET", "/records/mare")).body.data[0].status, "retired");
  assert.equal((await wc("DELETE", "/records/mare/some-mare")).status, 200);
});
