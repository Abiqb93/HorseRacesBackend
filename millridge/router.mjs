/**
 * /api/millridge: the Mill Ridge CRM (clients, their engagement, deals by stallion, campaigns, content).
 *
 *   POST /login  { email, password }           -> { token, userId, name, role, expiresAt }
 *   POST /logout                               ends this session
 *   GET  /me
 *   GET  /summary                              clients by stage, deals by stallion and stage, the last 30 days
 *   GET|POST /clients        GET|PATCH|DELETE /clients/:id     (DELETE: admins)
 *   POST /clients/merge      clients one by name made one ({ dry: true } lists them; admins)
 *   POST /clients/:id/interactions             GET /interactions   DELETE /interactions/:id
 *   GET|POST /mares   PATCH|DELETE /mares/:id   GET|POST /tasks   PATCH|DELETE /tasks/:id
 *   GET /forecast   GET /dashboard   GET /team   PUT|DELETE /team/:userId (admins)
 *   GET|POST /deals          PATCH|DELETE /deals/:id   (value, chance, type, expected close)
 *   GET|POST /campaigns      GET|PATCH|DELETE /campaigns/:id   PUT|DELETE /campaigns/:id/clients/:clientId
 *   GET|POST /content        PATCH|DELETE /content/:id
 *
 * Everything but /login needs a live session (auth.mjs). Records are the team's, not one user's: every
 * member sees and edits every client, and each row says who made it and who last changed it.
 */
import express from "express";
import { ADDED_COLUMNS, TABLES } from "./schema.mjs";
import { OUR_BREEDERS, OUR_OWNERS, cleanRun, hasTag, nameKey, winKey, winTitle } from "./breeders.mjs";
import { ENUMS, SCHEMAS, STAGE_PROBABILITY, validate } from "./validate.mjs";
import { forecast, probabilityOf } from "./forecast.mjs";
import { KINDS, checkRecord, recordOut } from "./records.mjs";
import { EXAMPLES } from "./examples.mjs";
import { SESSION_HOURS, bearer, hashToken, makeLimiter, memberSet, newToken } from "./auth.mjs";

const JSON_FIELDS = new Set(["tags", "prefs", "demographics"]);
/** No sign-in needed for the CRM routes (see the session check below). */
const OPEN_ACCESS = process.env.MILLRIDGE_OPEN !== "0";
const TABLE = { client: "mr_clients", interaction: "mr_interactions", deal: "mr_deals", campaign: "mr_campaigns", content: "mr_content", mare: "mr_mares", task: "mr_tasks" };

const sqlTime = (d) => d.toISOString().slice(0, 19).replace("T", " ");
const asDate = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? null);

function parseRow(row) {
  if (!row) return row;
  const out = { ...row };
  for (const k of JSON_FIELDS) {
    if (k in out) {
      try {
        out[k] = out[k] ? JSON.parse(out[k]) : k === "tags" ? [] : {};
      } catch {
        out[k] = k === "tags" ? [] : {};
      }
    }
  }
  for (const k of ["at", "starts", "ends", "published_at", "last_contact", "expected_close", "closed_at", "cover_date", "due_date", "due_at", "race_date"]) if (k in out) out[k] = asDate(out[k]);
  return out;
}
const toDb = (value) => Object.fromEntries(Object.entries(value).map(([k, v]) => [k, JSON_FIELDS.has(k) ? JSON.stringify(v) : v]));

/**
 * examples, label and open are there for a second site on the same CRM (winchell/router.mjs): its own one example a
 * list, its own name in the logs, its own open-access switch. Mill Ridge passes none of them.
 */
export function createRouter({ db, bcrypt, env = process.env, now = () => new Date(), limiter = makeLimiter(), examples = EXAMPLES, label = "millridge", open = OPEN_ACCESS }) {
  const q = (sql, params = []) =>
    new Promise((resolve, reject) => db.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
  // The team lives in mr_members, managed from the site's Team page. OWNER is the admin who can always sign in
  // (the owner, 2 December 2026: "i dont want to set any backend variables"); MILLRIDGE_MEMBERS and
  // MILLRIDGE_ADMINS still add to it where a server sets them.
  const OWNER = String(env.MILLRIDGE_OWNER || "tomwilson41986").toLowerCase();
  const team = async () => {
    const rows = await q("SELECT user_id, role FROM mr_members");
    const members = new Set([OWNER, ...memberSet(env.MILLRIDGE_MEMBERS), ...memberSet(env.MILLRIDGE_ADMINS)]);
    const admins = new Set([OWNER, ...memberSet(env.MILLRIDGE_ADMINS)]);
    for (const r of rows) {
      const id = String(r.user_id).toLowerCase();
      members.add(id);
      if (r.role === "admin") admins.add(id);
    }
    return { members, admins };
  };

  // Tables and examples are set up on first use. A failure (the database not up yet) is not kept: the next
  // request tries again, so a slow database at boot never leaves the CRM down until a redeploy.
  const setup = async () => {
    for (const t of TABLES) await q(t);
    for (const [table, col, def] of ADDED_COLUMNS) {
      const [has] = await q("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?", [table, col]);
      if (!has.n) await q(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
    // One example a list, put in once (the owner, 2 December 2026: "no sample data apart from 1 example per
    // line"). Each is marked is_example, shown as an example, and left out of every total.
    const [seeded] = await q("SELECT v FROM mr_meta WHERE k = 'examples_seeded'");
    if (!seeded) {
      const t = sqlTime(now());
      const put = async (table, row, { updated = true } = {}) => {
        const r = { ...row, is_example: 1, created_at: t, created_by: "example", ...(updated ? { updated_at: t, updated_by: "example" } : {}) };
        const cols = Object.keys(r);
        return (await q(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => r[c]))).insertId;
      };
      const ex = examples(t.slice(0, 10));
      const clientId = await put("mr_clients", toDb(ex.client));
      await put("mr_interactions", { ...ex.interaction, client_id: clientId }, { updated: false });
      const mareId = await put("mr_mares", { ...ex.mare, client_id: clientId });
      const dealId = await put("mr_deals", { ...ex.deal, client_id: clientId, mare_id: mareId });
      await put("mr_tasks", { ...ex.task, client_id: clientId, deal_id: dealId });
      const campaignId = await put("mr_campaigns", ex.campaign);
      await q("INSERT INTO mr_campaign_clients (campaign_id, client_id, status, updated_at, updated_by) VALUES (?, ?, 'targeted', ?, 'example')", [campaignId, clientId, t]);
      await put("mr_content", { ...ex.content, campaign_id: campaignId });
      await q("INSERT INTO mr_meta (k, v) VALUES ('examples_seeded', ?)", [t]);
    }
  };
  let ready = null;
  const isReady = () => {
    if (!ready) {
      ready = setup().catch((e) => {
        ready = null;
        throw e;
      });
    }
    return ready;
  };
  isReady().catch((e) => console.error(`${label} tables check failed (will retry):`, e.message));


  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));
  router.use((req, res, next) => isReady().then(() => next(), (e) => res.status(503).json({ error: "The CRM database is not reachable. Try again in a moment.", detail: e.message })));

  const wrap = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch((e) => {
      console.error(`${label}:`, req.method, req.path, e.message);
      res.status(500).json({ error: "Server error" });
    });

  /* ------------------------------------------------------------- sign-in */

  router.post(
    "/login",
    wrap(async (req, res) => {
      // the email or the user id of a Blandford platform account
      const email = String(req.body?.email ?? req.body?.login ?? "").trim().toLowerCase();
      const password = String(req.body?.password ?? "");
      // Behind Railway's proxy req.ip is the proxy; the first forwarded address is the caller's (spoofable, so the
      // per-email limit is the one that holds).
      const ip = String(req.get?.("x-forwarded-for")?.split(",")[0]?.trim() || req.ip || "");
      if (!email || !password) return res.status(400).json({ error: "Email and password are required." });
      if (limiter.blocked(`e:${email}`, `i:${ip}`)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
      const [user] = await q("SELECT user_id, name, password_hash FROM UserAccounts WHERE LOWER(email) = ? OR LOWER(user_id) = ? LIMIT 1", [email, email]);
      const ok = user && (await bcrypt.compare(password, user.password_hash));
      if (!ok) {
        limiter.fail(`e:${email}`, `i:${ip}`);
        return res.status(401).json({ error: "Invalid credentials." });
      }
      const { members, admins } = await team();
      if (!members.has(String(user.user_id).toLowerCase())) return res.status(403).json({ error: "This account is not on the Mill Ridge team." });
      limiter.clear(`e:${email}`);
      const token = newToken();
      const t = now();
      const expires = new Date(t.getTime() + SESSION_HOURS * 3600_000);
      await q("DELETE FROM mr_sessions WHERE expires_at < ?", [sqlTime(t)]);
      await q("INSERT INTO mr_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [hashToken(token), user.user_id, sqlTime(t), sqlTime(expires)]);
      res.json({ token, userId: user.user_id, name: user.name, role: admins.has(String(user.user_id).toLowerCase()) ? "admin" : "member", expiresAt: expires.toISOString() });
    })
  );

  // Everything below needs a live session, and the user still on the team.
  router.use(
    wrap(async (req, res, next) => {
      const token = bearer(req);
      // Open access (the owner, 2 December 2026: "no accounts needed for now", then "Fully open"): with no token, a
      // visitor works as the team. Their changes are stamped "team"; managing the team still needs a sign-in. Set
      // OPEN_ACCESS to false to require sign-in again.
      if (!token && open) {
        req.mr = { userId: "team", admin: true, guest: true, tokenHash: null };
        return next();
      }
      if (!token) return res.status(401).json({ error: "Sign in required." });
      const [s] = await q("SELECT user_id FROM mr_sessions WHERE token_hash = ? AND expires_at > ? LIMIT 1", [hashToken(token), sqlTime(now())]);
      const { members, admins } = s ? await team() : { members: new Set(), admins: new Set() };
      if (!s || !members.has(String(s.user_id).toLowerCase())) return res.status(401).json({ error: "Session expired. Sign in again." });
      req.mr = { userId: s.user_id, admin: admins.has(String(s.user_id).toLowerCase()), tokenHash: hashToken(token) };
      next();
    })
  );

  router.post("/logout", wrap(async (req, res) => {
    if (req.mr.tokenHash) await q("DELETE FROM mr_sessions WHERE token_hash = ?", [req.mr.tokenHash]);
    res.json({ ok: true });
  }));

  router.get("/me", wrap(async (req, res) => {
    const [u] = req.mr.guest ? [] : await q("SELECT user_id, name FROM UserAccounts WHERE user_id = ? LIMIT 1", [req.mr.userId]);
    res.json({ userId: req.mr.userId, name: u?.name ?? null, role: req.mr.guest ? "open" : req.mr.admin ? "admin" : "member", open: !!req.mr.guest, enums: ENUMS });
  }));

  /* ----------------------------------------------------------------- team */

  router.get("/team", wrap(async (req, res) => {
    const rows = await q(`SELECT m.user_id, m.role, m.added_at, m.added_by, u.name FROM mr_members m
      LEFT JOIN UserAccounts u ON LOWER(u.user_id) = LOWER(m.user_id) ORDER BY m.role, m.user_id`);
    const [owner] = await q("SELECT user_id, name FROM UserAccounts WHERE LOWER(user_id) = ? LIMIT 1", [OWNER]);
    res.json({ owner: { user_id: owner?.user_id ?? OWNER, name: owner?.name ?? null }, data: rows });
  }));
  router.put("/team/:userId", wrap(async (req, res) => {
    if (!req.mr.admin || req.mr.guest) return res.status(403).json({ error: "Sign in as an admin to change the team." });
    const id = String(req.params.userId).trim();
    const role = req.body?.role === "admin" ? "admin" : "member";
    const [u] = await q("SELECT user_id FROM UserAccounts WHERE LOWER(user_id) = ? LIMIT 1", [id.toLowerCase()]);
    if (!u) return res.status(404).json({ error: "No Blandford platform account has that user id." });
    await q(
      `INSERT INTO mr_members (user_id, role, added_at, added_by) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE role = VALUES(role)`,
      [u.user_id, role, sqlTime(now()), req.mr.userId]
    );
    res.json({ ok: true, user_id: u.user_id, role });
  }));
  router.delete("/team/:userId", wrap(async (req, res) => {
    if (!req.mr.admin || req.mr.guest) return res.status(403).json({ error: "Sign in as an admin to change the team." });
    const id = String(req.params.userId).trim().toLowerCase();
    if (id === OWNER) return res.status(400).json({ error: "The owner cannot be removed." });
    await q("DELETE FROM mr_members WHERE LOWER(user_id) = ?", [id]);
    await q("DELETE FROM mr_sessions WHERE LOWER(user_id) = ?", [id]);
    res.json({ ok: true });
  }));

  /* ------------------------------------------------------- generic writes */

  async function insert(type, req, res, extra = {}) {
    const { value, errors } = validate(type, req.body ?? {});
    if (errors.length) {
      res.status(400).json({ errors });
      return null;
    }
    const t = sqlTime(now());
    if (type === "deal" && (value.stage === "won" || value.stage === "lost")) value.closed_at = t.slice(0, 10);
    const row = { ...toDb(value), ...extra, created_at: t, created_by: req.mr.userId };
    if (type !== "interaction") Object.assign(row, { updated_at: t, updated_by: req.mr.userId });
    const cols = Object.keys(row);
    const r = await q(`INSERT INTO ${TABLE[type]} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => row[c]));
    const [made] = await q(`SELECT * FROM ${TABLE[type]} WHERE id = ?`, [r.insertId]);
    return parseRow(made);
  }

  async function update(type, req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: "Bad id." });
    const { value, errors } = validate(type, req.body ?? {}, { partial: true });
    if (errors.length) return res.status(400).json({ errors });
    if (!Object.keys(value).length) return res.status(400).json({ error: "Nothing to change." });
    // a deal closes the day it is marked won or lost, and opens again if moved back
    if (type === "deal" && "stage" in value) value.closed_at = value.stage === "won" || value.stage === "lost" ? sqlTime(now()).slice(0, 10) : null;
    if (type === "task" && "done" in value) value.done_at = value.done ? sqlTime(now()) : null;
    const row = { ...toDb(value), updated_at: sqlTime(now()), updated_by: req.mr.userId };
    const cols = Object.keys(row);
    const r = await q(`UPDATE ${TABLE[type]} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => row[c]), id]);
    if (!r.affectedRows) return res.status(404).json({ error: "Not found." });
    const [got] = await q(`SELECT * FROM ${TABLE[type]} WHERE id = ?`, [id]);
    return res.json(parseRow(got));
  }

  const idOf = (req) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  /* --------------------------------------------------------------- clients */

  router.get("/clients", wrap(async (req, res) => {
    const where = [];
    const params = [];
    if (req.query.stage && ENUMS.stage.includes(req.query.stage)) {
      where.push("stage = ?");
      params.push(req.query.stage);
    }
    if (req.query.q) {
      const like = `%${String(req.query.q).slice(0, 80)}%`;
      where.push("(name LIKE ? OR company LIKE ? OR email LIKE ? OR country LIKE ?)");
      params.push(like, like, like, like);
    }
    const rows = await q(
      `SELECT c.*, (SELECT COUNT(*) FROM mr_deals d WHERE d.client_id = c.id) AS deals,
              (SELECT COUNT(*) FROM mr_interactions i WHERE i.client_id = c.id) AS touches
       FROM mr_clients c ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY c.updated_at DESC LIMIT 2000`,
      params
    );
    res.json({ data: rows.map(parseRow) });
  }));

  router.post("/clients", wrap(async (req, res) => {
    if (!req.body?.stage) req.body = { ...req.body, stage: "lead" };
    const made = await insert("client", req, res);
    if (made) res.status(201).json(made);
  }));

  router.get("/clients/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const [c] = await q("SELECT * FROM mr_clients WHERE id = ?", [id]);
    if (!c) return res.status(404).json({ error: "Not found." });
    const [interactions, deals, campaigns, bred, owned] = await Promise.all([
      q("SELECT * FROM mr_interactions WHERE client_id = ? ORDER BY at DESC, id DESC", [id]),
      q("SELECT * FROM mr_deals WHERE client_id = ? ORDER BY updated_at DESC", [id]),
      q(`SELECT cc.status, cc.updated_at, k.id, k.name, k.channel, k.stallion_id, k.status AS campaign_status
         FROM mr_campaign_clients cc JOIN mr_campaigns k ON k.id = cc.campaign_id WHERE cc.client_id = ? ORDER BY k.starts DESC`, [id]),
      q("SELECT * FROM mr_breeder_horses WHERE client_id = ? ORDER BY race_date DESC", [id]),
      q("SELECT * FROM mr_owner_horses WHERE client_id = ? ORDER BY race_date DESC", [id]),
    ]);
    res.json({ ...parseRow(c), interactions: interactions.map(parseRow), deals: deals.map(parseRow), campaigns, bred: bred.map(parseRow), owned: owned.map(parseRow) });
  }));

  // Clients that are one by name (nameKey) made one (Winchell, 4 December 2026: "merge clients based on name matching"):
  // the lowest id is kept; the others' fields fill its empty ones, their tags, notes, horses, touches, deals, mares, tasks
  // and campaigns move to it, and they are removed. { dry: true } lists the groups and changes nothing; { ids: [keep,
  // ...others] } merges just those clients, whatever their names.
  const FILL = ["company", "title", "email", "phone", "country", "region", "city", "segment", "owner_user", "source",
    "linkedin_url", "instagram", "website"];
  const blank = (v) => v == null || v === "" || (typeof v === "object" && !Object.keys(v).length);
  router.post("/clients/merge", wrap(async (req, res) => {
    if (!req.mr.admin) return res.status(403).json({ error: "Only an admin can merge clients." });
    const rows = (await q("SELECT * FROM mr_clients WHERE is_example = 0 ORDER BY id")).map(parseRow);
    let groups;
    if (Array.isArray(req.body?.ids)) {
      const ids = [...new Set(req.body.ids.map(Number).filter(Number.isInteger))];
      const g = ids.map((i) => rows.find((r) => r.id === i)).filter(Boolean);
      if (g.length < 2) return res.status(400).json({ error: "ids: two or more clients." });
      groups = [g];
    } else {
      const by = new Map();
      for (const r of rows) {
        const k = nameKey(r.name);
        if (k) by.set(k, [...(by.get(k) ?? []), r]);
      }
      groups = [...by.values()].filter((g) => g.length > 1);
    }
    const out = {
      groups: groups.length, clients: groups.reduce((n, g) => n + g.length, 0), removed: 0,
      data: groups.map(([keep, ...rest]) => ({ keep: { id: keep.id, name: keep.name }, merge: rest.map((r) => ({ id: r.id, name: r.name })) })),
    };
    if (req.body?.dry) return res.json({ ...out, dry: true });
    const t = sqlTime(now());
    for (const [keep, ...rest] of groups) {
      const from = rest.map((r) => r.id);
      const set = {};
      for (const f of FILL) if (blank(keep[f])) { const v = rest.map((r) => r[f]).find((v) => !blank(v)); if (v !== undefined) set[f] = v; }
      for (const f of ["prefs", "demographics"]) if (blank(keep[f])) { const v = rest.map((r) => r[f]).find((v) => !blank(v)); if (v !== undefined) set[f] = JSON.stringify(v); }
      const tags = [...new Set([keep, ...rest].flatMap((r) => (Array.isArray(r.tags) ? r.tags : [])))];
      set.tags = JSON.stringify(tags);
      const notes = [...new Set([keep, ...rest].map((r) => (r.notes ?? "").trim()).filter(Boolean))];
      set.notes = notes.length ? notes.join("\n\n") : null;
      const last = [keep, ...rest].map((r) => r.last_contact).filter(Boolean).map((d) => (d instanceof Date ? sqlTime(d).slice(0, 10) : String(d).slice(0, 10))).sort().at(-1);
      if (last) set.last_contact = last;
      set.updated_at = t;
      set.updated_by = req.mr.userId;
      const cols = Object.keys(set);
      await q(`UPDATE mr_clients SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => set[c]), keep.id]);
      const inn = `(${from.map(() => "?").join(", ")})`;
      for (const tbl of ["mr_interactions", "mr_deals", "mr_mares", "mr_tasks"]) {
        await q(`UPDATE ${tbl} SET client_id = ? WHERE client_id IN ${inn}`, [keep.id, ...from]);
      }
      // a horse or campaign both clients hold is kept once
      for (const tbl of ["mr_breeder_horses", "mr_owner_horses", "mr_campaign_clients"]) {
        await q(`UPDATE IGNORE ${tbl} SET client_id = ? WHERE client_id IN ${inn}`, [keep.id, ...from]);
        await q(`DELETE FROM ${tbl} WHERE client_id IN ${inn}`, from);
      }
      const r = await q(`DELETE FROM mr_clients WHERE id IN ${inn}`, from);
      out.removed += r.affectedRows;
    }
    res.json(out);
  }));

  router.patch("/clients/:id", wrap((req, res) => update("client", req, res)));

  router.delete("/clients/:id", wrap(async (req, res) => {
    if (!req.mr.admin) return res.status(403).json({ error: "Only an admin can delete a client." });
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const r = await q("DELETE FROM mr_clients WHERE id = ?", [id]);
    if (!r.affectedRows) return res.status(404).json({ error: "Not found." });
    await q("DELETE FROM mr_interactions WHERE client_id = ?", [id]);
    await q("DELETE FROM mr_deals WHERE client_id = ?", [id]);
    await q("DELETE FROM mr_campaign_clients WHERE client_id = ?", [id]);
    res.json({ ok: true });
  }));

  /* ---------------------------------------------------------- engagement */

  router.post("/clients/:id/interactions", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const [c] = await q("SELECT id FROM mr_clients WHERE id = ?", [id]);
    if (!c) return res.status(404).json({ error: "Not found." });
    const made = await insert("interaction", req, res, { client_id: id });
    if (!made) return;
    await q("UPDATE mr_clients SET last_contact = (SELECT MAX(at) FROM mr_interactions WHERE client_id = ?) WHERE id = ?", [id, id]);
    res.status(201).json(made);
  }));

  router.get("/interactions", wrap(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
    const rows = await q(`SELECT i.*, c.name AS client_name FROM mr_interactions i JOIN mr_clients c ON c.id = i.client_id
      ORDER BY i.at DESC, i.id DESC LIMIT ?`, [limit]);
    res.json({ data: rows.map(parseRow) });
  }));

  router.delete("/interactions/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const [i] = await q("SELECT client_id, created_by FROM mr_interactions WHERE id = ?", [id]);
    if (!i) return res.status(404).json({ error: "Not found." });
    if (!req.mr.admin && String(i.created_by).toLowerCase() !== String(req.mr.userId).toLowerCase()) {
      return res.status(403).json({ error: "Only its author or an admin can delete an entry." });
    }
    await q("DELETE FROM mr_interactions WHERE id = ?", [id]);
    await q("UPDATE mr_clients SET last_contact = (SELECT MAX(at) FROM mr_interactions WHERE client_id = ?) WHERE id = ?", [i.client_id, i.client_id]);
    res.json({ ok: true });
  }));

  /* ---------------------------------------------------------------- deals */

  router.get("/deals", wrap(async (req, res) => {
    const params = [];
    let where = "";
    if (req.query.stallionId) {
      where = "WHERE d.stallion_id = ?";
      params.push(String(req.query.stallionId).slice(0, 20));
    }
    const rows = await q(`SELECT d.*, c.name AS client_name FROM mr_deals d JOIN mr_clients c ON c.id = d.client_id ${where} ORDER BY d.updated_at DESC LIMIT 2000`, params);
    res.json({ data: rows.map((r) => ({ ...parseRow(r), chance: probabilityOf(r) })), stageProbability: STAGE_PROBABILITY });
  }));
  router.post("/deals", wrap(async (req, res) => {
    const [c] = await q("SELECT id FROM mr_clients WHERE id = ?", [Number(req.body?.client_id) || 0]);
    if (!c) return res.status(400).json({ errors: ["client_id: no such client"] });
    const made = await insert("deal", req, res);
    if (made) res.status(201).json(made);
  }));
  router.patch("/deals/:id", wrap((req, res) => update("deal", req, res)));
  router.delete("/deals/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const r = await q("DELETE FROM mr_deals WHERE id = ?", [id]);
    res.status(r.affectedRows ? 200 : 404).json(r.affectedRows ? { ok: true } : { error: "Not found." });
  }));

  /* ------------------------------------------------------------ campaigns */

  router.get("/campaigns", wrap(async (req, res) => {
    const rows = await q(`SELECT k.*,
        (SELECT COUNT(*) FROM mr_campaign_clients cc WHERE cc.campaign_id = k.id) AS targeted,
        (SELECT COUNT(*) FROM mr_campaign_clients cc WHERE cc.campaign_id = k.id AND cc.status = 'replied') AS replied,
        (SELECT COUNT(*) FROM mr_campaign_clients cc WHERE cc.campaign_id = k.id AND cc.status = 'booked') AS booked
      FROM mr_campaigns k ORDER BY COALESCE(k.starts, k.created_at) DESC LIMIT 500`);
    res.json({ data: rows.map(parseRow) });
  }));
  router.post("/campaigns", wrap(async (req, res) => {
    const made = await insert("campaign", req, res);
    if (made) res.status(201).json(made);
  }));
  router.get("/campaigns/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const [k] = await q("SELECT * FROM mr_campaigns WHERE id = ?", [id]);
    if (!k) return res.status(404).json({ error: "Not found." });
    const clients = await q(`SELECT cc.status, cc.updated_at, cc.updated_by, c.id, c.name, c.company, c.stage
      FROM mr_campaign_clients cc JOIN mr_clients c ON c.id = cc.client_id WHERE cc.campaign_id = ? ORDER BY c.name`, [id]);
    const content = await q("SELECT * FROM mr_content WHERE campaign_id = ? ORDER BY published_at DESC", [id]);
    res.json({ ...parseRow(k), clients, content: content.map(parseRow) });
  }));
  router.patch("/campaigns/:id", wrap((req, res) => update("campaign", req, res)));
  router.delete("/campaigns/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const r = await q("DELETE FROM mr_campaigns WHERE id = ?", [id]);
    if (!r.affectedRows) return res.status(404).json({ error: "Not found." });
    await q("DELETE FROM mr_campaign_clients WHERE campaign_id = ?", [id]);
    res.json({ ok: true });
  }));
  router.put("/campaigns/:id/clients/:clientId", wrap(async (req, res) => {
    const id = idOf(req);
    const clientId = Number(req.params.clientId);
    const status = req.body?.status ?? "targeted";
    if (!id || !Number.isInteger(clientId) || clientId < 1) return res.status(400).json({ error: "Bad id." });
    if (!ENUMS.memberStatus.includes(status)) return res.status(400).json({ errors: [`status: one of ${ENUMS.memberStatus.join(", ")}`] });
    const [[k], [c]] = await Promise.all([q("SELECT id FROM mr_campaigns WHERE id = ?", [id]), q("SELECT id FROM mr_clients WHERE id = ?", [clientId])]);
    if (!k || !c) return res.status(404).json({ error: "Not found." });
    await q(
      `INSERT INTO mr_campaign_clients (campaign_id, client_id, status, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)`,
      [id, clientId, status, sqlTime(now()), req.mr.userId]
    );
    res.json({ ok: true });
  }));
  router.delete("/campaigns/:id/clients/:clientId", wrap(async (req, res) => {
    const r = await q("DELETE FROM mr_campaign_clients WHERE campaign_id = ? AND client_id = ?", [Number(req.params.id) || 0, Number(req.params.clientId) || 0]);
    res.status(r.affectedRows ? 200 : 404).json(r.affectedRows ? { ok: true } : { error: "Not found." });
  }));

  /* -------------------------------------------------------------- content */

  router.get("/content", wrap(async (req, res) => {
    const rows = await q("SELECT * FROM mr_content ORDER BY COALESCE(published_at, created_at) DESC LIMIT 1000");
    res.json({ data: rows.map(parseRow) });
  }));
  router.post("/content", wrap(async (req, res) => {
    const made = await insert("content", req, res);
    if (made) res.status(201).json(made);
  }));
  router.patch("/content/:id", wrap((req, res) => update("content", req, res)));
  router.delete("/content/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const r = await q("DELETE FROM mr_content WHERE id = ?", [id]);
    res.status(r.affectedRows ? 200 : 404).json(r.affectedRows ? { ok: true } : { error: "Not found." });
  }));

  /* ----------------------------------------------------- mares on the farm */

  router.get("/mares", wrap(async (req, res) => {
    const rows = await q("SELECT m.*, c.name AS owner_name FROM mr_mares m LEFT JOIN mr_clients c ON c.id = m.client_id ORDER BY m.status, m.due_date IS NULL, m.due_date, m.name LIMIT 2000");
    res.json({ data: rows.map(parseRow) });
  }));
  router.post("/mares", wrap(async (req, res) => {
    const made = await insert("mare", req, res);
    if (made) res.status(201).json(made);
  }));
  router.patch("/mares/:id", wrap((req, res) => update("mare", req, res)));
  router.delete("/mares/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const r = await q("DELETE FROM mr_mares WHERE id = ?", [id]);
    res.status(r.affectedRows ? 200 : 404).json(r.affectedRows ? { ok: true } : { error: "Not found." });
  }));

  /* ---------------------------------------------------------------- tasks */

  router.get("/tasks", wrap(async (req, res) => {
    const rows = await q(`SELECT t.*, c.name AS client_name FROM mr_tasks t LEFT JOIN mr_clients c ON c.id = t.client_id
      ORDER BY t.done, t.due_at IS NULL, t.due_at, t.id LIMIT 2000`);
    res.json({ data: rows.map(parseRow) });
  }));
  router.post("/tasks", wrap(async (req, res) => {
    const made = await insert("task", req, res);
    if (made) res.status(201).json(made);
  }));
  router.patch("/tasks/:id", wrap((req, res) => update("task", req, res)));
  router.delete("/tasks/:id", wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ error: "Bad id." });
    const r = await q("DELETE FROM mr_tasks WHERE id = ?", [id]);
    res.status(r.affectedRows ? 200 : 404).json(r.affectedRows ? { ok: true } : { error: "Not found." });
  }));

  /* -------------------------------------------------------- our breeders */

  // The breeder as a client on the Our Breeders list: found by name (examples aside), made if new, tagged if not yet.
  // Every client by its name key (nameKey), read once a call: a results call names hundreds of breeders and owners, and
  // "Gainesway Thoroughbreds LTD." on one chart is "Gainesway Thoroughbreds LTD" on another, one client.
  async function clientIndex() {
    const idx = new Map();
    for (const c of await q("SELECT id, name, tags FROM mr_clients WHERE is_example = 0 ORDER BY id")) {
      const k = nameKey(c.name);
      if (k && !idx.has(k)) idx.set(k, { id: c.id, tags: parseRow(c).tags });
    }
    return idx;
  }
  async function breederClient(name, by, tag = OUR_BREEDERS, segment = "breeder", idx = null) {
    idx = idx ?? (await clientIndex());
    const t = sqlTime(now());
    const k = nameKey(name);
    const c = idx.get(k);
    if (c) {
      if (!hasTag(c.tags, tag)) {
        c.tags = [...(Array.isArray(c.tags) ? c.tags : []), tag];
        await q("UPDATE mr_clients SET tags = ?, updated_at = ?, updated_by = ? WHERE id = ?", [JSON.stringify(c.tags), t, by, c.id]);
      }
      return { id: c.id, made: false };
    }
    const r = await q(
      `INSERT INTO mr_clients (name, segment, stage, source, tags, country, created_at, created_by, updated_at, updated_by)
       VALUES (?, ?, 'lead', ?, ?, 'USA', ?, ?, ?, ?)`,
      [name, segment, tag === OUR_OWNERS ? 'US result charts' : 'Equibase result chart', JSON.stringify([tag]), t, by, t, by]
    );
    if (k) idx.set(k, { id: r.insertId, tags: [tag] });
    return { id: r.insertId, made: true };
  }
  async function keepHorse(clientId, r, source, table = "mr_breeder_horses") {
    await q(
      `INSERT IGNORE INTO ${table} (client_id, horse, stallion, dam, yob, sex, race_date, track, track_name, race_number, race_type,
         finish, field_size, speed_figure, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [clientId, r.horse, r.stallion, r.dam, r.yob, r.sex, r.race_date, r.track, r.track_name, r.race_number, r.race_type, r.finish, r.field_size, r.speed_figure, source, sqlTime(now())]
    );
  }

  // The results job's daily call: every run by our stallions with its breeder; a winner's breeder gets one action,
  // unless the call says actions: false (Winchell, 4 December 2026: "do not auto create those actions, let the user create them").
  router.post("/breeders/results", wrap(async (req, res) => {
    const runs = (Array.isArray(req.body?.runs) ? req.body.runs : []).slice(0, 2000).map(cleanRun).filter(Boolean);
    const autoActions = req.body?.actions !== false;
    const out = { runs: runs.length, with_breeder: 0, breeders_made: 0, horses: 0, actions_made: 0 };
    const idx = await clientIndex();
    const t = sqlTime(now());
    for (const r of runs) {
      if (!r.breeder) continue;
      out.with_breeder += 1;
      const c = await breederClient(r.breeder, req.mr.userId, OUR_BREEDERS, "breeder", idx);
      out.breeders_made += c.made ? 1 : 0;
      await keepHorse(c.id, r, "Equibase result chart");
      out.horses += 1;
      if (autoActions && r.finish === 1) {
        const made = await q(
          `INSERT IGNORE INTO mr_tasks (title, client_id, due_at, notes, source_key, created_at, created_by, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [winTitle(r), c.id, t.slice(0, 10), [r.race_type, r.dam && `out of ${r.dam}`].filter(Boolean).join(", ") || null, winKey(r), t, req.mr.userId, t, req.mr.userId]
        );
        out.actions_made += made.affectedRows ? 1 : 0;
      }
    }
    res.json(out);
  }));

  // An action made by hand from a result (the dashboard or the results page): the breeder, if named, joins Our Breeders.
  router.post("/actions", wrap(async (req, res) => {
    const b = req.body ?? {};
    const run = cleanRun(b.run);
    const breeder = (b.breeder ?? run?.breeder ?? "").toString().replace(/\s+/g, " ").trim().slice(0, 200) || null;
    let clientId = Number.isInteger(b.client_id) ? b.client_id : null;
    if (breeder && !clientId) {
      clientId = (await breederClient(breeder, req.mr.userId)).id;
      if (run) await keepHorse(clientId, { ...run, breeder }, "Added by hand");
    }
    req.body = { title: b.title, client_id: clientId ?? undefined, due_at: b.due_at, owner_user: b.owner_user, notes: b.notes };
    const made = await insert("task", req, res);
    if (made) res.status(201).json(made);
  }));

  router.get("/breeders", wrap(async (req, res) => {
    const [clients, horses] = await Promise.all([
      q("SELECT * FROM mr_clients WHERE is_example = 0 AND tags LIKE ? ORDER BY name", [`%${OUR_BREEDERS}%`]),
      q("SELECT * FROM mr_breeder_horses ORDER BY race_date DESC, horse"),
    ]);
    const by = new Map();
    for (const h of horses) by.set(h.client_id, [...(by.get(h.client_id) ?? []), parseRow(h)]);
    res.json({ list: OUR_BREEDERS, data: clients.map(parseRow).filter((c) => hasTag(c.tags)).map((c) => ({ ...c, horses: by.get(c.id) ?? [] })) });
  }));

  /* ----------------------------------------------------------- our owners */

  // The owners' list: every run by our stallions whose owner the chart names keeps the horse against that owner, a
  // client on Our Owners (segment owner). No action is made: the list is kept, the team decides whom to contact.
  router.post("/owners/results", wrap(async (req, res) => {
    const runs = (Array.isArray(req.body?.runs) ? req.body.runs : []).slice(0, 2000).map(cleanRun).filter(Boolean);
    const out = { runs: runs.length, with_owner: 0, owners_made: 0, horses: 0 };
    const idx = await clientIndex();
    for (const r of runs) {
      if (!r.owner) continue;
      out.with_owner += 1;
      const c = await breederClient(r.owner, req.mr.userId, OUR_OWNERS, "owner", idx);
      out.owners_made += c.made ? 1 : 0;
      await keepHorse(c.id, r, "US result chart", "mr_owner_horses");
      out.horses += 1;
    }
    res.json(out);
  }));

  router.get("/owners", wrap(async (req, res) => {
    const [clients, horses] = await Promise.all([
      q("SELECT * FROM mr_clients WHERE is_example = 0 AND tags LIKE ? ORDER BY name", [`%${OUR_OWNERS}%`]),
      q("SELECT * FROM mr_owner_horses ORDER BY race_date DESC, horse"),
    ]);
    const by = new Map();
    for (const h of horses) by.set(h.client_id, [...(by.get(h.client_id) ?? []), parseRow(h)]);
    res.json({ list: OUR_OWNERS, data: clients.map(parseRow).filter((c) => hasTag(c.tags, OUR_OWNERS)).map((c) => ({ ...c, horses: by.get(c.id) ?? [] })) });
  }));

  /* ------------------------------------------- the team's record of a horse */

  router.get("/records/:kind", wrap(async (req, res) => {
    if (!KINDS[req.params.kind]) return res.status(400).json({ error: "Unknown kind." });
    const rows = await q("SELECT * FROM mr_horse_records WHERE kind = ? ORDER BY horse_key LIMIT 5000", [req.params.kind]);
    res.json({ data: rows.map(recordOut) });
  }));
  router.get("/records/:kind/:key", wrap(async (req, res) => {
    const [row] = await q("SELECT * FROM mr_horse_records WHERE kind = ? AND horse_key = ?", [req.params.kind, String(req.params.key).slice(0, 120)]);
    res.json({ data: recordOut(row) });
  }));
  router.put("/records/:kind/:key", wrap(async (req, res) => {
    const key = String(req.params.key).slice(0, 120);
    const { value, errors } = checkRecord(req.params.kind, req.body ?? {});
    if (errors.length) return res.status(400).json({ errors });
    const t = sqlTime(now());
    await q(`INSERT INTO mr_horse_records (kind, horse_key, name, status, own_share, partners, notes, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE name = VALUES(name), status = VALUES(status), own_share = VALUES(own_share), partners = VALUES(partners),
        notes = VALUES(notes), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)`,
    [req.params.kind, key, value.name, value.status, value.own_share, JSON.stringify(value.partners), value.notes, t, req.mr.userId]);
    const [row] = await q("SELECT * FROM mr_horse_records WHERE kind = ? AND horse_key = ?", [req.params.kind, key]);
    res.json({ data: recordOut(row) });
  }));
  router.delete("/records/:kind/:key", wrap(async (req, res) => {
    const r = await q("DELETE FROM mr_horse_records WHERE kind = ? AND horse_key = ?", [req.params.kind, String(req.params.key).slice(0, 120)]);
    res.status(r.affectedRows ? 200 : 404).json(r.affectedRows ? { ok: true } : { error: "Not found." });
  }));

  /* ------------------------------------------------- forecast and dashboard */

  const today = () => sqlTime(now()).slice(0, 10);
  const forecastNow = async () => {
    const [deals, mares] = await Promise.all([q("SELECT * FROM mr_deals"), q("SELECT * FROM mr_mares")]);
    return forecast({ deals: deals.map(parseRow), mares: mares.map(parseRow), today: today() });
  };
  router.get("/forecast", wrap(async (req, res) => res.json(await forecastNow())));

  router.get("/dashboard", wrap(async (req, res) => {
    const t = today();
    const in120 = sqlTime(new Date(now().getTime() + 120 * 86400_000)).slice(0, 10);
    const [f, clients, stages, mares, foalings, recent, tasks, books] = await Promise.all([
      forecastNow(),
      q("SELECT COUNT(*) AS total, SUM(stage IN ('engaged', 'proposal', 'booked')) AS active, SUM(stage IN ('lead', 'contacted')) AS prospects FROM mr_clients WHERE is_example = 0"),
      q("SELECT stage, COUNT(*) AS n, SUM(value) AS value FROM mr_deals WHERE is_example = 0 AND stage NOT IN ('won', 'lost') GROUP BY stage"),
      q("SELECT status, COUNT(*) AS n FROM mr_mares WHERE is_example = 0 GROUP BY status"),
      q(`SELECT m.id, m.name, m.due_date, m.covered_by, m.covered_by_name, c.name AS owner_name, m.is_example FROM mr_mares m
         LEFT JOIN mr_clients c ON c.id = m.client_id WHERE m.status = 'in_foal' AND m.due_date BETWEEN ? AND ? ORDER BY m.due_date LIMIT 8`, [t, in120]),
      q(`SELECT i.*, c.name AS client_name FROM mr_interactions i JOIN mr_clients c ON c.id = i.client_id ORDER BY i.at DESC, i.id DESC LIMIT 8`),
      q(`SELECT t.*, c.name AS client_name FROM mr_tasks t LEFT JOIN mr_clients c ON c.id = t.client_id WHERE t.done = 0 ORDER BY t.due_at IS NULL, t.due_at LIMIT 8`),
      q(`SELECT stallion_id, season, COUNT(*) AS booked FROM mr_deals WHERE is_example = 0 AND type = 'season' AND stage = 'won' GROUP BY stallion_id, season`),
    ]);
    const won = await q("SELECT COUNT(*) AS n FROM mr_deals WHERE is_example = 0 AND stage = 'won' AND closed_at >= ?", [sqlTime(new Date(now().getTime() - 365 * 86400_000)).slice(0, 10)]);
    const lost = await q("SELECT COUNT(*) AS n FROM mr_deals WHERE is_example = 0 AND stage = 'lost' AND closed_at >= ?", [sqlTime(new Date(now().getTime() - 365 * 86400_000)).slice(0, 10)]);
    res.json({
      today: t,
      clients: clients[0],
      pipeline: { open: f.totals.upside, weighted: f.totals.base, openDeals: f.totals.openDeals, won12: f.totals.won12, won12Count: won[0].n, lost12Count: lost[0].n },
      byStage: stages,
      monthly: f.actuals,
      mares,
      foalings: foalings.map(parseRow),
      recent: recent.map(parseRow),
      tasks: tasks.map(parseRow),
      books,
    });
  }));

  /* -------------------------------------------------------------- summary */

  router.get("/summary", wrap(async (req, res) => {
    const since = sqlTime(new Date(now().getTime() - 30 * 86400_000)).slice(0, 10);
    const [stages, deals, touches, clients] = await Promise.all([
      q("SELECT stage, COUNT(*) AS n FROM mr_clients WHERE is_example = 0 GROUP BY stage"),
      q("SELECT stallion_id, stage, COUNT(*) AS n, SUM(value) AS value FROM mr_deals WHERE is_example = 0 GROUP BY stallion_id, stage"),
      q("SELECT kind, COUNT(*) AS n FROM mr_interactions WHERE at >= ? AND is_example = 0 GROUP BY kind", [since]),
      q("SELECT COUNT(*) AS n, SUM(last_contact IS NULL OR last_contact < ?) AS stale FROM mr_clients WHERE stage NOT IN ('lost', 'dormant') AND is_example = 0", [since]),
    ]);
    res.json({ stages, deals, touches30: touches, clients: clients[0], since });
  }));

  return router;
}

export { SCHEMAS };
