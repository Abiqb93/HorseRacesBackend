import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "./validate.mjs";
import { bearer, hashToken, makeLimiter, memberSet, newToken } from "./auth.mjs";

test("a client needs a name; unknown fields are dropped", () => {
  assert.deepEqual(validate("client", {}).errors, ["name: required"]);
  const { value, errors } = validate("client", { name: " Jane Doe ", is_admin: true, stage: "engaged" });
  assert.deepEqual(errors, []);
  assert.deepEqual(value, { name: "Jane Doe", stage: "engaged" });
});

test("bad values are errors naming the field", () => {
  const { errors } = validate("client", { name: "X", stage: "won", email: "nope", linkedin_url: "https://evil.com/in/x", website: "javascript:alert(1)" });
  assert.equal(errors.length, 4);
  assert.ok(errors.some((e) => e.startsWith("stage:")));
  assert.ok(errors.some((e) => e.startsWith("email:")));
  assert.ok(errors.some((e) => e.startsWith("linkedin_url:")));
  assert.ok(errors.some((e) => e.startsWith("website:")));
});

test("social handles are normalised", () => {
  assert.equal(validate("client", { name: "X", instagram: "@MillRidgeFarm" }).value.instagram, "millridgefarm");
  assert.equal(validate("client", { name: "X", instagram: "https://www.instagram.com/millridgefarm/" }).value.instagram, "millridgefarm");
  assert.equal(validate("client", { name: "X", linkedin_url: "https://www.linkedin.com/in/someone" }).errors.length, 0);
});

test("buying preferences and demographics are checked inside", () => {
  const ok = validate("client", { name: "X", prefs: { stallions: ["427993"], budgetMin: 10000, budgetMax: 60000, surfaces: ["turf"] }, demographics: { ageBand: "45-59", maresOwned: 12 } });
  assert.deepEqual(ok.errors, []);
  assert.equal(validate("client", { name: "X", prefs: { budgetMin: 9, budgetMax: 1 } }).errors[0], "prefs: budgetMin above budgetMax");
  assert.ok(validate("client", { name: "X", prefs: { surfaces: ["sand"] } }).errors[0].startsWith("prefs:"));
  assert.ok(validate("client", { name: "X", demographics: { ageBand: "old" } }).errors[0].startsWith("demographics:"));
});

test("partial updates may not blank a required field", () => {
  assert.deepEqual(validate("client", { stage: "booked" }, { partial: true }).errors, []);
  assert.deepEqual(validate("client", { name: "" }, { partial: true }).errors, ["name: required"]);
});

test("dates, interactions, deals, campaigns", () => {
  assert.ok(validate("interaction", { at: "2026-13-40", kind: "call", summary: "x" }).errors[0].startsWith("at:"));
  assert.deepEqual(validate("interaction", { at: "2026-12-02", kind: "call", summary: "Rang about Oscar Performance" }).errors, []);
  assert.deepEqual(validate("deal", { client_id: 1, stallion_id: "427993", stage: "proposal", value: 60000 }).errors, []);
  assert.deepEqual(validate("campaign", { name: "Oscar 2027", starts: "2026-12-10", ends: "2026-12-01" }).errors, ["ends: before starts"]);
});

test("tokens and membership", () => {
  const t = newToken();
  assert.ok(t.length >= 40);
  assert.notEqual(newToken(), t);
  assert.equal(hashToken(t).length, 64);
  assert.equal(bearer({ headers: { authorization: `Bearer ${t}` } }), t);
  assert.equal(bearer({ headers: { authorization: "Bearer short" } }), null);
  assert.deepEqual([...memberSet(" TomWilson, eleanor ,")], ["tomwilson", "eleanor"]);
});

test("the sign-in limiter blocks after the limit and clears with time", () => {
  let t = 0;
  const l = makeLimiter({ max: 2, windowMs: 1000, now: () => t });
  l.fail("e:a");
  assert.equal(l.blocked("e:a"), false);
  l.fail("e:a");
  assert.equal(l.blocked("e:a"), true);
  t = 1500;
  assert.equal(l.blocked("e:a"), false);
});

test("nameKey: one client however a source spells the name", async () => {
  const { nameKey } = await import("./breeders.mjs");
  assert.equal(nameKey("Alex G. Campbell, Jr. Thoroughbreds, LLC"), nameKey("Alex G Campbell Jr Thoroughbreds LLC"));
  assert.equal(nameKey("Stolich, Ron"), nameKey("Ron Stolich"));
  assert.equal(nameKey("Gainesway Thoroughbreds LTD."), "gainesway thoroughbreds");
  assert.equal(nameKey("Claiborne Farm & Adele B. Dilschneider"), nameKey("Claiborne Farm and Adele B Dilschneider"));
  assert.notEqual(nameKey("Three Chimneys Farm"), nameKey("Three Chimneys"));
});
