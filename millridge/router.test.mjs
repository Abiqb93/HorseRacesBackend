/**
 * The Mill Ridge routes end to end against a real MySQL/MariaDB. Runs only with MILLRIDGE_TEST_DB set
 * (a throwaway database: "host:port/name", user from MILLRIDGE_TEST_DB_USER, default root, no password);
 * otherwise skipped, so `npm test` on a machine without one passes on the unit tests alone.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import mysql from "mysql";
import bcrypt from "bcrypt";
import { createRouter } from "./router.mjs";

const SPEC = process.env.MILLRIDGE_TEST_DB;
const skip = !SPEC && "MILLRIDGE_TEST_DB not set";

let db, server, base;
const env = { MILLRIDGE_OWNER: "tomtest", MILLRIDGE_MEMBERS: "eleanortest" };

before(async () => {
  if (skip) return;
  const [hostPort, name] = SPEC.split("/");
  const [host, port] = hostPort.split(":");
  db = mysql.createPool({ host, port: Number(port) || 3306, user: process.env.MILLRIDGE_TEST_DB_USER || "root", password: "", database: name });
  const q = (sql, p = []) => new Promise((ok, no) => db.query(sql, p, (e, r) => (e ? no(e) : ok(r))));
  await q("CREATE TABLE IF NOT EXISTS UserAccounts (user_id VARCHAR(64), name VARCHAR(100), email VARCHAR(200), password_hash VARCHAR(100))");
  await q("DELETE FROM UserAccounts");
  for (const t of ["mr_members", "mr_sessions", "mr_clients", "mr_interactions", "mr_deals", "mr_campaigns", "mr_campaign_clients", "mr_content", "mr_mares", "mr_tasks", "mr_meta", "mr_breeder_horses", "mr_owner_horses"]) await q(`DROP TABLE IF EXISTS ${t}`);
  const hash = await bcrypt.hash("right-password", 4);
  await q("INSERT INTO UserAccounts VALUES ('tomtest','Tom Test','tom@example.test',?),('eleanortest','Eleanor Test','eleanor@example.test',?),('outsider','Out Sider','out@example.test',?)", [hash, hash, hash]);
  const app = express();
  app.use("/api/millridge", createRouter({ db, bcrypt, env }));
  await new Promise((ok) => (server = app.listen(0, ok)));
  base = `http://127.0.0.1:${server.address().port}/api/millridge`;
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
const login = async (email) => (await call("POST", "/login", { body: { email, password: "right-password" } })).body;

test("open access: no token works as the team; a bad token is still refused; the team needs a sign-in", { skip }, async () => {
  for (const p of ["/clients", "/deals", "/campaigns", "/content", "/summary"]) {
    assert.equal((await call("GET", p)).status, 200, p);
    assert.equal((await call("GET", p, { token: "x".repeat(43) })).status, 401, p);
  }
  assert.equal((await call("GET", "/me")).body.role, "open");
  const made = await call("POST", "/clients", { body: { name: "Walk-in" } });
  assert.equal(made.body.created_by, "team");
  assert.equal((await call("PUT", "/team/eleanortest", { body: {} })).status, 403);
  assert.equal((await call("DELETE", `/clients/${made.body.id}`)).status, 200);
});

test("sign-in: wrong password, outsider, member", { skip }, async () => {
  assert.equal((await call("POST", "/login", { body: { email: "tom@example.test", password: "wrong" } })).status, 401);
  assert.equal((await call("POST", "/login", { body: { email: "out@example.test", password: "right-password" } })).status, 403);
  const s = await login("TOM@example.test");
  assert.equal(s.userId, "tomtest");
  assert.equal(s.role, "admin");
  assert.ok(s.token.length >= 40);
  assert.equal((await call("GET", "/me", { token: s.token })).body.userId, "tomtest");
});

test("the client lifecycle, shared by the team, stamped by who did it", { skip }, async () => {
  const tom = (await login("tom@example.test")).token;
  const el = (await login("eleanor@example.test")).token;
  assert.equal((await call("POST", "/clients", { token: tom, body: { name: "" } })).status, 400);
  const made = await call("POST", "/clients", {
    token: tom,
    body: { name: "Test Breeder", segment: "breeder", instagram: "@TestFarm", prefs: { stallions: ["427993"], budgetMin: 10000, budgetMax: 60000 }, demographics: { maresOwned: 8 } },
  });
  assert.equal(made.status, 201);
  assert.equal(made.body.stage, "lead");
  assert.equal(made.body.instagram, "testfarm");
  assert.deepEqual(made.body.prefs.stallions, ["427993"]);
  const id = made.body.id;

  const ch = await call("PATCH", `/clients/${id}`, { token: el, body: { stage: "engaged" } });
  assert.equal(ch.body.stage, "engaged");
  assert.equal(ch.body.created_by, "tomtest");
  assert.equal(ch.body.updated_by, "eleanortest");

  const i = await call("POST", `/clients/${id}/interactions`, { token: el, body: { at: "2026-12-01", kind: "call", summary: "Asked about Oscar Performance" } });
  assert.equal(i.status, 201);
  const d = await call("POST", "/deals", { token: el, body: { client_id: id, stallion_id: "427993", mare_name: "Flashy Lass", stage: "proposal", season: 2027, value: 60000 } });
  assert.equal(d.status, 201);
  assert.equal((await call("POST", "/deals", { token: el, body: { client_id: 999999, stallion_id: "427993" } })).status, 400);

  const k = await call("POST", "/campaigns", { token: tom, body: { name: "Oscar Performance 2027", channel: "email", stallion_id: "427993" } });
  assert.equal((await call("PUT", `/campaigns/${k.body.id}/clients/${id}`, { token: tom, body: { status: "sent" } })).status, 200);
  assert.equal((await call("PUT", `/campaigns/${k.body.id}/clients/${id}`, { token: tom, body: { status: "won" } })).status, 400);
  const c = await call("POST", "/content", { token: tom, body: { title: "Oscar Performance reel", kind: "video", channel: "instagram", campaign_id: k.body.id } });
  assert.equal(c.status, 201);

  const full = (await call("GET", `/clients/${id}`, { token: tom })).body;
  assert.equal(full.last_contact, "2026-12-01");
  assert.equal(full.interactions.length, 1);
  assert.equal(full.deals[0].mare_name, "Flashy Lass");
  assert.equal(full.campaigns[0].status, "sent");

  // won: closes today and counts in the forecast's actuals; examples never do
  assert.equal((await call("PATCH", `/deals/${d.body.id}`, { token: el, body: { stage: "won" } })).body.closed_at.length, 10);
  const fc = (await call("GET", "/forecast", { token: el })).body;
  assert.equal(fc.totals.won12, 60000);
  assert.equal(fc.totals.openDeals, 0);
  const dash = (await call("GET", "/dashboard", { token: el })).body;
  assert.equal(dash.pipeline.won12, 60000);
  assert.equal(dash.clients.total, 1);

  const list = (await call("GET", "/clients?q=Breeder", { token: el })).body.data;
  assert.equal(list.length, 1);
  assert.equal(list[0].deals, 1);
  const sum = (await call("GET", "/summary", { token: el })).body;
  assert.equal(sum.stages.find((s) => s.stage === "engaged").n, 1);

  // only an admin deletes a client; the author or an admin deletes an entry
  assert.equal((await call("DELETE", `/interactions/${i.body.id}`, { token: tom })).status, 200);
  assert.equal((await call("DELETE", `/clients/${id}`, { token: el })).status, 403);
  assert.equal((await call("DELETE", `/clients/${id}`, { token: tom })).status, 200);
  assert.equal((await call("GET", `/clients/${id}`, { token: tom })).status, 404);
  assert.equal((await call("GET", "/deals", { token: tom })).body.data.filter((x) => !x.is_example).length, 0);
});

test("one example a list, marked, and out of every total", { skip }, async () => {
  const tom = (await login("tom@example.test")).token;
  for (const p of ["/clients", "/deals", "/campaigns", "/content", "/mares", "/tasks"]) {
    const rows = (await call("GET", p, { token: tom })).body.data;
    assert.equal(rows.filter((r) => r.is_example).length, 1, p);
    assert.ok(rows.filter((r) => r.is_example).every((r) => /^Example/.test(r.name ?? r.title)), p);
  }
  const fc = (await call("GET", "/forecast", { token: tom })).body;
  assert.equal(fc.totals.openDeals, 0);
  assert.equal(fc.totals.base, 0);
  const sum = (await call("GET", "/summary", { token: tom })).body;
  assert.equal(sum.clients.n, 0);
  // deleted, an example stays deleted
  const ex = (await call("GET", "/tasks", { token: tom })).body.data.find((r) => r.is_example);
  assert.equal((await call("DELETE", `/tasks/${ex.id}`, { token: tom })).status, 200);
  assert.equal((await call("GET", "/tasks", { token: tom })).body.data.filter((r) => r.is_example).length, 0);
});

test("farm mares and tasks", { skip }, async () => {
  const tom = (await login("tom@example.test")).token;
  const c = (await call("POST", "/clients", { token: tom, body: { name: "Mare Owner" } })).body;
  assert.equal((await call("POST", "/mares", { token: tom, body: { name: "M", status: "in_foal", cover_date: "2026-05-01", due_date: "2026-04-01" } })).status, 400);
  const m = await call("POST", "/mares", { token: tom, body: { name: "Real Mare", client_id: c.id, status: "open", boarding_rate: 40 } });
  assert.equal(m.status, 201);
  const fc = (await call("GET", "/forecast", { token: tom })).body;
  assert.equal(fc.totals.boardingDayRate, 40);
  assert.equal((await call("PATCH", `/mares/${m.body.id}`, { token: tom, body: { status: "sold" } })).body.status, "sold");
  assert.equal((await call("GET", "/forecast", { token: tom })).body.totals.boardingDayRate, 0);
  assert.ok((await call("GET", "/interactions?limit=5", { token: tom })).body.data.length >= 1);
  const t = await call("POST", "/tasks", { token: tom, body: { title: "Ring about the scan", client_id: c.id, due_at: "2026-12-05" } });
  assert.equal(t.status, 201);
  const done = (await call("PATCH", `/tasks/${t.body.id}`, { token: tom, body: { done: true } })).body;
  assert.equal(done.done, 1);
  assert.ok(done.done_at);
  assert.equal((await call("POST", "/deals", { token: tom, body: { client_id: c.id, type: "season" } })).status, 400);
  assert.equal((await call("POST", "/deals", { token: tom, body: { client_id: c.id, type: "boarding", value: 14000 } })).status, 201);
});

test("logout ends the session; a removed member is shut out at once", { skip }, async () => {
  const s = await login("eleanor@example.test");
  assert.equal((await call("POST", "/logout", { token: s.token })).status, 200);
  assert.equal((await call("GET", "/me", { token: s.token })).status, 401);
  const s2 = await login("eleanor@example.test");
  env.MILLRIDGE_MEMBERS = "";
  assert.equal((await call("GET", "/clients", { token: s2.token })).status, 401);
  env.MILLRIDGE_MEMBERS = "eleanortest";
});

test("the team page: the owner adds and removes members; members cannot", { skip }, async () => {
  env.MILLRIDGE_MEMBERS = "";
  assert.equal((await call("POST", "/login", { body: { email: "eleanortest", password: "right-password" } })).status, 403);
  const tom = (await call("POST", "/login", { body: { login: "TomTest", password: "right-password" } })).body;
  assert.equal(tom.role, "admin");
  assert.equal((await call("PUT", "/team/nobody", { token: tom.token, body: {} })).status, 404);
  assert.equal((await call("PUT", "/team/eleanortest", { token: tom.token, body: { role: "member" } })).status, 200);
  const el = (await call("POST", "/login", { body: { email: "eleanor@example.test", password: "right-password" } })).body;
  assert.equal(el.role, "member");
  assert.equal((await call("PUT", "/team/outsider", { token: el.token, body: {} })).status, 403);
  assert.equal((await call("GET", "/team", { token: el.token })).body.data.length, 1);
  assert.equal((await call("DELETE", "/team/tomtest", { token: tom.token })).status, 400);
  assert.equal((await call("DELETE", "/team/eleanortest", { token: tom.token })).status, 200);
  assert.equal((await call("GET", "/me", { token: el.token })).status, 401);
  env.MILLRIDGE_MEMBERS = "eleanortest";
});

test("sign-in is limited after repeated failures", { skip }, async () => {
  for (let n = 0; n < 8; n++) await call("POST", "/login", { body: { email: "eleanor@example.test", password: "nope" } });
  assert.equal((await call("POST", "/login", { body: { email: "eleanor@example.test", password: "right-password" } })).status, 429);
});

test("Our Breeders: a winner's breeder becomes a client on the list with one action; a rerun adds nothing", { skip }, async () => {
  const win = { horse: "Rashmi", stallion: "Oscar Performance", breeder: "Example Breeder LLC", race_date: "2026-11-29", track: "DMR",
    track_name: "Del Mar", race_number: 7, race_type: "Matriarch S.- Grade: 1", finish: 1, field_size: 14, dam: "Ponytail" };
  const placed = { ...win, horse: "Priya", race_number: 1, finish: 3, breeder: null };
  const first = await call("POST", "/breeders/results", { body: { runs: [win, placed, { horse: "" }] } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { runs: 2, with_breeder: 1, breeders_made: 1, horses: 1, actions_made: 1 });
  const again = await call("POST", "/breeders/results", { body: { runs: [win] } });
  assert.deepEqual(again.body, { runs: 1, with_breeder: 1, breeders_made: 0, horses: 1, actions_made: 0 });
  const list = (await call("GET", "/breeders")).body;
  assert.equal(list.list, "Our Breeders");
  const b = list.data.find((c) => c.name === "Example Breeder LLC");
  assert.ok(b && b.segment === "breeder" && b.tags.includes("Our Breeders"));
  assert.equal(b.horses.length, 1);
  assert.equal(b.horses[0].race_date, "2026-11-29");
  const tasks = (await call("GET", "/tasks")).body.data.filter((t) => t.client_id === b.id);
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].title, /^Contact Example Breeder LLC: bred Rashmi \(Oscar Performance\), won Del Mar race 7 on 2026-11-29/);
  // by hand: a new breeder for a placed horse, and an action against an existing client
  const hand = await call("POST", "/actions", { body: { title: "Call the breeder of Priya", due_at: "2026-12-04", breeder: "Second Farm", run: placed } });
  assert.equal(hand.status, 201);
  const page = (await call("GET", `/clients/${hand.body.client_id}`)).body;
  assert.equal(page.name, "Second Farm");
  assert.equal(page.bred[0].horse, "Priya");
  assert.equal((await call("POST", "/actions", { body: { title: "" } })).status, 400);
  // actions: false keeps the breeder and the horse and makes no action
  const quiet = { ...win, horse: "Quiet Winner", breeder: "Quiet Farm", race_number: 9 };
  const q1 = await call("POST", "/breeders/results", { body: { runs: [quiet], actions: false } });
  assert.deepEqual(q1.body, { runs: 1, with_breeder: 1, breeders_made: 1, horses: 1, actions_made: 0 });
  const qf = (await call("GET", "/breeders")).body.data.find((c) => c.name === "Quiet Farm");
  assert.equal(qf.horses[0].horse, "Quiet Winner");
  assert.equal((await call("GET", "/tasks")).body.data.filter((t) => t.client_id === qf.id).length, 0);
});

test("Our Owners: an owner named on a run joins the list with the horse kept; a rerun adds nothing; no action is made", { skip }, async () => {
  const run = { horse: "Owned Runner", stallion: "Gun Runner", owner: "Example Owner Stable", breeder: null, race_date: "2026-09-01", track: "SAR",
    track_name: "Saratoga", race_number: 4, finish: 2, field_size: 9 };
  const tasksBefore = (await call("GET", "/tasks")).body.data.length;
  const first = await call("POST", "/owners/results", { body: { runs: [run, { ...run, horse: "No Owner", owner: null }, { horse: "" }] } });
  assert.deepEqual(first.body, { runs: 2, with_owner: 1, owners_made: 1, horses: 1 });
  const again = await call("POST", "/owners/results", { body: { runs: [run] } });
  assert.deepEqual(again.body, { runs: 1, with_owner: 1, owners_made: 0, horses: 1 });
  const list = (await call("GET", "/owners")).body;
  assert.equal(list.list, "Our Owners");
  const o = list.data.find((c) => c.name === "Example Owner Stable");
  assert.ok(o && o.segment === "owner" && o.tags.includes("Our Owners"));
  assert.equal(o.horses.length, 1);
  assert.equal((await call("GET", `/clients/${o.id}`)).body.owned[0].horse, "Owned Runner");
  assert.equal((await call("GET", "/tasks")).body.data.length, tasksBefore);
  // a breeder who also owns keeps both tags
  await call("POST", "/owners/results", { body: { runs: [{ ...run, owner: "Example Breeder LLC" }] } });
  const both = (await call("GET", "/owners")).body.data.find((c) => c.name === "Example Breeder LLC");
  assert.ok(both.tags.includes("Our Breeders") && both.tags.includes("Our Owners"));
});

test("clients one by name are made one: the lowest id kept with every horse, touch, task and tag; the sync then finds it", { skip }, async () => {
  const run = { horse: "Merge Runner", stallion: "Gun Runner", race_date: "2026-11-02", track: "CD", track_name: "Churchill Downs", race_number: 3, finish: 2, field_size: 8 };
  await call("POST", "/breeders/results", { body: { runs: [{ ...run, breeder: "Merge Farm, LLC" }], actions: false } });
  const keep = (await call("GET", "/breeders")).body.data.find((c) => c.name === "Merge Farm, LLC");
  // made by hand before the sync matched on the name key: a second client for the same farm, with a touch and a task
  const other = (await call("POST", "/clients", { body: { name: "Merge Farm LLC", email: "office@mergefarm.test", notes: "Met at the sale" } })).body;
  await call("POST", `/clients/${other.id}/interactions`, { body: { at: "2026-11-20", kind: "call", summary: "First call" } });
  await call("POST", "/tasks", { body: { title: "Send the roster", client_id: other.id } });
  await call("POST", "/owners/results", { body: { runs: [{ ...run, horse: "Merge Owned", owner: "Merge Farm LLC" }] } });
  const dry = (await call("POST", "/clients/merge", { body: { dry: true } })).body;
  const g = dry.data.find((x) => x.keep.id === keep.id);
  assert.ok(dry.dry && g && g.merge.some((m) => m.id === other.id));
  assert.ok((await call("GET", `/clients/${other.id}`)).status === 200, "a dry run changes nothing");
  const done = (await call("POST", "/clients/merge", { body: {} })).body;
  assert.ok(done.removed >= 1);
  assert.equal((await call("GET", `/clients/${other.id}`)).status, 404);
  const c = (await call("GET", `/clients/${keep.id}`)).body;
  assert.equal(c.email, "office@mergefarm.test");
  assert.equal(c.notes, "Met at the sale");
  assert.ok(c.tags.includes("Our Breeders") && c.tags.includes("Our Owners"));
  assert.equal(c.interactions.length, 1, "interactions");
  assert.deepEqual(c.bred.map((h) => h.horse), ["Merge Runner"], "bred");
  assert.deepEqual(c.owned.map((h) => h.horse), ["Merge Owned"]);
  assert.ok((await call("GET", "/tasks")).body.data.some((t) => t.title === "Send the roster" && t.client_id === keep.id));
  // a later chart spelling the name another way finds the same client
  const again = (await call("POST", "/breeders/results", { body: { runs: [{ ...run, horse: "Merge Two", breeder: "MERGE FARM LLC." }], actions: false } })).body;
  assert.equal(again.breeders_made, 0, "made");
  assert.equal((await call("GET", "/clients", {})).body.data.filter((x) => /merge farm/i.test(x.name)).length, 1);
  assert.equal((await call("POST", "/clients/merge", { body: { ids: [keep.id] } })).status, 400);
});

