/**
 * /api/yulong: the team side of Yulong Racing Analytics (tomwilson41986/yulong on Netlify).
 *
 *   POST /login  { login, password }   -> { token, userId, name, role, expiresAt }
 *   POST /logout                       ends this session
 *   GET  /me
 *   GET  /team   PUT|DELETE /team/:userId (admins)
 *   GET  /horses                       every horse's stage
 *   PUT  /horses/:code                 { horse_name, stage }
 *   GET  /horses/:code/log             the care log: vet, farrier, spells, gear, trials, plans, notes
 *   POST /horses/:code/log             { at, kind, text }
 *   DELETE /log/:id                    its author or an admin
 *
 * Sign-in is the Mill Ridge one (millridge/auth.mjs): an existing Blandford account, bcrypt, then a random
 * 12-hour token whose SHA-256 alone is stored, with failed sign-ins rate-limited. The team is the owner
 * plus yl_members, managed from the site's Team page. Records are the team's, each stamped with who wrote it.
 */
import express from "express";
import { TABLES } from "./schema.mjs";
import { KINDS, STAGES, isHorseCode, validateEntry, validateStage } from "./validate.mjs";
import { SESSION_HOURS, bearer, hashToken, makeLimiter, memberSet, newToken } from "../millridge/auth.mjs";

const sqlTime = (d) => d.toISOString().slice(0, 19).replace("T", " ");
const asDate = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? null);

export function createRouter({ db, bcrypt, env = process.env, now = () => new Date(), limiter = makeLimiter() }) {
  const q = (sql, params = []) =>
    new Promise((resolve, reject) => db.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
  const OWNER = String(env.YULONG_OWNER || "tomwilson41986").toLowerCase();
  const team = async () => {
    const rows = await q("SELECT user_id, role FROM yl_members");
    const members = new Set([OWNER, ...memberSet(env.YULONG_MEMBERS)]);
    const admins = new Set([OWNER]);
    for (const r of rows) {
      const id = String(r.user_id).toLowerCase();
      members.add(id);
      if (r.role === "admin") admins.add(id);
    }
    return { members, admins };
  };

  // Tables are made on first use; a failure is not kept, so a slow database at boot is retried.
  let ready = null;
  const isReady = () => {
    if (!ready) {
      ready = (async () => {
        for (const t of TABLES) await q(t);
      })().catch((e) => {
        ready = null;
        throw e;
      });
    }
    return ready;
  };
  isReady().catch((e) => console.error("yulong tables check failed (will retry):", e.message));

  const router = express.Router();
  router.use(express.json({ limit: "64kb" }));
  router.use((req, res, next) => isReady().then(() => next(), (e) => res.status(503).json({ error: "The database is not reachable. Try again in a moment.", detail: e.message })));
  const wrap = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch((e) => {
      console.error("yulong:", req.method, req.path, e.message);
      res.status(500).json({ error: "Server error" });
    });

  router.post(
    "/login",
    wrap(async (req, res) => {
      const login = String(req.body?.login ?? req.body?.email ?? "").trim().toLowerCase();
      const password = String(req.body?.password ?? "");
      const ip = String(req.get?.("x-forwarded-for")?.split(",")[0]?.trim() || req.ip || "");
      if (!login || !password) return res.status(400).json({ error: "Email and password are required." });
      if (limiter.blocked(`e:${login}`, `i:${ip}`)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
      const [user] = await q("SELECT user_id, name, password_hash FROM UserAccounts WHERE LOWER(email) = ? OR LOWER(user_id) = ? LIMIT 1", [login, login]);
      const ok = user && (await bcrypt.compare(password, user.password_hash));
      if (!ok) {
        limiter.fail(`e:${login}`, `i:${ip}`);
        return res.status(401).json({ error: "Invalid credentials." });
      }
      const { members, admins } = await team();
      if (!members.has(String(user.user_id).toLowerCase())) return res.status(403).json({ error: "This account is not on the Yulong team." });
      limiter.clear(`e:${login}`);
      const token = newToken();
      const t = now();
      const expires = new Date(t.getTime() + SESSION_HOURS * 3600_000);
      await q("DELETE FROM yl_sessions WHERE expires_at < ?", [sqlTime(t)]);
      await q("INSERT INTO yl_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [hashToken(token), user.user_id, sqlTime(t), sqlTime(expires)]);
      res.json({ token, userId: user.user_id, name: user.name, role: admins.has(String(user.user_id).toLowerCase()) ? "admin" : "member", expiresAt: expires.toISOString() });
    })
  );

  // Everything below needs a live session, and the user still on the team.
  router.use(
    wrap(async (req, res, next) => {
      const token = bearer(req);
      if (!token) return res.status(401).json({ error: "Sign in required." });
      const [s] = await q("SELECT user_id FROM yl_sessions WHERE token_hash = ? AND expires_at > ? LIMIT 1", [hashToken(token), sqlTime(now())]);
      const { members, admins } = s ? await team() : { members: new Set(), admins: new Set() };
      if (!s || !members.has(String(s.user_id).toLowerCase())) return res.status(401).json({ error: "Session expired. Sign in again." });
      req.yl = { userId: s.user_id, admin: admins.has(String(s.user_id).toLowerCase()), tokenHash: hashToken(token) };
      next();
    })
  );

  router.post("/logout", wrap(async (req, res) => {
    await q("DELETE FROM yl_sessions WHERE token_hash = ?", [req.yl.tokenHash]);
    res.json({ ok: true });
  }));
  router.get("/me", wrap(async (req, res) => {
    const [u] = await q("SELECT user_id, name FROM UserAccounts WHERE user_id = ? LIMIT 1", [req.yl.userId]);
    res.json({ userId: req.yl.userId, name: u?.name ?? null, role: req.yl.admin ? "admin" : "member", stages: STAGES, kinds: KINDS });
  }));

  router.get("/team", wrap(async (req, res) => {
    const rows = await q(`SELECT m.user_id, m.role, m.added_at, m.added_by, u.name FROM yl_members m
      LEFT JOIN UserAccounts u ON LOWER(u.user_id) = LOWER(m.user_id) ORDER BY m.role, m.user_id`);
    const [owner] = await q("SELECT user_id, name FROM UserAccounts WHERE LOWER(user_id) = ? LIMIT 1", [OWNER]);
    res.json({ owner: { user_id: owner?.user_id ?? OWNER, name: owner?.name ?? null }, data: rows });
  }));
  router.put("/team/:userId", wrap(async (req, res) => {
    if (!req.yl.admin) return res.status(403).json({ error: "Only an admin can change the team." });
    const id = String(req.params.userId).trim();
    const role = req.body?.role === "admin" ? "admin" : "member";
    const [u] = await q("SELECT user_id FROM UserAccounts WHERE LOWER(user_id) = ? LIMIT 1", [id.toLowerCase()]);
    if (!u) return res.status(404).json({ error: "No Blandford platform account has that user id." });
    await q("INSERT INTO yl_members (user_id, role, added_at, added_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE role = VALUES(role)", [u.user_id, role, sqlTime(now()), req.yl.userId]);
    res.json({ ok: true, user_id: u.user_id, role });
  }));
  router.delete("/team/:userId", wrap(async (req, res) => {
    if (!req.yl.admin) return res.status(403).json({ error: "Only an admin can change the team." });
    const id = String(req.params.userId).trim().toLowerCase();
    if (id === OWNER) return res.status(400).json({ error: "The owner cannot be removed." });
    await q("DELETE FROM yl_members WHERE LOWER(user_id) = ?", [id]);
    await q("DELETE FROM yl_sessions WHERE LOWER(user_id) = ?", [id]);
    res.json({ ok: true });
  }));

  router.get("/horses", wrap(async (req, res) => {
    res.json({ data: await q("SELECT horse_code, horse_name, stage, updated_at, updated_by FROM yl_horses ORDER BY horse_name") });
  }));
  router.put("/horses/:code", wrap(async (req, res) => {
    if (!isHorseCode(req.params.code)) return res.status(400).json({ errors: ["horse code must be the Timeform horse code"] });
    const v = validateStage(req.body);
    if (v.errors) return res.status(400).json({ errors: v.errors });
    await q(
      `INSERT INTO yl_horses (horse_code, horse_name, stage, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE horse_name = VALUES(horse_name), stage = VALUES(stage), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)`,
      [req.params.code, v.value.horse_name, v.value.stage, sqlTime(now()), req.yl.userId]
    );
    const [row] = await q("SELECT horse_code, horse_name, stage, updated_at, updated_by FROM yl_horses WHERE horse_code = ?", [req.params.code]);
    res.json(row);
  }));
  router.get("/horses/:code/log", wrap(async (req, res) => {
    if (!isHorseCode(req.params.code)) return res.status(400).json({ errors: ["horse code must be the Timeform horse code"] });
    const rows = await q("SELECT id, horse_code, at, kind, text, created_at, created_by FROM yl_care_log WHERE horse_code = ? ORDER BY at DESC, id DESC", [req.params.code]);
    res.json({ data: rows.map((r) => ({ ...r, at: asDate(r.at) })) });
  }));
  router.post("/horses/:code/log", wrap(async (req, res) => {
    if (!isHorseCode(req.params.code)) return res.status(400).json({ errors: ["horse code must be the Timeform horse code"] });
    const v = validateEntry(req.body);
    if (v.errors) return res.status(400).json({ errors: v.errors });
    const r = await q("INSERT INTO yl_care_log (horse_code, at, kind, text, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)", [req.params.code, v.value.at, v.value.kind, v.value.text, sqlTime(now()), req.yl.userId]);
    const [row] = await q("SELECT id, horse_code, at, kind, text, created_at, created_by FROM yl_care_log WHERE id = ?", [r.insertId]);
    res.status(201).json({ ...row, at: asDate(row.at) });
  }));
  router.delete("/log/:id", wrap(async (req, res) => {
    const [row] = await q("SELECT id, created_by FROM yl_care_log WHERE id = ?", [Number(req.params.id) || 0]);
    if (!row) return res.status(404).json({ error: "Not found." });
    if (!req.yl.admin && String(row.created_by).toLowerCase() !== String(req.yl.userId).toLowerCase()) return res.status(403).json({ error: "Only its author or an admin can delete an entry." });
    await q("DELETE FROM yl_care_log WHERE id = ?", [row.id]);
    res.json({ ok: true });
  }));

  return router;
}
