/**
 * /api/world against a real MySQL/MariaDB holding world_* tables as the scraper writes them
 * (daily-horse-scraper scrapper_pipeline/world/store.py). Runs only with WORLD_TEST_DB set
 * ("host:port/name", user WORLD_TEST_DB_USER, default root, no password); otherwise skipped.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import mysql from "mysql";
import { createRouter, horseKey } from "./router.mjs";

const SPEC = process.env.WORLD_TEST_DB;
const skip = !SPEC && "WORLD_TEST_DB not set";
let db, server, base;

test("horse keys match the scraper's", () => {
  assert.equal(horseKey("VIA SISTINA (IRE)"), "via sistina");
  assert.equal(horseKey("Treasurethe Moment"), "treasurethe moment");
  assert.equal(horseKey(""), "");
});

before(async () => {
  if (skip) return;
  const [hostPort, name] = SPEC.split("/");
  const [host, port] = hostPort.split(":");
  db = mysql.createPool({ host, port: Number(port) || 3306, user: process.env.WORLD_TEST_DB_USER || "root", password: "", database: name });
  const app = express();
  app.use("/api/world", createRouter({ db }));
  await new Promise((ok) => (server = app.listen(0, ok)));
  base = `http://127.0.0.1:${server.address().port}/api/world`;
});
after(() => {
  if (skip) return;
  server?.close();
  db?.end();
});
const get = async (p) => {
  const r = await fetch(base + p);
  return { status: r.status, body: await r.json() };
};

test("inputs are checked", { skip }, async () => {
  assert.equal((await get("/races?date=2 Dec")).status, 400);
  assert.equal((await get("/races?date=2026-12-02&country=GBR")).status, 400);
  assert.equal((await get("/coverage?from=x&to=y")).status, 400);
  assert.equal((await get("/horse")).status, 400);
});

test("a day's races with runners and placings", { skip }, async () => {
  const { body } = await get("/races?date=2026-12-02");
  assert.ok(body.data.length > 0);
  for (const r of body.data) {
    assert.ok(["AUS", "NZD", "HGK"].includes(r.country));
    if (r.resulted) assert.equal(r.runners.filter((x) => x.pos === 1).length >= 1, true, `${r.course} ${r.race_no}`);
    for (const x of r.runners) if (x.scratched) assert.equal(x.pos, null);
  }
  const aus = (await get("/races?date=2026-12-02&country=AUS")).body.data;
  assert.ok(aus.length > 0 && aus.every((r) => r.country === "AUS"));
});

test("entries and a horse's runs, by name", { skip }, async () => {
  const one = (await get("/races?date=2026-12-02")).body.data.find((r) => r.resulted).runners.find((x) => x.pos === 1);
  const e = (await get(`/entries?from=2026-12-02&to=2026-12-03&horses=${encodeURIComponent(one.horse + " (AUS)")},nobody`)).body.data;
  assert.ok(e.some((x) => x.horse === one.horse && x.pos === 1));
  const h = (await get(`/horse?name=${encodeURIComponent(one.horse)}`)).body;
  assert.equal(h.horse_key, horseKey(one.horse));
  assert.ok(h.data.length >= 1);
  assert.deepEqual((await get("/entries?from=2026-12-02&to=2026-12-03&horses=")).body.data, []);
});

// racing.com, against RC_TEST_DB (the rc_* tables run_racingcom.py writes); skipped without it
const RC = process.env.RC_TEST_DB;
const skipRc = !RC && "RC_TEST_DB not set";
let rcServer, rcBase, rcDb;
before(async () => {
  if (skipRc) return;
  const [hostPort, name] = RC.split("/");
  const [host, port] = hostPort.split(":");
  rcDb = mysql.createPool({ host, port: Number(port) || 3306, user: process.env.WORLD_TEST_DB_USER || "root", password: "", database: name });
  const app = express();
  app.use("/api/world", createRouter({ db: rcDb }));
  await new Promise((ok) => (rcServer = app.listen(0, ok)));
  rcBase = `http://127.0.0.1:${rcServer.address().port}/api/world`;
});
after(() => {
  if (skipRc) return;
  rcServer?.close();
  rcDb?.end();
});
const rcGet = async (p) => {
  const r = await fetch(rcBase + p);
  return { status: r.status, body: await r.json() };
};

test("racing.com: a day's race meetings, full results, speed data and both barriers", { skip: skipRc }, async () => {
  const day = (await rcGet("/au/races?date=2026-12-01")).body;
  assert.equal(new Set(day.data.map((r) => r.course)).size, 4); // trials and jump-outs left out
  assert.ok(day.data.every((r) => r.result_held && r.runners.some((x) => x.pos === 1)));
  const bendigo1 = day.data.find((r) => r.venue === "bendigo" && r.race_no === 1);
  const winner = bendigo1.runners[0];
  assert.equal(winner.horse, "Fullboardsupport");
  assert.equal(winner.barrier, 5);
  assert.equal(winner.speed.barrier_drawn, 7);
  assert.equal(winner.speed.last_600m_s, 35.16);
  assert.ok((await rcGet("/au/races?date=2026-12-01&trials=1")).body.data.length > day.data.length);
  const race = (await rcGet(`/au/race/${bendigo1.race_id}`)).body;
  assert.ok(race.runners[0].sectionals.length > 0 && race.field_sectionals.length > 0);
  assert.equal((await rcGet("/au/race/abc")).status, 400);
});

test("racing.com: a horse by name or id, and the coverage", { skip: skipRc }, async () => {
  const byName = (await rcGet("/au/horse?name=Fullboardsupport")).body;
  assert.equal(byName.data[0].pos, 1);
  const byId = (await rcGet(`/au/horse?horse_id=${byName.horse_id}`)).body;
  assert.equal(byId.data.length, byName.data.length);
  const c = (await rcGet("/au/coverage?from=2026-12-01&to=2026-12-01")).body;
  assert.equal(c.days[0].meetings, 4);
  assert.equal(c.days[0].results, c.days[0].paying);
  assert.ok(c.raw.answers >= 31);
});

test("coverage per day and country, with HKJC's list and the runs", { skip }, async () => {
  const c = (await get("/coverage?from=2026-12-01&to=2026-12-04")).body;
  assert.ok(c.days.some((d) => d.country === "AUS" && d.races > 0));
  assert.ok(c.fixtures.some((f) => f.source === "hkjc.com"));
  assert.ok(c.runs.length >= 1);
});
