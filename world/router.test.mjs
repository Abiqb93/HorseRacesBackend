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

test("coverage per day and country, with HKJC's list and the runs", { skip }, async () => {
  const c = (await get("/coverage?from=2026-12-01&to=2026-12-04")).body;
  assert.ok(c.days.some((d) => d.country === "AUS" && d.races > 0));
  assert.ok(c.fixtures.some((f) => f.source === "hkjc.com"));
  assert.ok(c.runs.length >= 1);
});
