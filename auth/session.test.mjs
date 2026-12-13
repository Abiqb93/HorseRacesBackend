import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessions, namedUsers, routeKey, serviceTokens, authMode, PUBLIC, hashToken } from "./session.mjs";

// A fake of the mysql pool: UserAccounts, profile_access and the session tables, in memory.
function fakeDb() {
  const tables = {
    UserAccounts: [{ user_id: "StuartBoman" }, { user_id: "EleanorNiel" }, { user_id: "Tom" }],
    profile_access: [{ owner_user_id: "StuartBoman", delegate_user_id: "EleanorNiel" }],
    site_sessions: [],
    mr_sessions: [],
  };
  return {
    tables,
    query(sql, params, cb) {
      if (typeof params === "function") { cb = params; params = []; }
      const s = sql.replace(/\s+/g, " ");
      if (/^CREATE TABLE/.test(s)) return cb(null, []);
      if (/FROM UserAccounts/.test(s)) return cb(null, tables.UserAccounts);
      if (/FROM profile_access/.test(s)) return cb(null, tables.profile_access);
      let m;
      if ((m = /^SELECT user_id FROM (\w+) WHERE token_hash = \? AND expires_at > \?/.exec(s))) {
        if (!tables[m[1]]) return cb(new Error("no table"));
        return cb(null, tables[m[1]].filter((r) => r.token_hash === params[0] && r.expires_at > params[1]));
      }
      if (/^INSERT INTO site_sessions/.test(s)) {
        tables.site_sessions.push({ token_hash: params[0], user_id: params[1], created_at: params[2], expires_at: params[3] });
        return cb(null, []);
      }
      if (/^DELETE FROM site_sessions WHERE token_hash/.test(s)) {
        tables.site_sessions = tables.site_sessions.filter((r) => r.token_hash !== params[0]);
        return cb(null, []);
      }
      if (/^DELETE FROM site_sessions WHERE expires_at/.test(s)) return cb(null, []);
      cb(new Error(`unexpected sql: ${s}`));
    },
  };
}

const req = ({ method = "GET", path, query = {}, body, headers = {} }) => ({
  method, path, query, body, headers,
  get: (h) => headers[Object.keys(headers).find((k) => k.toLowerCase() === h.toLowerCase())],
});

function run(mw, r) {
  return new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ blocked: true, status: this.statusCode, body: b }); } };
    mw(r, res, () => resolve({ blocked: false }));
  });
}

const SVC = "s".repeat(40);

async function signedIn(env) {
  const db = fakeDb();
  const s = createSessions({ db, env, log: () => {} });
  const { token } = await s.issue("StuartBoman");
  return { db, s, token, auth: { Authorization: `Bearer ${token}` } };
}

test("mode reads off, report and enforce, and anything else is off", () => {
  assert.equal(authMode({}), "off");
  assert.equal(authMode({ SITE_AUTH: "Report" }), "report");
  assert.equal(authMode({ SITE_AUTH: "enforce" }), "enforce");
  assert.equal(authMode({ SITE_AUTH: "yes" }), "off");
});

test("off changes nothing: a request with no session goes through", async () => {
  const { s } = await signedIn({});
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/APIData_Table2" })), { blocked: false });
});

test("enforce refuses a table read with no session, and lets a signed-in one through", async () => {
  const { s, auth } = await signedIn({ SITE_AUTH: "enforce" });
  const none = await run(s.middleware(), req({ path: "/api/APIData_Table2" }));
  assert.equal(none.status, 401);
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/APIData_Table2", headers: auth })), { blocked: false });
});

test("enforce refuses another user's data in the path, the query, the body and X-Profile-User", async () => {
  const { s, auth } = await signedIn({ SITE_AUTH: "enforce" });
  assert.equal((await run(s.middleware(), req({ path: "/api/race_watchlist/Tom", headers: auth }))).status, 403);
  assert.equal((await run(s.middleware(), req({ path: "/api/horseTracking", query: { user: "tom" }, headers: auth }))).status, 403);
  assert.equal((await run(s.middleware(), req({ path: "/api/race_watchlist", headers: { ...auth, "X-Profile-User": "Tom" } }))).status, 403);
  const body = req({ method: "POST", path: "/api/race_watchlist", body: { user_id: "Tom" }, headers: auth });
  assert.deepEqual(await run(s.middleware(), body), { blocked: false }); // early stage: no body yet to read
  assert.equal((await run(s.middleware("body"), body)).status, 403);
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/race_watchlist/StuartBoman", headers: auth })), { blocked: false });
});

test("a delegate may work in the profile they were given, and only that one", async () => {
  const db = fakeDb();
  const s = createSessions({ db, env: { SITE_AUTH: "enforce" }, log: () => {} });
  const { token } = await s.issue("EleanorNiel");
  const auth = { Authorization: `Bearer ${token}` };
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/race_watchlist/StuartBoman", headers: auth })), { blocked: false });
  assert.equal((await run(s.middleware(), req({ path: "/api/race_watchlist/Tom", headers: auth }))).status, 403);
});

test("public routes and the client apps' own routes need no site session", async () => {
  const { s } = await signedIn({ SITE_AUTH: "enforce" });
  for (const path of ["/api/login", "/api/register", "/api/forgot-password", "/api/millridge/clients", "/api/winchell/x", "/api/yulong"]) {
    assert.ok(PUBLIC.test(path), path);
    assert.deepEqual(await run(s.middleware(), req({ method: "POST", path })), { blocked: false }, path);
  }
  assert.ok(!PUBLIC.test("/api/loginx"));
  assert.ok(!PUBLIC.test("/api/millridgefoo"));
});

test("a Mill Ridge session reaches the shared routes the client app uses", async () => {
  const db = fakeDb();
  db.tables.mr_sessions.push({ token_hash: hashToken("m".repeat(43)), user_id: "Tom", expires_at: "2999-01-01 00:00:00" });
  const s = createSessions({ db, env: { SITE_AUTH: "enforce" }, log: () => {} });
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/pedigree/search", headers: { Authorization: `Bearer ${"m".repeat(43)}` } })), { blocked: false });
});

test("a service token from SERVICE_TOKENS passes; a short one is ignored", async () => {
  assert.equal(serviceTokens(`ashcroft:${SVC},short:abc`).size, 1);
  const { s } = await signedIn({ SITE_AUTH: "enforce", SERVICE_TOKENS: `ashcroft:${SVC}` });
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/APIData_Table2", headers: { Authorization: `Bearer ${SVC}` } })), { blocked: false });
});

test("an expired or revoked session is refused", async () => {
  let t = Date.parse("2026-12-04T10:00:00Z");
  const db = fakeDb();
  const s = createSessions({ db, env: { SITE_AUTH: "enforce" }, now: () => t, ttlMs: 0, log: () => {} });
  const { token } = await s.issue("Tom");
  const auth = { Authorization: `Bearer ${token}` };
  assert.deepEqual(await run(s.middleware(), req({ path: "/api/x", headers: auth })), { blocked: false });
  t += 31 * 86_400_000;
  assert.equal((await run(s.middleware(), req({ path: "/api/x", headers: auth }))).status, 401);
  t -= 31 * 86_400_000;
  await s.revoke(token);
  assert.equal((await run(s.middleware(), req({ path: "/api/x", headers: auth }))).status, 401);
});

test("report lets everything through and counts it by route and reason, users and numbers folded", async () => {
  const lines = [];
  const db = fakeDb();
  const s = createSessions({ db, env: { SITE_AUTH: "report" }, log: (l) => lines.push(l) });
  await run(s.middleware(), req({ path: "/api/race_watchlist/Tom" }));
  await run(s.middleware(), req({ path: "/api/race_watchlist/StuartBoman" }));
  await run(s.middleware(), req({ path: "/api/race_watchlist/12/done" }));
  await new Promise((r) => setTimeout(r, 10));
  const rep = s.reportJson();
  assert.equal(rep.mode, "report");
  const byKey = Object.fromEntries(rep.routes.map((r) => [r.key, r.count]));
  assert.equal(byKey["GET /api/race_watchlist/:user | no session"], 2);
  assert.equal(byKey["GET /api/race_watchlist/:n/done | no session"], 1);
  assert.equal(lines.length, 2); // one log line per route and reason an hour
  assert.ok(!lines.join(" ").includes("StuartBoman"));
});

test("a token is stored only as its hash", async () => {
  const { db, token } = await signedIn({});
  assert.equal(db.tables.site_sessions.length, 1);
  assert.notEqual(db.tables.site_sessions[0].token_hash, token);
  assert.equal(db.tables.site_sessions[0].token_hash, hashToken(token));
});

test("namedUsers and routeKey ignore what is not a known user", () => {
  const users = new Set(["tom"]);
  assert.deepEqual([...namedUsers(req({ path: "/api/sire_profile/Frankel", query: { user: "nobody" } }), users)], []);
  assert.equal(routeKey("GET", "/api/x/Tom/5", users), "GET /api/x/:user/:n");
});

test("on a real Express server: report passes, enforce refuses, a signed-in user gets their own rows", async () => {
  const { default: express } = await import("express");
  const db = fakeDb();
  const env = { SITE_AUTH: "enforce" };
  const s = createSessions({ db, env, log: () => {} });
  const app = express();
  app.use(s.middleware("early"));
  app.use(express.json());
  app.use(s.middleware("body"));
  app.get("/api/race_watchlist/:userId", (rq, rs) => rs.json({ user: rq.params.userId }));
  app.post("/api/race_watchlist", (rq, rs) => rs.json({ ok: true }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { token } = await s.issue("StuartBoman");
    const auth = { Authorization: `Bearer ${token}` };
    assert.equal((await fetch(`${base}/api/race_watchlist/StuartBoman`)).status, 401);
    assert.equal((await fetch(`${base}/api/race_watchlist/StuartBoman`, { headers: auth })).status, 200);
    assert.equal((await fetch(`${base}/api/race_watchlist/Tom`, { headers: auth })).status, 403);
    const post = (body) => fetch(`${base}/api/race_watchlist`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({ user_id: "StuartBoman" })).status, 200);
    assert.equal((await post({ user_id: "Tom" })).status, 403);
    env.SITE_AUTH = "report";
    assert.equal((await fetch(`${base}/api/race_watchlist/Tom`)).status, 200);
    assert.ok(s.reportJson().routes.some((r) => r.key === "GET /api/race_watchlist/:user | no session"));
  } finally {
    server.close();
  }
});
