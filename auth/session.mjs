/**
 * Sign-in sessions for the main site (Phase 0 of the architecture review, 4 December 2026).
 *
 * /api/login used to answer with a user id and nothing else, and every route trusted whatever user id the
 * browser sent. Now a sign-in also gets a random token. Only its SHA-256 is stored (site_sessions), the way
 * the Mill Ridge CRM already does it (millridge/auth.mjs), so a copy of the table opens nothing. The site
 * sends it as "Authorization: Bearer <token>" on every request to this server.
 *
 * Who is calling, in order:
 *   - a site session (site_sessions), or a Mill Ridge, Yulong or Winchell session (mr_, yl_, wc_sessions):
 *     the client apps call /api/sales, /api/pedigree and /api/world with their own sign-in;
 *   - a service token from SERVICE_TOKENS (comma separated, "name:token"), for scheduled jobs and scripts.
 *
 * What is checked, under SITE_AUTH:
 *   - off (the default): nothing; the server behaves as before.
 *   - report: every request that would fail is let through and counted, by route and reason, with one log
 *     line per route and reason an hour. GET /api/auth-report shows the counts (service token needed).
 *   - enforce: such a request is refused, 401 with no session, 403 for another user's data.
 *
 * A request fails when it reaches /api/ with no session or service token (outside PUBLIC), or names a user
 * (a path segment, a user field in the query or body, or X-Profile-User) other than the one signed in and
 * not one whose profile they have been given (profile_access).
 */
import crypto from "node:crypto";

export const SESSION_DAYS = 30;
export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

/** Routes outside the check: signing in and out, accounts, the client apps' own sign-in, and the sales
 * import, which has its own token (x-sales-token). */
export const PUBLIC = /^\/api\/(login|logout|register|forgot-password|change-password|version|env-status|auth-report|sales\/import)\/?$|^\/api\/(millridge|yulong|winchell)(\/|$)/;

/** Query and body fields that name a user across the routes of server.jsx. */
export const USER_FIELDS = ["userId", "user_id", "user", "User", "userID", "owner_user_id", "profileUserId"];

export function authMode(env = process.env) {
  const m = String(env.SITE_AUTH ?? "off").trim().toLowerCase();
  return m === "enforce" || m === "report" ? m : "off";
}

export function bearer(req) {
  const h = String(req.get?.("Authorization") ?? req.headers?.authorization ?? "");
  const m = h.match(/^Bearer\s+([A-Za-z0-9_.:-]{20,300})$/);
  return m ? m[1] : null;
}

/** SERVICE_TOKENS "ashcroft:abc...,actions:def..." -> Map(hash -> name). Tokens shorter than 32 are ignored. */
export function serviceTokens(value) {
  const map = new Map();
  for (const part of String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    const name = i > 0 ? part.slice(0, i) : "service";
    const token = i > 0 ? part.slice(i + 1) : part;
    if (token.length >= 32) map.set(hashToken(token), name);
  }
  return map;
}

const lower = (v) => String(v ?? "").trim().toLowerCase();
const sqlTime = (d) => d.toISOString().slice(0, 19).replace("T", " ");

/** The user ids a request names: path segments that are known user ids, user fields, X-Profile-User. */
export function namedUsers(req, knownUsers) {
  const out = new Set();
  const add = (v) => {
    if (typeof v !== "string" && typeof v !== "number") return;
    const id = lower(v);
    if (id && knownUsers.has(id)) out.add(id);
  };
  for (const seg of String(req.path || "").split("/")) {
    try { add(decodeURIComponent(seg)); } catch { /* a malformed segment names no one */ }
  }
  for (const f of USER_FIELDS) {
    add(req.query?.[f]);
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) add(req.body[f]);
  }
  add(req.get?.("X-Profile-User"));
  return out;
}

/** "/api/race_watchlist/StuartBoman/12" -> "/api/race_watchlist/:user/:n" for the report. */
export function routeKey(method, path, knownUsers) {
  const parts = String(path || "").split("/").map((seg) => {
    let s = seg;
    try { s = decodeURIComponent(seg); } catch { /* keep as sent */ }
    if (knownUsers.has(lower(s))) return ":user";
    if (/^\d+$/.test(s)) return ":n";
    if (s.length > 40) return ":long";
    return seg;
  });
  return `${method} ${parts.slice(0, 5).join("/")}`;
}

/**
 * The checks, with the database behind small caches. `db.query(sql, params, cb)` as in server.jsx.
 * Everything that touches the clock or the environment is injectable for the tests.
 */
export function createSessions({ db, env = process.env, now = () => Date.now(), log = console.warn, ttlMs = 60_000 } = {}) {
  const q = (sql, params = []) =>
    new Promise((resolve, reject) => db.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));

  let tableReady = null;
  const ensureTable = () =>
    (tableReady ||= q(`CREATE TABLE IF NOT EXISTS site_sessions (
        token_hash CHAR(64) NOT NULL PRIMARY KEY,
        user_id VARCHAR(128) NOT NULL,
        created_at DATETIME NOT NULL,
        expires_at DATETIME NOT NULL,
        INDEX idx_site_sessions_user (user_id),
        INDEX idx_site_sessions_expires (expires_at)
      )`).catch((err) => { tableReady = null; throw err; }));

  const cached = (load) => {
    let at = -Infinity, value = null, pending = null;
    return () => {
      if (now() - at < ttlMs && value) return Promise.resolve(value);
      pending ||= load().then((v) => { value = v; at = now(); return v; }).finally(() => { pending = null; });
      return pending.catch(() => value || new Set());
    };
  };
  const knownUsers = cached(async () => new Set((await q("SELECT user_id FROM UserAccounts")).map((r) => lower(r.user_id))));
  const grants = cached(async () =>
    new Set((await q("SELECT owner_user_id, delegate_user_id FROM profile_access")).map((r) => `${lower(r.owner_user_id)}|${lower(r.delegate_user_id)}`)));

  const tokenCache = new Map();
  const SESSION_TABLES = ["site_sessions", "mr_sessions", "yl_sessions", "wc_sessions"];

  /** The principal behind a bearer token: { userId } or { service }, else null. */
  async function principal(token) {
    if (!token) return null;
    const h = hashToken(token);
    const svc = serviceTokens(env.SERVICE_TOKENS).get(h);
    if (svc) return { service: svc };
    const hit = tokenCache.get(h);
    if (hit && now() - hit.at < ttlMs) return hit.who;
    let who = null;
    for (const table of SESSION_TABLES) {
      try {
        const [row] = await q(`SELECT user_id FROM ${table} WHERE token_hash = ? AND expires_at > ? LIMIT 1`, [h, sqlTime(new Date(now()))]);
        if (row) { who = { userId: lower(row.user_id), via: table }; break; }
      } catch { /* a client app's table not made yet */ }
    }
    tokenCache.set(h, { at: now(), who });
    if (tokenCache.size > 5000) tokenCache.delete(tokenCache.keys().next().value);
    return who;
  }

  async function issue(userId) {
    await ensureTable();
    const token = newToken();
    const t = new Date(now());
    const expires = new Date(now() + SESSION_DAYS * 86_400_000);
    await q("DELETE FROM site_sessions WHERE expires_at < ?", [sqlTime(t)]);
    await q("INSERT INTO site_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [hashToken(token), String(userId), sqlTime(t), sqlTime(expires)]);
    return { token, expiresAt: expires.toISOString() };
  }

  async function revoke(token) {
    if (!token) return;
    const h = hashToken(token);
    tokenCache.delete(h);
    await ensureTable();
    await q("DELETE FROM site_sessions WHERE token_hash = ?", [h]);
  }

  /**
   * Why the request would be refused ({ status, reason }), or null. Sets req.auth.
   * stage "early" runs before the body is parsed: session, path, query, headers. stage "body" runs after
   * express.json() and looks only at the user fields of the body, so nothing is counted twice.
   */
  async function verdict(req, stage = "early") {
    if (req.method === "OPTIONS" || !String(req.path || "").startsWith("/api/") || PUBLIC.test(req.path)) return null;
    if (stage === "body") {
      const b = req.body;
      if (!b || typeof b !== "object" || Array.isArray(b) || !USER_FIELDS.some((f) => f in b)) return null;
      if (req.auth === undefined) req.auth = await principal(bearer(req));
      if (!req.auth || req.auth.service) return null;
    } else {
      req.auth = await principal(bearer(req));
      if (!req.auth) return { status: 401, reason: "no session" };
      if (req.auth.service) return null;
    }
    const who = req.auth;
    const [users, granted] = await Promise.all([knownUsers(), grants()]);
    const named = stage === "body" ? namedUsers({ body: req.body }, users) : namedUsers({ ...req, path: req.path, query: req.query, get: req.get?.bind(req), body: null }, users);
    for (const id of named) {
      if (id === who.userId) continue;
      if (granted.has(`${id}|${who.userId}`)) continue;
      return { status: 403, reason: "another user's data" };
    }
    return null;
  }

  const report = { since: new Date(now()).toISOString(), routes: new Map() };
  async function note(req, v) {
    const users = await knownUsers();
    const key = `${routeKey(req.method, req.path, users)} | ${v.reason}`;
    const r = report.routes.get(key) || { count: 0, lastAt: null, lastLogged: -Infinity, agent: "" };
    r.count += 1;
    r.lastAt = new Date(now()).toISOString();
    r.agent = String(req.get?.("User-Agent") || "").slice(0, 80);
    if (now() - r.lastLogged > 3_600_000) {
      r.lastLogged = now();
      log(`[auth-report] ${key} (${r.count} since ${report.since}) agent="${r.agent}"`);
    }
    report.routes.set(key, r);
  }

  /** Express middleware: middleware("early") ahead of every route, middleware("body") after express.json(). */
  function middleware(stage = "early") {
    return (req, res, next) => {
      const mode = authMode(env);
      if (mode === "off") return next();
      verdict(req, stage)
        .then((v) => {
          if (!v) return next();
          if (mode === "report") {
            note(req, v).catch(() => {});
            return next();
          }
          res.status(v.status).json({ error: v.status === 401 ? "session required" : "not your data", reason: v.reason });
        })
        .catch((err) => {
          console.error("session check failed:", err.message);
          // A database fault must not lock everyone out while reporting; enforcing, it refuses.
          if (mode === "report") return next();
          res.status(503).json({ error: "session check unavailable" });
        });
    };
  }

  function reportJson() {
    return {
      mode: authMode(env),
      since: report.since,
      routes: [...report.routes.entries()]
        .map(([key, r]) => ({ key, count: r.count, lastAt: r.lastAt, agent: r.agent }))
        .sort((a, b) => b.count - a.count),
    };
  }

  return { ensureTable, issue, revoke, principal, verdict, middleware, reportJson };
}
