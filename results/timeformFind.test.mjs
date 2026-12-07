import test from "node:test";
import assert from "node:assert/strict";
import { parseFindParams, upstreamUrl, project, rateLimiter, createFindHorses, CAP, FIELDS } from "./timeformFind.mjs";

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const horse = (i, over = {}) => ({ horseCode: String(i), horseName: `AB HORSE ${i}`, foalingDate: "2019-04-01T00:00:00",
  trainerFullName: "Todd A. Pletcher, USA", ownerFullName: "Someone", secretField: "x", ...over });
const okFetch = (rows, seen = []) => async (url, opts) => { seen.push({ url: String(url), opts }); return { ok: true, status: 200, json: async () => ({ value: rows }) }; };

test("query validation", () => {
  assert.deepEqual(parseFindParams({ prefix: "ab", year: "2019" }, 2026), { prefix: "AB", year: 2019 });
  assert.deepEqual(parseFindParams({ prefix: "O'B", year: "2020" }, 2026), { prefix: "O'B", year: 2020 });
  assert.ok(parseFindParams({ prefix: "", year: "2019" }, 2026).error);
  assert.ok(parseFindParams({ prefix: "ABCDEFG", year: "2019" }, 2026).error);
  assert.ok(parseFindParams({ prefix: "A/..", year: "2019" }, 2026).error);
  assert.ok(parseFindParams({ prefix: "A", year: "2030" }, 2026).error);
  assert.ok(parseFindParams({ prefix: "A", year: "x" }, 2026).error);
});

test("a space or apostrophe in the prefix is encoded into the path", () => {
  assert.match(upstreamUrl("A B", 2019), /FindHorses\/A%20B\/2019$/);
  assert.match(upstreamUrl("O'B", 2019), /FindHorses\/O'B\/2019$/);
});

test("only the named fields leave the server", () => {
  const [p] = project([horse(1)]);
  assert.deepEqual(Object.keys(p), FIELDS);
  assert.equal(p.secretField, undefined);
  assert.equal(p.damName, null);
});

test("a full answer is flagged capped, and the key goes upstream but never back", async () => {
  const seen = [];
  const h = createFindHorses({ key: () => "k3y", fetchImpl: okFetch(Array.from({ length: CAP }, (_, i) => horse(i)), seen) });
  const r = res();
  await h({ query: { prefix: "ab", year: "2019" } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.count, CAP);
  assert.equal(r.body.capped, true);
  assert.equal(seen[0].opts.headers.gsaappkey, "k3y");
  assert.ok(!JSON.stringify(r.body).includes("k3y"));
});

test("cached for repeat queries; 503 with no key; 429 over the rate; 502 upstream failure", async () => {
  const seen = [];
  const h = createFindHorses({ key: () => "k", fetchImpl: okFetch([horse(1)], seen) });
  await h({ query: { prefix: "AB", year: "2019" } }, res());
  const r2 = res();
  await h({ query: { prefix: "ab", year: "2019" } }, r2);
  assert.equal(seen.length, 1);
  assert.equal(r2.body.cached, true);

  const nokey = res();
  await createFindHorses({ key: () => "" })({ query: { prefix: "A", year: "2019" } }, nokey);
  assert.equal(nokey.statusCode, 503);

  const limited = res();
  await createFindHorses({ key: () => "k", fetchImpl: okFetch([]), limiter: () => false })({ query: { prefix: "A", year: "2019" } }, limited);
  assert.equal(limited.statusCode, 429);

  const bad = res();
  await createFindHorses({ key: () => "k", fetchImpl: async () => ({ ok: false, status: 500 }) })({ query: { prefix: "A", year: "2019" } }, bad);
  assert.equal(bad.statusCode, 502);
  assert.ok(!JSON.stringify(bad.body).includes("k\""));
});

test("the rate limiter is a sliding minute", () => {
  let t = 0;
  const lim = rateLimiter(2, () => t);
  assert.equal(lim(), true);
  assert.equal(lim(), true);
  assert.equal(lim(), false);
  t = 60_000;
  assert.equal(lim(), true);
});
