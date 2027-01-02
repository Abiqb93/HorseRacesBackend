require("dotenv").config();

// require("./emailNotifier");

// Import required modules
const express = require('express');
const compression = require('compression');
const mysql = require('mysql');
const cors = require('cors');
const bcrypt = require('bcrypt');
const nodemailer = require('nodemailer');
const https = require('https');
// const crypto = require('crypto');

const app = express();
const port = process.env.PORT || 8080;

const allowedOrigins = [
  'http://localhost:5173', // Local frontend
  'http://localhost:3000', // Local frontend
  'https://horses-website-deployed-production.up.railway.app', // Deployed frontend
  'https://abiqb93.github.io', // GitHub Pages
  'https://www.blandfordbloodstock.tech',
  'http://www.blandfordbloodstock.tech'  ,
  // The Mill Ridge site (millridge/router.mjs) on Netlify; MILLRIDGE_ORIGINS adds others where set.
  'https://mill-ridge-analytics.netlify.app',
  ...String(process.env.MILLRIDGE_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Yulong Racing Analytics (yulong/router.mjs) on Netlify, under the site name it will be deployed as;
  // YULONG_ORIGINS adds others where set.
  'https://yulong-racing-analytics.netlify.app',
  ...String(process.env.YULONG_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Winchell Analytics (winchell/router.mjs) on Netlify (the winchellanalytics project, linked 4 Dec 2026);
  // WINCHELL_ORIGINS adds others (a custom domain) where set.
  'https://winchellanalytics.netlify.app',
  ...String(process.env.WINCHELL_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
];

const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_PASS = process.env.GMAIL_PASS; // Gmail App Password, 16 chars

if (!GMAIL_USER || !GMAIL_PASS) {
  console.warn(
    "GMAIL_USER / GMAIL_PASS are not set - outbound email is disabled. " +
    "Everything else runs normally."
  );
}

/**
 * Gzip, which this API has never had.
 *
 * `compression` was in package.json and wired into nothing, so every response
 * went out raw — a 23 kB mare search, a 1.4 MB dataset. These payloads are
 * JSON with heavily repeated keys and names, which is the case gzip is best at:
 * the pedigree grids below come down from megabytes to a few hundred kilobytes.
 * It costs a little CPU per response and nothing else.
 */
app.use(compression());

// Updated CORS middleware
app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or Postman) or from allowed origins
    // and the Mill Ridge and Winchell sites' Netlify deploy previews (deploy-preview-N--mill-ridge-analytics.netlify.app)
    if (!origin || allowedOrigins.includes(origin) || /^https:\/\/[a-z0-9-]+--(mill-ridge-analytics|winchellanalytics)\.netlify\.app$/.test(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', "PATCH"], // Allow all HTTP methods you need
  // X-Profile-User and X-Acting-User stamp each change with whose profile it
  // was made in and who made it (profile/stamp.mjs).
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Profile-User', 'X-Acting-User'],
  credentials: true, // Allow cookies or credentials
}));

// MySQL database connection configuration.
//
// Credentials come from the environment. Railway holds them as service
// variables; locally they come from a .env file, which is gitignored. There is
// deliberately no fallback literal here - a missing variable must fail loudly
// at boot rather than quietly connect somewhere unexpected.
const requiredDbVars = ["DB_HOST", "DB_USER", "DB_PASSWORD"];
const missingDbVars = requiredDbVars.filter((name) => !process.env[name]);

if (missingDbVars.length) {
  console.error(
    `Cannot start: missing database environment variable(s) ${missingDbVars.join(", ")}. ` +
    "Set them on the Railway service (or in a local .env) and restart. " +
    "See .env.example for the full list."
  );
  process.exit(1);
}

const db = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  // The database name is not a secret; default it so a service that has
  // only the three credential variables set still boots (DB_NAME was the
  // one missing when the first version of this change took the API down).
  database: process.env.DB_NAME || "horseprofileshub",
  port: Number(process.env.DB_PORT) || 3306,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
});

// ---------------------------------------------------------------------------
// Working in another user's profile, and the stamp on every change
// (profile/stamp.mjs). profile_access says who may work in whose profile;
// profile_activity holds one row per change, with the profile it was made in
// and who made it.
// ---------------------------------------------------------------------------
const profileStamp = import("./profile/stamp.mjs");
db.query(
  `CREATE TABLE IF NOT EXISTS profile_access (
    owner_user_id VARCHAR(64) NOT NULL,
    delegate_user_id VARCHAR(64) NOT NULL,
    granted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (owner_user_id, delegate_user_id)
  )`,
  (err) => {
    if (err) return console.error("profile_access table check failed:", err.message);
    // 24 November 2026: "Eleanor Niel is often working in Stuart Boman's profile."
    // 30 November 2026: "We want the ability for Katie Richards to work in Richard Browns' profile."
    db.query(
      "INSERT IGNORE INTO profile_access (owner_user_id, delegate_user_id) VALUES ('StuartBoman', 'eleanorniel'), ('richardbrown1', 'KatieRichards')",
      (e) => { if (e) console.error("profile_access grant failed:", e.message); }
    );
  }
);
db.query(
  `CREATE TABLE IF NOT EXISTS profile_activity (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    profile_user_id VARCHAR(64) NOT NULL,
    acting_user_id VARCHAR(64) NOT NULL,
    method VARCHAR(8) NOT NULL,
    path VARCHAR(255) NOT NULL,
    area VARCHAR(64) NULL,
    action VARCHAR(96) NULL,
    target VARCHAR(255) NULL,
    INDEX idx_profile_at (profile_user_id, at),
    INDEX idx_acting_at (acting_user_id, at)
  )`,
  (err) => { if (err) console.error("profile_activity table check failed:", err.message); }
);

// Registered here, ahead of every route, so every change is seen. The module
// loads asynchronously; until it has, a change passes through unstamped.
const stampChanges = import("./profile/middleware.mjs").then(({ makeStampMiddleware }) => makeStampMiddleware(db));
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "OPTIONS") return next();
  stampChanges.then((mw) => mw(req, res, next)).catch((err) => { console.error("stamp middleware failed:", err.message); next(); });
});

/** The profiles a user may work in besides their own, with their names. */
app.get("/api/profile_access/:userId", (req, res) => {
  db.query(
    `SELECT a.owner_user_id AS userId, u.name, u.email
       FROM profile_access a LEFT JOIN UserAccounts u ON u.user_id = a.owner_user_id
      WHERE LOWER(a.delegate_user_id) = LOWER(?)
      ORDER BY u.name`,
    [req.params.userId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "Database error" });
      res.json({ profiles: (rows || []).map((r) => ({ userId: r.userId, name: r.name || r.userId, email: r.email || "" })) });
    }
  );
});

/** Changes made in a profile, newest first, each with its stamp. ?before=<id> pages back. */
app.get("/api/profile_activity/:userId", (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
  const before = Number(req.query.before) || null;
  db.query(
    `SELECT a.id, a.at, a.profile_user_id, a.acting_user_id, a.method, a.path, a.area, a.action, a.target,
            p.name AS profile_name, u.name AS acting_name
       FROM profile_activity a
       LEFT JOIN UserAccounts p ON p.user_id = a.profile_user_id
       LEFT JOIN UserAccounts u ON u.user_id = a.acting_user_id
      WHERE LOWER(a.profile_user_id) = LOWER(?) ${before ? "AND a.id < ?" : ""}
      ORDER BY a.id DESC LIMIT ?`,
    before ? [req.params.userId, before, limit] : [req.params.userId, limit],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "Database error" });
      profileStamp.then(({ stampText }) => {
        res.json({
          rows: (rows || []).map((r) => ({
            id: r.id,
            at: r.at,
            profileUserId: r.profile_user_id,
            actingUserId: r.acting_user_id,
            stamp: stampText(r.profile_name, r.acting_name, r.profile_user_id, r.acting_user_id),
            area: r.area,
            action: r.action,
            target: r.target,
            method: r.method,
            path: r.path,
          })),
        });
      });
    }
  );
});

// Which credential env vars are visible to the process - names and booleans
// only, never values. Lets us verify the Railway variable configuration.
app.get("/api/version", (req, res) => res.json({ marker: "france-2cb2e46-trigger-1" }));

app.get("/api/env-status", (req, res) => {
  const names = ["DB_HOST", "DB_USER", "DB_PASSWORD", "DB_NAME", "DB_PORT",
    "GMAIL_USER", "GMAIL_PASS", "PARSEBOT_API_KEY", "FRANCE_CRON", "FRANCE_ADMIN_TOKEN", "ML_SERVICE_URL", "SALES_IMPORT_TOKEN", "SPORTS_API"];
  res.json({ set: Object.fromEntries(names.map((n) => [n, Boolean(process.env[n])])) });
});

// Which credential env vars are visible to the process - names and booleans
// only, never values. Lets us verify the Railway variable configuration.
app.get("/api/env-status", (req, res) => {
  const names = ["DB_HOST", "DB_USER", "DB_PASSWORD", "DB_NAME", "DB_PORT",
    "GMAIL_USER", "GMAIL_PASS", "PARSEBOT_API_KEY", "FRANCE_CRON", "FRANCE_ADMIN_TOKEN", "ML_SERVICE_URL", "SALES_IMPORT_TOKEN", "SPORTS_API"];
  res.json({ set: Object.fromEntries(names.map((n) => [n, Boolean(process.env[n])])) });
});

// Centralized list of valid tables. Never UserAccounts (or any table of logins): every table here is served whole
// to anyone by GET /api/:tableName and is readable by the assistant (security.test.mjs).
const validTables = [
  'sire_profile', 'sire_profile_three', 'sire_profile_one',
  'dam_profile', 'dam_profile_three', 'dam_profile_one',
  'owner_profile', 'owner_profile_three', 'owner_profile_one',
  'jockey_name_profile', 'jockey_name_profile_three', 'jockey_name_profile_one',
  'trainer_name_profile', 'trainer_name_profile_three', 'trainer_name_profile_one',
  'racenets', 'api_races', 'horse_names', 'selected_horses', 'APIData_Table2', 'race_selection_log', 'mareupdates', 'dampedigree_ratings', 'Companies', 
  'sire_age_reports', 'sire_country_reports', 'sire_sex_reports', 'sire_worldwide_reports', 'sire_crop_reports', 'sire_distance_reports', 
  'sire_going_unknown', 'sire_going_firm', 'sire_going_good_firm', 'sire_going_good', 'sire_going_heavy', 'sire_going_soft', 'sire_uplift', 'ClosingEntries',
  'RacesAndEntries', 'horseTracking', 'attheraces', 'FranceRaceRecords', 'IrelandRaceRecords', 'reviewed_results', 'horse_tracking_shares', 'race_watchlist', 
  'sire_tracking', 'dam_tracking', 'owner_tracking', 'predicted_timeform', 'racingpost', 'notify_horses', 'pars_data', 'potential_stallion', 'StrideParsPercentilesPerTrack', 
  'StrideParsPerMeeting', 'RaceNet_Data', 'sire_uplift', 'foalSale_Dashboard', 'foalSale_Pedigree', 'foalSale_StallionStats', 'foalSale_Sales', 'foalSale_StudFeeAnalysis', 'jockey_tracking', 'report_potential_stallions',
  'sectionsparsed', 'stallion-fee', 'racingpost_results', 'tracker_entries', 'tracker_horses',
  'report_trainer_uplift_moves', 'report_trainer_uplift_summary',
  'report_track_pars_tf', 'report_track_pars_rtv', 'report_track_pars_atr', 'report_track_pars_atr_going', 'report_trainer_form',
  'report_trainer_form_fr'
];

// ---------------------------------------------------------------------------
// Client List (bloodstock clients) - one row per client, scoped by user_id.
// prefs / pipeline / suggestions are JSON blobs owned by the frontend; the
// API stores them and scopes reads by user. Contract documented in the
// frontend repo at docs/client-list.md.
// ---------------------------------------------------------------------------
db.query(
  `CREATE TABLE IF NOT EXISTS bloodstock_clients (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    location VARCHAR(255),
    email VARCHAR(255),
    prefs JSON,
    pipeline JSON,
    suggestions JSON,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user_client (user_id, name),
    KEY idx_bc_user (user_id)
  )`,
  (err) => { if (err) console.error("bloodstock_clients table check failed:", err.message); }
);

// These routes are declared above the global express.json() middleware, so
// the write handlers parse their own body; without it req.body is undefined
// and every create/update was rejected as "user_id and name are required".
const jsonOrNull = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

// ---------------------------------------------------------------------------
// Mill Ridge CRM (millridge/router.mjs): its own sign-in and session tokens, the mr_ tables, and the
// team in MILLRIDGE_MEMBERS (user ids) with MILLRIDGE_ADMINS able to delete. Parses its own JSON body.
// ---------------------------------------------------------------------------
const millRidgeRouter = import("./millridge/router.mjs").then(({ createRouter }) => createRouter({ db, bcrypt }));
app.use("/api/millridge", (req, res, next) =>
  millRidgeRouter.then((router) => router(req, res, next)).catch(next)
);

// Yulong Racing Analytics (yulong/router.mjs): the Mill Ridge sign-in on its own yl_ tables, the team
// (owner plus yl_members), each portfolio horse's stage and its care log. Parses its own JSON body.
const yulongRouter = import("./yulong/router.mjs").then(({ createRouter }) => createRouter({ db, bcrypt }));
app.use("/api/yulong", (req, res, next) =>
  yulongRouter.then((router) => router(req, res, next)).catch(next)
);

// Winchell Analytics (winchell/router.mjs): the Mill Ridge CRM on its own wc_ tables and its own team
// (WINCHELL_OWNER, WINCHELL_MEMBERS, WINCHELL_ADMINS, wc_members). Parses its own JSON body.
const winchellRouter = import("./winchell/router.mjs").then(({ createRouter }) => createRouter({ db, bcrypt }));
app.use("/api/winchell", (req, res, next) =>
  winchellRouter.then((router) => router(req, res, next)).catch(next)
);

// Australian, New Zealand and Hong Kong racing (world/router.mjs): read-only, from the world_* tables that
// daily-horse-scraper's scrapper_pipeline/world/run_world.py fills from form.tab.com.au and hkjc.com via parse.bot.
const worldRouter = import("./world/router.mjs").then(({ createRouter }) => createRouter({ db }));
app.use("/api/world", (req, res, next) =>
  worldRouter.then((router) => router(req, res, next)).catch(next)
);

app.get("/api/bloodstock_clients/:userId", (req, res) => {
  db.query(
    "SELECT * FROM bloodstock_clients WHERE user_id = ? ORDER BY name",
    [String(req.params.userId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ data: rows });
    }
  );
});

app.post("/api/bloodstock_clients", express.json(), (req, res) => {
  const { user_id, name, location, email, prefs, pipeline, suggestions } = req.body || {};
  if (!user_id || !name) return res.status(400).json({ error: "user_id and name are required" });
  db.query(
    `INSERT INTO bloodstock_clients (user_id, name, location, email, prefs, pipeline, suggestions)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE location = VALUES(location), email = VALUES(email),
       prefs = VALUES(prefs), pipeline = VALUES(pipeline), suggestions = VALUES(suggestions)`,
    [String(user_id), String(name), location || null, email || null,
     jsonOrNull(prefs), jsonOrNull(pipeline), jsonOrNull(suggestions)],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ id: result.insertId || null, ok: true });
    }
  );
});

app.patch("/api/bloodstock_clients/:id", express.json(), (req, res) => {
  const { user_id, name, location, email, prefs, pipeline, suggestions } = req.body || {};
  db.query(
    `UPDATE bloodstock_clients SET name = COALESCE(?, name), location = ?, email = ?,
       prefs = ?, pipeline = ?, suggestions = ?
     WHERE id = ? AND user_id = ?`,
    [name || null, location || null, email || null,
     jsonOrNull(prefs), jsonOrNull(pipeline), jsonOrNull(suggestions),
     Number(req.params.id), String(user_id || "")],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!result.affectedRows) return res.status(404).json({ error: "No such client for this user." });
      res.json({ ok: true });
    }
  );
});

app.delete("/api/bloodstock_clients/:id", (req, res) => {
  db.query("DELETE FROM bloodstock_clients WHERE id = ?", [Number(req.params.id)], (err, result) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!result.affectedRows) return res.status(404).json({ error: "No such client." });
    res.json({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// HIT Sales: a user's shortlist for one sale, and their saved briefs.
//
// Until now both lived in the browser's localStorage under the signed-in user
// id, which the page said in words: "Saved in this browser for TomWilson. It
// will not follow you to another machine." A list kept for a sale is the kind
// of thing a buyer discovers is missing on a new laptop the morning of the
// sale, so it is kept here instead, keyed by user AND sale — horseTracking is
// keyed by horse name and has no sale dimension, so it cannot tell lot 412 of
// July from the same horse next year.
//
// The document is stored whole. The frontend owns its shape (src/utils/
// hitLists.js normalises whatever comes back), the same arrangement as
// bloodstock_clients.prefs, and a PUT replaces the document rather than
// merging: the page always holds the latest copy it saved, and a merge would
// have to invent a rule for two people editing one person's list.
//
// Briefs are per user and NOT per sale: a Hong Kong brief is written once and
// run on every catalogue that comes along.
// ---------------------------------------------------------------------------
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_lists (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    sale_id VARCHAR(64) NOT NULL,
    list JSON,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user_sale (user_id, sale_id),
    KEY idx_hsl_sale (sale_id)
  )`,
  (err) => { if (err) console.error("hit_sale_lists table check failed:", err.message); }
);
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_briefs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    briefs JSON,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user (user_id)
  )`,
  (err) => { if (err) console.error("hit_sale_briefs table check failed:", err.message); }
);
// Every version of every note a user has saved on a sale — a lot's note, or
// the sale's own (lot NULL) — kept for good. Nothing deletes from it: a note
// lost by anything upstream can be read back from here, and a page too old to
// send its notes' times is refused text a note has already had
// (hitsales/listNotes.mjs).
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_note_history (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    sale_id VARCHAR(64) NOT NULL,
    lot VARCHAR(32) NULL,
    note TEXT NULL,
    noted_at VARCHAR(40) NULL,
    saved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    KEY idx_hsnh_user_sale (user_id, sale_id, lot)
  )`,
  (err) => { if (err) console.error("hit_sale_note_history table check failed:", err.message); }
);
// Earlier copies of each list, kept before a save replaces one: every ten
// minutes of work, and always before a save that moves five lots or more
// (hitsales/listVersions.mjs). The last hundred of each list are kept, for
// a list to be put back as it was.
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_list_versions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    sale_id VARCHAR(64) NOT NULL,
    list JSON,
    lots INT NULL,
    summary VARCHAR(255) NULL,
    saved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    KEY idx_hslv_user_sale (user_id, sale_id, id)
  )`,
  (err) => { if (err) console.error("hit_sale_list_versions table check failed:", err.message); }
);
// A user's saved categories: every free-text category they have made on any
// sale's list, kept so the next catalogue offers them again instead of
// starting from the four defaults. Per user and not per sale, like briefs;
// the frontend owns the shape (src/utils/hitCategories.js).
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_categories (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    categories JSON,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user (user_id)
  )`,
  (err) => { if (err) console.error("hit_sale_categories table check failed:", err.message); }
);
// A user's saved filters for the HIT catalogue: named sets of the filter
// panel's filters, put back on with a click on any sale (21 October
// 2026: "save that and say, right, that's Bahrain now"). Per user and not per
// sale, like briefs; the frontend owns the shape (src/utils/hitSavedFilters.js).
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_filters (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    filters JSON,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user (user_id)
  )`,
  (err) => { if (err) console.error("hit_sale_filters table check failed:", err.message); }
);

// Each user's own columns on the catalogue table: favourites, hidden, and the order
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_columns (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    prefs JSON,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user (user_id)
  )`,
  (err) => { if (err) console.error("hit_sale_columns table check failed:", err.message); }
);
// The user's own data on a lot, shared by everyone: figures checked by hand
// and links to hand (a French or German horse's France Galop or
// galopp-sieger page), one record per (sale, lot). The site and the nightly
// build lay it over what the warehouse says (hitsales/lotOverrides.mjs).
db.query(
  `CREATE TABLE IF NOT EXISTS hit_sale_lot_overrides (
    id INT AUTO_INCREMENT PRIMARY KEY,
    sale_id VARCHAR(64) NOT NULL,
    lot VARCHAR(32) NOT NULL,
    record JSON,
    updated_by VARCHAR(64) NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_sale_lot (sale_id, lot)
  )`,
  (err) => { if (err) console.error("hit_sale_lot_overrides table check failed:", err.message); }
);

/** mysql2 hands a JSON column back parsed on some drivers and as text on others. */
const parseJsonCol = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return null; }
};

// Every list a user keeps, across sales — the tracker and the daily mail ask
// "which sales does this user follow", and this answers it in one call.
app.get("/api/hitsales/lists/:userId", (req, res) => {
  db.query(
    "SELECT sale_id, list, updated_at FROM hit_sale_lists WHERE user_id = ? ORDER BY updated_at DESC",
    [String(req.params.userId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ data: rows.map((r) => ({ saleId: r.sale_id, list: parseJsonCol(r.list), updatedAt: r.updated_at })) });
    }
  );
});

app.get("/api/hitsales/lists/:userId/:saleId", (req, res) => {
  db.query(
    "SELECT list, updated_at FROM hit_sale_lists WHERE user_id = ? AND sale_id = ?",
    [String(req.params.userId), String(req.params.saleId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!rows.length) return res.json({ data: null, updatedAt: null });
      res.json({ data: parseJsonCol(rows[0].list), updatedAt: rows[0].updated_at });
    }
  );
});

const loadListNotes = () => import("./hitsales/listNotes.mjs");
const loadListVersions = () => import("./hitsales/listVersions.mjs");

/**
 * Save a user's list for a sale. The lots and categories are the save's; the
 * notes are MERGED into the stored ones (hitsales/listNotes.mjs): a note a
 * user has saved is never lost unless that user deletes or edits it. Saves of
 * one list take turns under a named lock, so two arriving together cannot
 * each merge into the same old copy and drop the other's note. The merged
 * list comes back, so the page can take up notes saved elsewhere.
 */
app.put("/api/hitsales/lists/:userId/:saleId", express.json({ limit: "2mb" }), async (req, res) => {
  const incoming = req.body && typeof req.body === "object" ? req.body.list : undefined;
  if (!incoming || typeof incoming !== "object") return res.status(400).json({ error: "A list document is required." });
  const userId = String(req.params.userId);
  const saleId = String(req.params.saleId);
  const lockName = `hsl:${require("crypto").createHash("sha1").update(`${userId}|${saleId}`).digest("hex").slice(0, 40)}`;

  let conn = null;
  let locked = false;
  const q = (sql, params) => new Promise((resolve, reject) =>
    conn.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
  try {
    const { mergeListNotes } = await loadListNotes();
    conn = await new Promise((resolve, reject) => db.getConnection((err, c) => (err ? reject(err) : resolve(c))));
    const [lock] = await q("SELECT GET_LOCK(?, 15) AS got", [lockName]);
    if (!lock || lock.got !== 1) return res.status(503).json({ error: "This list is being saved by another request; try again." });
    locked = true;

    const rows = await q("SELECT list FROM hit_sale_lists WHERE user_id = ? AND sale_id = ?", [userId, saleId]);
    const stored = rows.length ? parseJsonCol(rows[0].list) : null;

    // Every text each note has had, so an old page's stale copy is not taken for an edit.
    const pastTexts = new Map();
    let history = [];
    try {
      history = await q("SELECT lot, note FROM hit_sale_note_history WHERE user_id = ? AND sale_id = ?", [userId, saleId]);
    } catch (err) {
      console.error("[hitsales] note history unreadable:", err.message);
    }
    for (const h of history) {
      const key = h.lot === null || h.lot === undefined ? "" : String(h.lot);
      if (!pastTexts.has(key)) pastTexts.set(key, new Set());
      if (h.note) pastTexts.get(key).add(String(h.note));
    }

    const { list, changes } = mergeListNotes(stored, incoming, { now: new Date().toISOString(), pastTexts });

    // The copy this save replaces, kept as a version when it is due one.
    // Never in the way of the save: a version not kept is logged, not refused.
    try {
      const { keepVersion, versionSummary, KEEP_VERSIONS } = await loadListVersions();
      const [last] = await q("SELECT saved_at FROM hit_sale_list_versions WHERE user_id = ? AND sale_id = ? ORDER BY id DESC LIMIT 1", [userId, saleId]);
      if (keepVersion(last ? last.saved_at : null, stored, list)) {
        await q("INSERT INTO hit_sale_list_versions (user_id, sale_id, list, lots, summary) VALUES (?, ?, ?, ?, ?)",
          [userId, saleId, JSON.stringify(stored), Array.isArray(stored.entries) ? stored.entries.length : 0, versionSummary(stored)]);
        await q(
          `DELETE FROM hit_sale_list_versions WHERE user_id = ? AND sale_id = ? AND id < (
             SELECT id FROM (SELECT id FROM hit_sale_list_versions WHERE user_id = ? AND sale_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?) t)`,
          [userId, saleId, userId, saleId, KEEP_VERSIONS - 1],
        );
      }
    } catch (err) {
      console.error("[hitsales] list version not kept:", err.message);
    }

    await q(
      `INSERT INTO hit_sale_lists (user_id, sale_id, list) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE list = VALUES(list)`,
      [userId, saleId, JSON.stringify(list)],
    );

    // The history: the text a note had before its first change here, then each change.
    try {
      for (const c of changes) {
        const key = c.lot === null ? "" : c.lot;
        if (c.previous && !pastTexts.get(key)?.has(c.previous)) {
          await q("INSERT INTO hit_sale_note_history (user_id, sale_id, lot, note, noted_at) VALUES (?, ?, ?, ?, NULL)",
            [userId, saleId, c.lot, c.previous]);
        }
        await q("INSERT INTO hit_sale_note_history (user_id, sale_id, lot, note, noted_at) VALUES (?, ?, ?, ?, ?)",
          [userId, saleId, c.lot, c.text, c.at || null]);
      }
    } catch (err) {
      console.error("[hitsales] note history not written:", err.message);
    }
    res.json({ ok: true, list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (conn) {
      if (locked) {
        try { await q("SELECT RELEASE_LOCK(?)", [lockName]); } catch { /* the connection's end releases it */ }
      }
      conn.release();
    }
  }
});

// Every saved version of a user's notes on a sale, newest first: what a note
// said before it was edited, deleted or lost.
app.get("/api/hitsales/note-history/:userId/:saleId", (req, res) => {
  db.query(
    `SELECT lot, note, noted_at, saved_at FROM hit_sale_note_history
      WHERE user_id = ? AND sale_id = ? ORDER BY id DESC LIMIT 5000`,
    [String(req.params.userId), String(req.params.saleId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ data: rows.map((r) => ({ lot: r.lot, note: r.note, notedAt: r.noted_at, savedAt: r.saved_at })) });
    }
  );
});

// The versions kept of a user's list for a sale, newest first: when, and
// what was on it, without the lists themselves.
app.get("/api/hitsales/list-versions/:userId/:saleId", (req, res) => {
  db.query(
    `SELECT id, lots, summary, saved_at FROM hit_sale_list_versions
      WHERE user_id = ? AND sale_id = ? ORDER BY id DESC LIMIT 100`,
    [String(req.params.userId), String(req.params.saleId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ data: rows.map((r) => ({ id: r.id, lots: r.lots, summary: r.summary, savedAt: r.saved_at })) });
    }
  );
});

// One version, the list as it was, for the site to put back (by saving it).
app.get("/api/hitsales/list-versions/:userId/:saleId/:id", (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "A version id is required." });
  db.query(
    "SELECT id, list, saved_at FROM hit_sale_list_versions WHERE user_id = ? AND sale_id = ? AND id = ?",
    [String(req.params.userId), String(req.params.saleId), id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!rows.length) return res.status(404).json({ error: "No such version." });
      res.json({ data: parseJsonCol(rows[0].list), id: rows[0].id, savedAt: rows[0].saved_at });
    }
  );
});

app.delete("/api/hitsales/lists/:userId/:saleId", (req, res) => {
  db.query(
    "DELETE FROM hit_sale_lists WHERE user_id = ? AND sale_id = ?",
    [String(req.params.userId), String(req.params.saleId)],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    }
  );
});

// Every user's list for one sale. Read by the daily sale mail, which sends
// each user the horses on THEIR list — the team-level read the client list
// and the review list already allow.
app.get("/api/hitsales/sale-lists/:saleId", (req, res) => {
  db.query(
    "SELECT user_id, list, updated_at FROM hit_sale_lists WHERE sale_id = ?",
    [String(req.params.saleId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ data: rows.map((r) => ({ userId: r.user_id, list: parseJsonCol(r.list), updatedAt: r.updated_at })) });
    }
  );
});

app.get("/api/hitsales/briefs/:userId", (req, res) => {
  db.query(
    "SELECT briefs, updated_at FROM hit_sale_briefs WHERE user_id = ?",
    [String(req.params.userId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const briefs = rows.length ? parseJsonCol(rows[0].briefs) : null;
      res.json({ data: Array.isArray(briefs) ? briefs : [], updatedAt: rows.length ? rows[0].updated_at : null });
    }
  );
});

app.put("/api/hitsales/briefs/:userId", express.json({ limit: "1mb" }), (req, res) => {
  const briefs = req.body && typeof req.body === "object" ? req.body.briefs : undefined;
  if (!Array.isArray(briefs)) return res.status(400).json({ error: "An array of briefs is required." });
  db.query(
    `INSERT INTO hit_sale_briefs (user_id, briefs) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE briefs = VALUES(briefs)`,
    [String(req.params.userId), JSON.stringify(briefs)],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    }
  );
});

// Every override on a sale, keyed by lot: read by the site with the
// catalogue and by the nightly build before it rates.
app.get("/api/hitsales/overrides/:saleId", (req, res) => {
  db.query(
    "SELECT lot, record, updated_by, updated_at FROM hit_sale_lot_overrides WHERE sale_id = ?",
    [String(req.params.saleId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const data = {};
      for (const r of rows) { const rec = parseJsonCol(r.record); if (rec) data[r.lot] = { ...rec, by: r.updated_by ?? rec.by ?? null, at: r.updated_at ?? rec.at ?? null }; }
      res.json({ data });
    }
  );
});

// One lot's override, laid over what is stored: fields given are set (null
// clears one), fields not given stand, links given replace the links. Done
// once, by anyone on the team, it holds for everyone until changed again.
app.put("/api/hitsales/overrides/:saleId/:lot", express.json({ limit: "256kb" }), async (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const saleId = String(req.params.saleId);
  const lot = String(req.params.lot).slice(0, 32);
  const by = body.by ? String(body.by).slice(0, 64) : null;
  try {
    const { mergeLotOverride } = await import("./hitsales/lotOverrides.mjs");
    const rows = await new Promise((resolve, reject) => db.query("SELECT record FROM hit_sale_lot_overrides WHERE sale_id = ? AND lot = ?", [saleId, lot], (e, r) => (e ? reject(e) : resolve(r))));
    const stored = rows.length ? parseJsonCol(rows[0].record) : null;
    const merged = mergeLotOverride(stored, body, { by });
    if (!merged) {
      await new Promise((resolve, reject) => db.query("DELETE FROM hit_sale_lot_overrides WHERE sale_id = ? AND lot = ?", [saleId, lot], (e) => (e ? reject(e) : resolve())));
      return res.json({ ok: true, data: null });
    }
    await new Promise((resolve, reject) => db.query(
      `INSERT INTO hit_sale_lot_overrides (sale_id, lot, record, updated_by) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE record = VALUES(record), updated_by = VALUES(updated_by)`,
      [saleId, lot, JSON.stringify(merged), by], (e) => (e ? reject(e) : resolve())));
    res.json({ ok: true, data: merged });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/hitsales/categories/:userId", (req, res) => {
  db.query(
    "SELECT categories, updated_at FROM hit_sale_categories WHERE user_id = ?",
    [String(req.params.userId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const categories = rows.length ? parseJsonCol(rows[0].categories) : null;
      res.json({ data: Array.isArray(categories) ? categories : [], updatedAt: rows.length ? rows[0].updated_at : null });
    }
  );
});

app.put("/api/hitsales/categories/:userId", express.json({ limit: "256kb" }), (req, res) => {
  const categories = req.body && typeof req.body === "object" ? req.body.categories : undefined;
  if (!Array.isArray(categories)) return res.status(400).json({ error: "An array of categories is required." });
  db.query(
    `INSERT INTO hit_sale_categories (user_id, categories) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE categories = VALUES(categories)`,
    [String(req.params.userId), JSON.stringify(categories)],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    }
  );
});

app.get("/api/hitsales/filters/:userId", (req, res) => {
  db.query(
    "SELECT filters, updated_at FROM hit_sale_filters WHERE user_id = ?",
    [String(req.params.userId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const filters = rows.length ? parseJsonCol(rows[0].filters) : null;
      res.json({ data: Array.isArray(filters) ? filters : [], updatedAt: rows.length ? rows[0].updated_at : null });
    }
  );
});

app.put("/api/hitsales/filters/:userId", express.json({ limit: "256kb" }), (req, res) => {
  const filters = req.body && typeof req.body === "object" ? req.body.filters : undefined;
  if (!Array.isArray(filters)) return res.status(400).json({ error: "An array of saved filters is required." });
  db.query(
    `INSERT INTO hit_sale_filters (user_id, filters) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE filters = VALUES(filters)`,
    [String(req.params.userId), JSON.stringify(filters)],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    }
  );
});

// Each user's columns on the catalogue table (the site's columnPrefs.js): one
// set a user, so the order and favourites follow them to any machine.
app.get("/api/hitsales/columns/:userId", (req, res) => {
  db.query(
    "SELECT prefs, updated_at FROM hit_sale_columns WHERE user_id = ?",
    [String(req.params.userId)],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const prefs = rows.length ? parseJsonCol(rows[0].prefs) : null;
      res.json({ data: prefs && typeof prefs === "object" && !Array.isArray(prefs) ? prefs : null, updatedAt: rows.length ? rows[0].updated_at : null });
    }
  );
});

app.put("/api/hitsales/columns/:userId", express.json({ limit: "64kb" }), (req, res) => {
  const prefs = req.body && typeof req.body === "object" ? req.body.prefs : undefined;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return res.status(400).json({ error: "An object of column choices is required." });
  db.query(
    `INSERT INTO hit_sale_columns (user_id, prefs) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE prefs = VALUES(prefs)`,
    [String(req.params.userId), JSON.stringify(prefs)],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ ok: true });
    }
  );
});

/**
 * A lot's catalogue pedigree page, from the sale house, to be shown rather
 * than saved: Tattersalls sends its pages as attachments and neither house
 * sends CORS headers (hitsales/pedigreeRelay.mjs). Only the catalogue pages
 * themselves are relayed: `?url=` must be one of them.
 */
const loadPedigreeRelay = () => import("./hitsales/pedigreeRelay.mjs");
let pedigreeRelay = null;
app.get("/api/hitsales/pedigree", async (req, res) => {
  const mod = await loadPedigreeRelay();
  const url = mod.pedigreeUrl(req.query.url);
  if (!url) return res.status(400).json({ error: mod.REFUSED });
  pedigreeRelay ??= mod.createRelay();
  try {
    const page = await pedigreeRelay(url);
    res.set(mod.inlineHeaders(url));
    return res.send(page.body);
  } catch (err) {
    console.error("[hitsales] pedigree page not relayed:", url.href, err.message);
    return res.status(err.status === 404 ? 404 : 502).json({ error: err.message });
  }
});


// Minimal iCalendar (ICS) meeting request
function buildICSInvite({
  title,
  description = "",
  location = "",
  startUtc,   // "20251224T150000Z"
  endUtc,     // "20251224T153000Z"
  organizerEmail,
  attendeeEmail,
  attendeeName = "Attendee",
}) {
  const uid = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
  const dtstamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

  // Escape commas/semicolons/newlines for ICS
  const esc = (s) =>
    String(s || "")
      .replace(/\\/g, "\\\\")
      .replace(/\n/g, "\\n")
      .replace(/,/g, "\\,")
      .replace(/;/g, "\\;");

  return [
    "BEGIN:VCALENDAR",
    "PRODID:-//Blandford Bloodstock//Calendar Invite//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART:${startUtc}`,
    `DTEND:${endUtc}`,
    `SUMMARY:${esc(title)}`,
    `DESCRIPTION:${esc(description)}`,
    `LOCATION:${esc(location)}`,
    `ORGANIZER;CN=${esc("Blandford Bloodstock")}:MAILTO:${organizerEmail}`,
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=${esc(attendeeName)}:MAILTO:${attendeeEmail}`,
    "TRANSP:OPAQUE",
    "STATUS:CONFIRMED",
    "SEQUENCE:0",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

// ---------- Calendar "Add to" link builders ----------
function buildGoogleCalendarLink({ title, description, location, startUtc, endUtc }) {
  // startUtc/endUtc example: "20251224T150000Z"
  const dates = `${startUtc}/${endUtc}`;
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title || "",
    details: description || "",
    location: location || "",
    dates,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function buildOutlookCalendarLink({ title, description, location, startUtc, endUtc }) {
  // Convert "20251224T150000Z" -> "2025-12-24T15:00:00Z"
  const toIso = (s) =>
    `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;

  const params = new URLSearchParams({
    path: "/calendar/action/compose",
    rru: "addevent",
    subject: title || "",
    body: description || "",
    location: location || "",
    startdt: toIso(startUtc),
    enddt: toIso(endUtc),
  });

  return `https://outlook.office.com/calendar/0/deeplink/compose?${params.toString()}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  }[m]));
}


// Convert "YYYY-MM-DDTHH:mm" + timezone offset if you prefer.
// Easiest: send UTC from frontend. If not, convert here carefully.
function toUtcIcsStamp(date) {
  // date: JS Date
  const pad = (n) => String(n).padStart(2, "0");
  return (
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    "T" +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z"
  );
}

const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 465,
  secure: true, // SSL
  auth: {
    user: GMAIL_USER,
    pass: GMAIL_PASS,
  },
});

transporter.verify((err, success) => {
  if (err) {
    console.error("[mailer] ❌ SMTP verification failed:", err);
  } else {
    console.log("[mailer] ✅ SMTP server is ready to send emails");
  }
});




// =======================================================
// TIMEFORM GLOBAL SPORTS API — HORSE SALES HISTORY
// Railway variable: SPORTS_API (never sent to the browser).
// GET /api/horse-sales?horseCode=519196
// GET /api/horse-sales?horseCode=000000519196
// Each request returns the historical sale appearances available from Timeform.
// =======================================================
const horseSalesCache = new Map();
const HORSE_SALES_TTL_MS = 6 * 60 * 60 * 1000;
const HORSE_SALES_MAX_PAGES = 25;
const HORSE_SALES_API_ORIGIN = 'https://www.globalsportsapi.com';

// Uses the existing Node https import: no additional npm dependency.
function requestTimeformSalesPage(url, apiKey) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    // Never follow arbitrary hosts supplied by an upstream nextLink.
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.globalsportsapi.com' ||
        !parsed.pathname.startsWith('/ODATAv1/HorseRacing/')) {
      return reject(new Error('Timeform returned an unexpected pagination URL'));
    }
    const request = https.get(parsed, {
      headers: {
        Accept: 'application/json',
        gsaappkey: apiKey,
      },
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 8 * 1024 * 1024) {
          request.destroy(new Error('Timeform sales response exceeds size limit'));
        }
      });
      response.on('end', () => {
        const status = response.statusCode || 502;
        if (status < 200 || status >= 300) {
          const error = new Error(`Timeform returned HTTP ${status}`);
          error.upstreamStatus = status;
          return reject(error);
        }
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(new Error('Timeform returned invalid JSON'));
        }
      });
    });
    request.setTimeout(20000, () => request.destroy(new Error('Timeform sales request timed out')));
    request.on('error', reject);
  });
}

app.get('/api/horse-sales', async (req, res) => {
  const rawCode = String(req.query.horseCode ?? '').trim();
  if (!/^\d{1,12}$/.test(rawCode)) {
    return res.status(400).json({ error: 'horseCode must be between 1 and 12 digits' });
  }
  const horseCode = rawCode.padStart(12, '0');
  const apiKey = String(process.env.SPORTS_API || '').trim();
  if (!apiKey) {
    console.error('[horse-sales] SPORTS_API environment variable is missing');
    return res.status(503).json({ error: 'Horse sales service is not configured' });
  }

  const now = Date.now();
  const cached = horseSalesCache.get(horseCode);
  if (cached && now - cached.at < HORSE_SALES_TTL_MS) {
    res.set('Cache-Control', 'private, max-age=300');
    return res.json({ ...cached.data, cached: true });
  }

  // Construct the OData filter server-side; validated digits cannot inject OData.
  const firstUrl = new URL('/ODATAv1/HorseRacing/horseSales', HORSE_SALES_API_ORIGIN);
  firstUrl.searchParams.set('$filter', `horseCode eq '${horseCode}'`);
  firstUrl.searchParams.set('$orderby', 'saleDate desc');
  firstUrl.searchParams.set('$top', '100');

  try {
    const sales = [];
    const visited = new Set();
    let nextUrl = firstUrl.href;
    let pages = 0;
    while (nextUrl) {
      if (pages >= HORSE_SALES_MAX_PAGES || visited.has(nextUrl)) {
        throw new Error('Timeform sales pagination did not complete');
      }
      visited.add(nextUrl);
      pages += 1;
      const result = await requestTimeformSalesPage(nextUrl, apiKey);
      if (!Array.isArray(result?.value)) {
        throw new Error('Unexpected Timeform sales response shape');
      }
      sales.push(...result.value.filter((r) => String(r?.horseCode || '').padStart(12, '0') === horseCode));
      const next = result['@odata.nextLink'];
      nextUrl = next ? new URL(next, nextUrl).href : null;
    }

    // Guard against repeated records when OData pages overlap.
    const unique = [...new Map(sales.map((r) => [
      `${r.horseCode}|${r.saleId}|${r.saleDate}|${r.horseSaleTypeId}`,
      r,
    ])).values()].sort((a, b) => String(b.saleDate || '').localeCompare(String(a.saleDate || '')));

    const payload = {
      horseCode,
      horseName: unique[0]?.horseName || null,
      count: unique.length,
      sales: unique,
      source: 'Timeform Global Sports API',
      fetchedAt: new Date().toISOString(),
    };
    // Small bounded in-process cache, no database changes required.
    if (horseSalesCache.size > 500) horseSalesCache.clear();
    horseSalesCache.set(horseCode, { at: now, data: payload });
    res.set('Cache-Control', 'private, max-age=300');
    return res.json(payload);
  } catch (err) {
    console.error('[horse-sales] upstream lookup failed:', {
      horseCode, error: err.message, status: err.upstreamStatus || null,
    });
    const status = err.upstreamStatus === 401 || err.upstreamStatus === 403 ? 502 : 502;
    return res.status(status).json({ error: 'Unable to retrieve Timeform horse sales', detail: err.message });
  }
});

// =======================================================
// Timeform horse name search (results/timeformFind.mjs): identity, trainer and owner by name prefix and foaling
// year, through SPORTS_API. Read-only, cached and rate limited.
// GET /api/timeform/find-horses?prefix=AB&year=2019
// =======================================================
let timeformFindHandler = null;
app.get('/api/timeform/find-horses', async (req, res) => {
  try {
    if (!timeformFindHandler) {
      const { createFindHorses } = await import('./results/timeformFind.mjs');
      timeformFindHandler = createFindHorses();
    }
    return timeformFindHandler(req, res);
  } catch (err) {
    console.error('[timeform find-horses] failed to load:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// =======================================================
// ML FUTURE OUTLOOK PREDICTIONS
// Proxies live CatBoost predictions from the separate Railway
// FastAPI service so the React frontend only talks to this API.
// GET /api/predictions/horse?horseName=SPEECHMAN
// =======================================================
const ML_SERVICE_URL = String(
  process.env.ML_SERVICE_URL ||
  'https://horse-prediction-service-production.up.railway.app'
).replace(/\/+$/, '');

const ML_REQUEST_TIMEOUT_MS = Math.max(
  5000,
  Number(process.env.ML_REQUEST_TIMEOUT_MS) || 120000
);

/**
 * Small dependency-free JSON GET helper for the ML service.
 * Using Node's built-in https module avoids adding axios/node-fetch to this
 * already-large backend just for one internal proxy call.
 */
const getPredictionJson = (url, timeoutMs = ML_REQUEST_TIMEOUT_MS) =>
  new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'HorseRacesBackend/1.0',
        },
      },
      (response) => {
        let raw = '';

        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          raw += chunk;
        });

        response.on('end', () => {
          let body = null;
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch (parseError) {
            const err = new Error(
              `Prediction service returned non-JSON response (HTTP ${response.statusCode || 502})`
            );
            err.statusCode = 502;
            err.responseBody = raw.slice(0, 500);
            return reject(err);
          }

          const statusCode = Number(response.statusCode) || 502;
          if (statusCode < 200 || statusCode >= 300) {
            const err = new Error(
              body?.detail || body?.error || `Prediction service returned HTTP ${statusCode}`
            );
            err.statusCode = statusCode;
            err.responseBody = body;
            return reject(err);
          }

          resolve(body);
        });
      }
    );

    request.setTimeout(timeoutMs, () => {
      request.destroy(
        new Error(`Prediction service timed out after ${timeoutMs}ms`)
      );
    });

    request.on('error', reject);
  });

app.get('/api/predictions/horse', async (req, res) => {
  const horseName = String(req.query.horseName || '').trim();

  if (!horseName) {
    return res.status(400).json({
      error: 'horseName parameter is required',
    });
  }

  // Keep absurdly long input out of logs/URLs while allowing normal horse names.
  if (horseName.length > 160) {
    return res.status(400).json({
      error: 'horseName is too long',
    });
  }

  const predictionUrl = `${ML_SERVICE_URL}/predict/${encodeURIComponent(horseName)}`;

  try {
    const prediction = await getPredictionJson(predictionUrl);

    // Predictions are generated live from the horse's current history.
    res.set('Cache-Control', 'no-store');
    return res.status(200).json(prediction);
  } catch (error) {
    const upstreamStatus = Number(error?.statusCode);

    console.error('[ML] Prediction request failed:', {
      horseName,
      message: error?.message,
      upstreamStatus: Number.isFinite(upstreamStatus) ? upstreamStatus : null,
    });

    // Preserve useful 4xx responses from FastAPI (horse missing, insufficient
    // history, etc.). Convert upstream/internal failures into a gateway error.
    if (Number.isFinite(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus < 500) {
      return res.status(upstreamStatus).json(
        error?.responseBody && typeof error.responseBody === 'object'
          ? error.responseBody
          : { error: error?.message || 'Prediction request failed' }
      );
    }

    return res.status(502).json({
      error: 'Unable to retrieve horse prediction',
      detail: error?.message || 'Prediction service unavailable',
    });
  }
});

// GET: Fetch all predicted timeform ratings
app.get('/api/predicted_timeform', (req, res) => {
  const sql = `
    SELECT 
      horseName, 
      DATE_FORMAT(meetingDate, '%Y-%m-%d') AS meetingDate,
      Predicted_timefigure 
    FROM predicted_timeform 
    ORDER BY meetingDate DESC
  `;

  console.log('[API] GET /api/predicted_timeform → running SQL:', sql);

  db.query(sql, (err, results) => {
    if (err) {
      console.error('[ERROR] fetching predicted_timeform:', err);
      return res.status(500).json({ error: 'Database query failed' });
    }

    console.log(`[✅ SUCCESS] Rows fetched from predicted_timeform: ${results.length}`);
    console.table(results.slice(0, 5));
    res.json(results);
  });
});


// GET: Fetch all review horses
app.get('/api/review_horses', (req, res) => {
  const userId = (req.query.user || '').trim();

  // If no userId, fall back to all rows (or block — your choice)
  const sql = userId
    ? `
      SELECT *
      FROM review_horses
      WHERE JSON_SEARCH(reviewStatus, 'one', ?) IS NULL
      ORDER BY id DESC;
    `
    : `SELECT * FROM review_horses ORDER BY id DESC;`;

  const params = userId ? [userId] : [];

  db.query(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ error: 'Database query failed' });
    res.json(rows);
  });
});





function required(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || body[f] === "") return f;
  }
  return null;
}


// DELETE /api/notify_horses/by-keys
// Body: { user_id, rec_date, rec_time, track, horse, race }
app.delete("/api/notify_horses/by-keys", (req, res) => {
  const need = required(req.body, ["user_id", "rec_date", "rec_time", "track", "horse", "race"]);
  if (need) return res.status(400).json({ message: `Missing field: ${need}` });

  const { user_id, rec_date, rec_time, track, horse, race } = req.body;
  const sql = `
    DELETE FROM notify_horses
    WHERE user_id = ? AND rec_date = ? AND rec_time = ? AND track = ? AND horse = ? AND race = ?
  `;
  db.query(sql, [user_id, rec_date, rec_time, track, horse, race], (err, r) => {
    if (err) {
      console.error("DELETE /api/notify_horses/by-keys error:", err);
      return res.status(500).json({ message: "Internal server error" });
    }
    return res.status(200).json({ ok: true, affectedRows: r.affectedRows });
  });
});


app.get('/api/sire_age_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_age_reports for sire:", sire);
 
  const query = `
    SELECT * 
    FROM sire_age_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_age_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


/**
 * "From this date onwards", for the race feeds the dashboard reads.
 *
 * The dashboard's notification panel pulls six tables whole and then keeps
 * only the rows dated today or later. FranceRaceRecords alone is 30,259 rows
 * and 26 MB of JSON for the 197 rows it can use; ClosingEntries and
 * DeclarationsTracking stopped updating in 2025, so every one of their 2,247
 * rows is discarded after being downloaded and parsed.
 *
 * ?from=YYYY-MM-DD moves that filter into the query. It is opt-in: the France
 * and Closing pages read the same routes for their history and must keep
 * getting all of it, so an absent or malformed `from` changes nothing.
 *
 * Two date shapes are in these columns and both have to be read. Most rows
 * carry the scraped English form, "Tuesday 8  September 2026", double space
 * and all; RacesAndEntries also holds 1,265 rows written as "2026-09-08".
 * A row whose date parses as neither is KEPT -- the client's own parser is
 * more forgiving than MySQL's, and a filter should not silently drop rows it
 * cannot read.
 */
const raceDateExpr = (column) => {
  const col = `\`${column}\``;
  return `COALESCE(STR_TO_DATE(REPLACE(${col}, '  ', ' '), '%W %e %M %Y'), STR_TO_DATE(${col}, '%Y-%m-%d'))`;
};

const fromDateCondition = (req, column) => {
  const from = String(req.query.from || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return null;
  const expr = raceDateExpr(column);
  return { sql: `(${expr} IS NULL OR ${expr} >= ?)`, params: [from] };
};

/** Assemble a SELECT with however many of the conditions actually applied. */
const whereOf = (conditions) => {
  const live = conditions.filter(Boolean);
  return {
    sql: live.length ? ` WHERE ${live.map((c) => c.sql).join(' AND ')}` : '',
    params: live.flatMap((c) => c.params),
  };
};

/**
 * Is each of the Tracker's feeds actually being fed?
 *
 * Six tables sit behind the entries tab and four of them stopped updating in
 * 2025. Nobody noticed for a year, and the reason nobody noticed is in
 * `Tracker.jsx`: rows older than sixty days are dropped on the way in, so a
 * feed that dies does not produce an error or an empty table on screen. It
 * produces slightly fewer runners than yesterday, and then slightly fewer
 * again, until one day the tab is thin and nobody can say when it started.
 *
 * This is the answer to that. One row per feed, saying how many rows it holds,
 * what the newest race date in it is, and how many of those races have not yet
 * been run. A feed whose newest date is in the past is `stale` and is named as
 * such — a dashboard that cannot tell you its own data is a year old is worse
 * than no dashboard.
 *
 * `unreadable` is its own state rather than folded into `stale`. These columns
 * carry two date shapes and a third would parse as neither; that is a scraper
 * that has changed its output, which is a different problem from a scraper
 * that has stopped, and it wants a different fix.
 */
const TRACKER_FEEDS = [
  { table: 'RacesAndEntries', dateColumn: 'FixtureDate', label: 'Racecards and entries' },
  { table: 'EntriesTracking', dateColumn: 'Date', label: 'Entries tracking' },
  { table: 'DeclarationsTracking', dateColumn: 'Date', label: 'Declarations tracking' },
  { table: 'ClosingEntries', dateColumn: 'date', label: 'Early closing entries' },
  { table: 'FranceRaceRecords', dateColumn: 'Date', label: 'France' },
  // The one feed here with a real DATE column rather than the scraped English
  // text the rest carry, so it is read directly. Running it through
  // `raceDateExpr` would ask MySQL to render a date as a string and parse it
  // back as "%W %e %M %Y", which fails, and a feed reporting `unreadable`
  // because of how the health check asked would be worse than no check.
  { table: 'tracker_entries', dateColumn: 'Date', label: 'Tracked horses (At The Races)', realDate: true },
  // No Ireland. `IrelandRaceRecords` is empty and the Tracker has stopped
  // reading it: the morning pipeline folds Irish runners into the racecards
  // before loading, so they arrive inside `RacesAndEntries`. Reporting the
  // health of a table nobody reads would put a permanent amber dot on a strip
  // whose whole value is that a dot means something.
];

app.get('/api/feeds/health', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  const check = async (feed) => {
    const expr = feed.realDate ? `\`${feed.dateColumn}\`` : raceDateExpr(feed.dateColumn);
    try {
      const rows = await runQuery(
        `SELECT /*+ MAX_EXECUTION_TIME(8000) */
                COUNT(*) AS rows_held,
                SUM(${expr} IS NULL) AS unreadable,
                MIN(${expr}) AS earliest,
                MAX(${expr}) AS latest,
                SUM(${expr} >= ?) AS forward
           FROM \`${feed.table}\``,
        [today],
      );
      const r = rows?.[0] ?? {};
      const held = Number(r.rows_held ?? 0);
      const unreadable = Number(r.unreadable ?? 0);
      const iso = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);
      const latest = iso(r.latest);
      // Whole days, from the dates alone: an hours-based difference would make
      // "today" read as one day stale for most of the morning.
      const ageDays = latest
        ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${latest}T00:00:00Z`)) / 86400000)
        : null;
      let state = 'live';
      if (!held) state = 'empty';
      else if (unreadable === held) state = 'unreadable';
      else if (ageDays === null) state = 'unreadable';
      else if (ageDays > 0) state = 'stale';
      return {
        ...feed,
        rows: held,
        unreadableDates: unreadable,
        earliest: iso(r.earliest),
        latest,
        forward: Number(r.forward ?? 0),
        ageDays,
        state,
      };
    } catch (err) {
      // A table that is not there at all is a real answer about the feed, not
      // a reason to fail the whole report.
      return { ...feed, state: 'missing', error: err.message, rows: 0, forward: 0 };
    }
  };

  // Sequentially: six full scans at once against a pool of ten is how a
  // health check becomes the thing that needs checking.
  const feeds = [];
  for (const feed of TRACKER_FEEDS) feeds.push(await check(feed));

  res.json({
    checkedAt: new Date().toISOString(),
    today,
    feeds,
    live: feeds.filter((f) => f.state === 'live').length,
    ailing: feeds.filter((f) => f.state !== 'live').map((f) => f.table),
  });
});

app.get('/api/ClosingEntries', (req, res) => {
  const where = whereOf([fromDateCondition(req, 'date')]);
  const query = `SELECT * FROM ClosingEntries${where.sql}`;

  db.query(query, where.params, (err, results) => {
    if (err) {
      console.error("Error fetching ClosingEntries:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});

// ---------------------------------------------------------------------------
// Tracker entries, from At The Races.
//
// The Tracker's Entries tab draws six feeds and on 21 September 2026 three of
// them were dead -- ClosingEntries, DeclarationsTracking and EntriesTracking
// held 2,250 rows between them and not one parseable date -- while the one
// that lives, RacesAndEntries, carried 760 forward rows at three Irish tracks
// and no British meeting at all. A tracked horse declared at Beverley showed
// nothing.
//
// So scrapper_pipeline/atr_tracker_entries.py (daily-horse-scraper) asks each
// tracked horse's own At The Races page instead, and writes what it finds
// here: `tracker_entries`, one row per horse per coming race in the column
// names the Tracker's processEntries already reads, and `tracker_horses`, one
// row per horse saying where it was found and why a horse that was not could
// not be. The tables are created here as well as there so this route answers
// with an empty list before the job's first run rather than a 500.
// ---------------------------------------------------------------------------
db.query(
  `CREATE TABLE IF NOT EXISTS tracker_entries (
    id INT AUTO_INCREMENT PRIMARY KEY,
    horseKey VARCHAR(160) NOT NULL,
    Horse VARCHAR(160) NOT NULL,
    Date DATE NOT NULL,
    RaceTime VARCHAR(8),
    Track VARCHAR(120),
    RaceTitle VARCHAR(320),
    Distance VARCHAR(40),
    Going VARCHAR(40),
    RaceURL VARCHAR(400),
    atrHorseId VARCHAR(32),
    Source VARCHAR(32) NOT NULL DEFAULT 'At The Races',
    checkedAt DATETIME NOT NULL,
    UNIQUE KEY uniq_tracker_entry (horseKey, Date, RaceTime, Track),
    KEY idx_tracker_entry_date (Date),
    KEY idx_tracker_entry_horse (horseKey)
  )`,
  (err) => { if (err) console.error("tracker_entries table check failed:", err.message); }
);

db.query(
  `CREATE TABLE IF NOT EXISTS tracker_horses (
    horseKey VARCHAR(160) NOT NULL PRIMARY KEY,
    Horse VARCHAR(160) NOT NULL,
    atrHorseId VARCHAR(32),
    atrProfileUrl VARCHAR(400),
    atrCountry VARCHAR(8),
    trainer VARCHAR(160),
    sire VARCHAR(160),
    dam VARCHAR(160),
    formFigures VARCHAR(160),
    totalRuns INT,
    lastRunDate DATE,
    lastRunCourse VARCHAR(120),
    entriesCount INT NOT NULL DEFAULT 0,
    nextEntryDate DATE,
    matchState VARCHAR(24) NOT NULL,
    matchWhy VARCHAR(400),
    checkedAt DATETIME NOT NULL
  )`,
  (err) => { if (err) console.error("tracker_horses table check failed:", err.message); }
);

/**
 * GET /api/trackerEntries[?from=YYYY-MM-DD][&days=14]
 *
 * Today's and the coming days' entries for every tracked horse, and a row
 * per horse for the page to show where the figure came from. `from` defaults
 * to today, so a race already run is not served as an entry; `days` caps how
 * far ahead, and is left off for everything the job has found.
 */
app.get('/api/trackerEntries', (req, res) => {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '').trim())
    ? String(req.query.from).trim()
    : new Date().toISOString().slice(0, 10);
  const days = Number.parseInt(String(req.query.days || ''), 10);
  const conditions = ['Date >= ?'];
  const params = [from];
  if (Number.isFinite(days) && days > 0) {
    conditions.push('Date <= DATE_ADD(?, INTERVAL ? DAY)');
    params.push(from, days);
  }

  db.query(
    `SELECT Horse, horseKey, Date, RaceTime, Track, RaceTitle, Distance, Going, RaceURL, Source
     FROM tracker_entries
     WHERE ${conditions.join(' AND ')}
     ORDER BY Date, RaceTime, Horse`,
    params,
    (err, entries) => {
      if (err) {
        console.error("Error fetching tracker_entries:", err);
        return res.status(500).json({ error: "Database error" });
      }
      db.query(
        `SELECT horseKey, Horse, atrProfileUrl, atrCountry, trainer, formFigures, totalRuns,
                lastRunDate, lastRunCourse, entriesCount, nextEntryDate, matchState, matchWhy, checkedAt
         FROM tracker_horses
         ORDER BY Horse`,
        (horsesErr, horses) => {
          if (horsesErr) {
            console.error("Error fetching tracker_horses:", horsesErr);
            return res.status(500).json({ error: "Database error" });
          }
          const checked = horses.reduce(
            (latest, h) => (h.checkedAt && (!latest || h.checkedAt > latest) ? h.checkedAt : latest),
            null,
          );
          res.status(200).json({ data: entries, horses, from, updated: checked });
        },
      );
    },
  );
});

// ✅ Route to fetch all rows from hit_sales1
app.get('/api/hit_sales1', (req, res) => {
  const query = `SELECT * FROM hit_sales1`;

  db.query(query, (err, results) => {
    if (err) {
      console.error("❌ Error fetching hit_sales1:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


// ✅ Route to fetch all rows from billapex
app.get('/api/billapex', (req, res) => {
  const query = `SELECT * FROM billapex`;

  db.query(query, (err, results) => {
    if (err) {
      console.error("❌ Error fetching billapex:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});

app.get('/api/ahit_sales', (req, res) => {
  const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 20, 100));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

  const dataSql  = `SELECT * FROM ahit_sales LIMIT ? OFFSET ?`;
  const countSql = `SELECT COUNT(*) AS total FROM ahit_sales`;

  db.query(dataSql, [limit, offset], (err, results) => {
    if (err) {
      console.error("❌ Error fetching ahit_sales:", err);
      return res.status(500).json({ error: "Database error" });
    }

    db.query(countSql, (err2, countRows) => {
      if (err2) {
        console.error("❌ Error counting ahit_sales:", err2);
        // Fall back to data only if count fails
        return res.status(200).json({ data: results });
      }

      const total = countRows?.[0]?.total ?? 0;
      const nextOffset = offset + results.length;
      const hasMore = nextOffset < total;

      res.status(200).json({
        data: results,
        page: { limit, offset, total, hasMore, nextOffset }
      });
    });
  });
});


// =======================================================
// GET performance predictions by horseName (paginated)
// =======================================================
app.get('/api/performance_predictions/horse', (req, res) => {
  // Accept horseName as provided, but normalize spacing
  const horseName = (req.query.horseName || "").trim();

  if (!horseName) {
    return res.status(400).json({ error: "horseName parameter is required" });
  }

  const sql = `
    SELECT *
    FROM performance_predictions
    WHERE horseName = ?
  `;

  db.query(sql, [horseName], (err, results) => {
    if (err) {
      console.error("❌ Error fetching performance_predictions:", err);
      return res.status(500).json({ error: "Database error" });
    }

    // Return the full set of rows (even if it's just 1)
    return res.status(200).json({ data: results });
  });
});


// GET /api/tarrersalls_ahit
app.get('/api/tarrersalls_ahit', (req, res) => {
  const rawLimit  = req.query.limit;
  const rawOffset = req.query.offset;

  // If limit/offset are provided, use paged SQL; otherwise return all rows.
  const usePaging = rawLimit !== undefined || rawOffset !== undefined;

  if (usePaging) {
    const limit  = Math.max(1, Math.min(parseInt(rawLimit, 10) || 20, 100));
    const offset = Math.max(0, parseInt(rawOffset, 10) || 0);

    const dataSql  = "SELECT * FROM `tarrersalls_ahit` LIMIT ? OFFSET ?";
    const countSql = "SELECT COUNT(*) AS total FROM `tarrersalls_ahit`";

    db.query(dataSql, [limit, offset], (err, results) => {
      if (err) {
        console.error("❌ Error fetching tarrersalls_ahit:", err);
        return res.status(500).json({ error: "Database error" });
      }

      db.query(countSql, (err2, countRows) => {
        if (err2) {
          console.error("❌ Error counting tarrersalls_ahit:", err2);
          return res.status(200).json({ data: results });
        }

        const total = countRows?.[0]?.total ?? 0;
        const nextOffset = offset + results.length;
        const hasMore = nextOffset < total;

        res.status(200).json({
          data: results,
          page: { limit, offset, total, hasMore, nextOffset }
        });
      });
    });
    return;
  }

  // NO PAGING: return all rows
  const allSql = "SELECT * FROM `tarrersalls_ahit`";
  db.query(allSql, (err, results) => {
    if (err) {
      console.error("❌ Error fetching tarrersalls_ahit (all):", err);
      return res.status(500).json({ error: "Database error" });
    }
    // include a simple page metadata for consistency (everything visible client-side)
    res.status(200).json({
      data: results,
      page: { total: results.length, limit: results.length, offset: 0, hasMore: false, nextOffset: results.length }
    });
  });
});


// ================================
// sectionsparsed - ATR sectional data
// ================================

// Clean horse name same way as Python upload script
const cleanHorseName = (name = "") => {
  return String(name)
    .toUpperCase()
    .trim()
    .replace(/\s*\([A-Z]+\)\s*$/g, "")   // remove (IRE), (FR), etc.
    .replace(/[^A-Z0-9\s]/g, "")         // remove special characters
    .replace(/\s+/g, "_")                // spaces to underscores
    .toLowerCase()
    .trim();
};


app.get("/api/sectionsparsed/horse/:horseName", (req, res) => {
  const rawHorseName = req.params.horseName;
  const cleanedHorseName = cleanHorseName(rawHorseName);

  const query = `
    SELECT 
      date,
      race_time,
      course,
      race_name,
      distance,
      going,
      race_class,
      race_n_runners,
      horse_name,
      age,
      sex,
      finishing_position,
      jockey,
      trainer,
      weight,
      sp,
      timeform_rating,
      tfig,
      official_rating,
      race_id,

      stride_length_m,
      stride_rank,
      rtv_zero_to_20mph_seconds,
      rtv_zero_to_20mph_rank,
      rtv_top_speed_mph,
      rtv_top_speed_rank,
      rtv_finishing_speed_pct,
      rtv_finishing_speed_rank,

      atr_sect_early_mph,
      atr_sect_mid_mph,
      atr_sect_late_mph,
      atr_top_speed_mph,
      atr_final_speed_mph,
      atr_accel_seconds_to_30mph,
      atr_efficiency_grade,
      atr_finish_pct,

      flags,
      weighted_upgrade_lbs,
      max_confidence,
      section,
      section_time,
      rank_in_section,
      gap_to_leader
    FROM sectionsparsed
    WHERE horse_name = ?
    ORDER BY date DESC, race_time DESC, race_name ASC, section ASC
  `;

  db.query(query, [cleanedHorseName], (err, results) => {
    if (err) {
      console.error("Error fetching sectionsparsed by horse:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({
      searched: rawHorseName,
      cleaned: cleanedHorseName,
      count: results.length,
      data: results,
    });
  });
});


app.get("/api/sectionsparsed/race/:raceName", (req, res) => {
  const raceName = req.params.raceName;

  const query = `
    SELECT 
      date,
      race_time,
      course,
      race_name,
      distance,
      going,
      race_class,
      race_n_runners,
      horse_name,
      age,
      sex,
      finishing_position,
      jockey,
      trainer,
      weight,
      sp,
      timeform_rating,
      tfig,
      official_rating,

      stride_length_m,
      stride_rank,
      rtv_zero_to_20mph_seconds,
      rtv_zero_to_20mph_rank,
      rtv_top_speed_mph,
      rtv_top_speed_rank,
      rtv_finishing_speed_pct,
      rtv_finishing_speed_rank,

      atr_sect_early_mph,
      atr_sect_mid_mph,
      atr_sect_late_mph,
      atr_top_speed_mph,
      atr_final_speed_mph,
      atr_accel_seconds_to_30mph,
      atr_efficiency_grade,
      atr_finish_pct,

      flags,
      weighted_upgrade_lbs,
      max_confidence,
      section,
      section_time,
      rank_in_section,
      gap_to_leader
    FROM sectionsparsed
    WHERE LOWER(TRIM(race_name)) = LOWER(TRIM(?))
    ORDER BY horse_name ASC, section ASC
  `;

  db.query(query, [raceName], (err, results) => {
    if (err) {
      console.error("Error fetching sectionsparsed by race:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({
      searched: raceName,
      count: results.length,
      data: results,
    });
  });
});

// PATCH /api/tarrersalls_ahit/:id/star
app.patch('/api/tarrersalls_ahit/:id/star', (req, res) => {
  const rawParam = req.params.id;
  if (!rawParam) {
    return res.status(400).json({ error: "Missing horse name" });
  }

  const horseName = decodeURIComponent(rawParam);
  console.log("🔁 Toggling Star for horse:", JSON.stringify(horseName));

  // Toggle Star: if 1 -> 0, else -> 1
  const toggleSql = `
    UPDATE \`tarrersalls_ahit\`
    SET \`Star\` = CASE WHEN \`Star\` = 1 THEN 0 ELSE 1 END
    WHERE TRIM(\`Horse\`) = TRIM(?);
  `;

  db.query(toggleSql, [horseName], (err, result) => {
    if (err) {
      console.error("❌ Error toggling Star:", err);
      return res.status(500).json({ error: "Database error" });
    }

    console.log("   ➜ affectedRows:", result.affectedRows);

    if (result.affectedRows === 0) {
      // Debug: see what similar horses exist
      const debugSql = "SELECT `Horse` FROM `tarrersalls_ahit` WHERE `Horse` LIKE CONCAT('%', ?, '%') LIMIT 5";
      db.query(debugSql, [horseName.replace(/\s*\(.*\)\s*$/, "")], (dbgErr, dbgRows) => {
        if (dbgErr) {
          console.error("❌ Debug query error:", dbgErr);
        } else {
          console.log("   ⚠️ No exact match. Nearby Horse values:", dbgRows);
        }
        return res.status(404).json({ error: "Horse not found for this name" });
      });
      return;
    }

    // Fetch the updated row
    const fetchSql = "SELECT * FROM `tarrersalls_ahit` WHERE TRIM(`Horse`) = TRIM(?) LIMIT 1";
    db.query(fetchSql, [horseName], (err2, rows) => {
      if (err2) {
        console.error("❌ Error fetching updated row:", err2);
        return res.status(500).json({ error: "Database error" });
      }

      const row = rows[0];
      console.log("   ✅ Star toggled. New Star value:", row?.Star);

      return res.status(200).json({
        message: "Star toggled successfully",
        data: row,
      });
    });
  });
});



// ============================
// Foal Sale API (all tables)
// ============================

// Map sheet names → actual MySQL table names
// Adjust if your sheet/table names differ
const FOALSALE_TABLES = {
  Dashboard:       'foalSale_Dashboard',
  Pedigree:        'foalSale_Pedigree',
  StallionStats:   'foalSale_StallionStats',
  Sales:           'foalSale_Sales',
  StudFeeAnalysis: 'foalSale_StudFeeAnalysis',
};

// Case-insensitive resolver for :sheet param
function resolveFoalSaleTable(sheetParam) {
  if (!sheetParam) return null;

  const key = Object.keys(FOALSALE_TABLES).find(
    (k) => k.toLowerCase() === String(sheetParam).toLowerCase()
  );

  return key ? FOALSALE_TABLES[key] : null;
}

// --------------------------------------------------------
// GET /api/foalSale/:sheet
// Example:
//   /api/foalSale/Dashboard
//   /api/foalSale/Sales?limit=50&offset=100
// --------------------------------------------------------
app.get('/api/foalSale/:sheet', (req, res) => {
  const sheetParam = req.params.sheet;
  const tableName  = resolveFoalSaleTable(sheetParam);

  if (!tableName) {
    return res.status(400).json({ error: `Unknown foalSale sheet: ${sheetParam}` });
  }

  const rawLimit  = req.query.limit;
  const rawOffset = req.query.offset;

  const usePaging = rawLimit !== undefined || rawOffset !== undefined;

  if (usePaging) {
    const limit  = Math.max(1, Math.min(parseInt(rawLimit, 10) || 20, 100));
    const offset = Math.max(0, parseInt(rawOffset, 10) || 0);

    const dataSql  = `SELECT * FROM \`${tableName}\` LIMIT ? OFFSET ?`;
    const countSql = `SELECT COUNT(*) AS total FROM \`${tableName}\``;

    db.query(dataSql, [limit, offset], (err, results) => {
      if (err) {
        console.error(`❌ Error fetching ${tableName}:`, err);
        return res.status(500).json({ error: "Database error" });
      }

      db.query(countSql, (err2, countRows) => {
        if (err2) {
          console.error(`❌ Error counting ${tableName}:`, err2);
          // Return data even if count fails
          return res.status(200).json({ data: results });
        }

        const total      = countRows?.[0]?.total ?? 0;
        const nextOffset = offset + results.length;
        const hasMore    = nextOffset < total;

        res.status(200).json({
          data: results,
          page: { limit, offset, total, hasMore, nextOffset }
        });
      });
    });

    return;
  }

  // NO PAGING: return all rows
  const allSql = `SELECT * FROM \`${tableName}\``;
  db.query(allSql, (err, results) => {
    if (err) {
      console.error(`❌ Error fetching ${tableName} (all):`, err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({
      data: results,
      page: {
        total: results.length,
        limit: results.length,
        offset: 0,
        hasMore: false,
        nextOffset: results.length
      }
    });
  });
});

// --------------------------------------------------------
// PATCH /api/foalSale/:sheet/:horseName/star
//
// Behavior:
//  1) Fetch current Star from the triggering sheet's table
//  2) Toggle it (0 -> 1, 1 -> 0; NULL treated as 0)
//  3) Apply the SAME new Star value to ALL foalSale tables
//     where TRIM(Horse) matches
//  4) Return the updated row from the triggering table
//
// Example:
//   PATCH /api/foalSale/Sales/MY%20FOAL%20NAME/star
// --------------------------------------------------------
// PATCH /api/foalSale/:sheet/:sireName/star
//
// Behavior:
//  1) Fetch current Star from the triggering sheet's table, matching on Sire
//  2) Toggle it (0 -> 1, 1 -> 0; NULL treated as 0)
//  3) Apply the SAME new Star value to ALL foalSale tables
//     where TRIM(Sire) matches
//  4) Return the updated row from the triggering table
// --------------------------------------------------------
app.patch('/api/foalSale/:sheet/:sireName/star', (req, res) => {
  const sheetParam = req.params.sheet;
  const tableName  = resolveFoalSaleTable(sheetParam);

  if (!tableName) {
    return res.status(400).json({ error: `Unknown foalSale sheet: ${sheetParam}` });
  }

  const rawParam = req.params.sireName;
  if (!rawParam) {
    return res.status(400).json({ error: "Missing sire name" });
  }

  const sireName = decodeURIComponent(rawParam);
  console.log(`🔁 Global Star toggle for SIRE in ${tableName}:`, JSON.stringify(sireName));

  // 1) Fetch current Star from the triggering table (NOTE: Sire column)
  const fetchCurrentSql = `
    SELECT \`Star\`
    FROM \`${tableName}\`
    WHERE TRIM(\`Sire\`) = TRIM(?)
    LIMIT 1;
  `;

  db.query(fetchCurrentSql, [sireName], (err, rows) => {
    if (err) {
      console.error(`❌ Error fetching current Star from ${tableName}:`, err);
      return res.status(500).json({ error: "Database error" });
    }

    if (!rows || rows.length === 0) {
      console.log(`⚠️ Sire not found in ${tableName}:`, sireName);
      return res.status(404).json({ error: "Sire not found for this name in this sheet" });
    }

    const currentStar = rows[0].Star === 1 ? 1 : 0; // treat NULL as 0
    const newStar     = currentStar === 1 ? 0 : 1;

    console.log(`   Current Star: ${currentStar} → New Star: ${newStar}`);

    const tables       = Object.values(FOALSALE_TABLES);
    let pending        = tables.length;
    let totalAffected  = 0;
    let alreadySentErr = false;

    // 2) Apply newStar across ALL foalSale tables (matching on Sire)
    tables.forEach((tName) => {
      const updateSql = `
        UPDATE \`${tName}\`
        SET \`Star\` = ?
        WHERE TRIM(\`Sire\`) = TRIM(?);
      `;

      db.query(updateSql, [newStar, sireName], (uErr, result) => {
        if (alreadySentErr) return;

        if (uErr) {
          alreadySentErr = true;
          console.error(`❌ Error updating Star in ${tName}:`, uErr);
          return res.status(500).json({
            error: "Database error while updating Star across tables"
          });
        }

        totalAffected += result.affectedRows;
        pending -= 1;

        // When all updates are done…
        if (!alreadySentErr && pending === 0) {
          console.log(`   ✅ Global Star update done. Total affected rows across tables: ${totalAffected}`);

          if (totalAffected === 0) {
            return res.status(404).json({ error: "Sire not found in any foalSale table" });
          }

          // 3) Fetch updated row from the original table
          const fetchUpdatedSql = `
            SELECT *
            FROM \`${tableName}\`
            WHERE TRIM(\`Sire\`) = TRIM(?)
            LIMIT 1;
          `;
          db.query(fetchUpdatedSql, [sireName], (fErr, updatedRows) => {
            if (fErr) {
              console.error(`❌ Error fetching updated row from ${tableName}:`, fErr);
              return res.status(500).json({ error: "Database error" });
            }

            const row = updatedRows && updatedRows[0] ? updatedRows[0] : null;
            console.log("   ✅ Star toggled globally. New Star value in base sheet:", row?.Star);

            return res.status(200).json({
              message: "Star toggled globally across foalSale tables",
              data: row,
            });
          });
        }
      });
    });
  });
});





app.get('/api/FranceRaceRecords', (req, res) => {
  const where = whereOf([fromDateCondition(req, 'Date')]);
  const query = `SELECT * FROM FranceRaceRecords${where.sql}`;

  db.query(query, where.params, (err, results) => {
    if (err) {
      console.error("Error fetching FranceRaceRecords:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});

app.get('/api/IrelandRaceRecords', (req, res) => {
  const where = whereOf([fromDateCondition(req, 'Date')]);
  const query = `SELECT * FROM IrelandRaceRecords${where.sql}`;

  db.query(query, where.params, (err, results) => {
    if (err) {
      console.error("Error fetching IrelandRaceRecords:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


app.get("/api/attheraces/:horseName", (req, res) => {
  const horseName = req.params.horseName;

  const query = `
    SELECT * FROM attheraces
    WHERE horse = ?
  `;

  db.query(query, [horseName], (err, results) => {
    if (err) {
      console.error("Error fetching sectional data:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (results.length === 0) {
      return res.status(200).json({ data: [], message: "No Sectional Data Found" });
    }

    res.status(200).json({ data: results });
  });
});


app.get("/api/RaceNet_Data/:horseName", (req, res) => {
  const horseName = req.params.horseName;

  const query = `
    SELECT * FROM RaceNet_Data
    WHERE horseName = ?
  `;

  db.query(query, [horseName], (err, results) => {
    if (err) {
      console.error("Error fetching RaceNet_Data data:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (results.length === 0) {
      return res.status(200).json({ data: [], message: "No Data Found" });
    }

    res.status(200).json({ data: results });
  });
});


app.get("/api/sire_uplift/sire/:sireName", (req, res) => {
  const sireName = req.params.sireName;

  if (!sireName) {
    return res.status(400).json({ error: "sireName parameter is required" });
  }

  const query = `
    SELECT *
    FROM sire_uplift
    WHERE sireName LIKE ?
  `;

  // Add wildcards for partial matching
  db.query(query, [`%${sireName}%`], (err, results) => {
    if (err) {
      console.error("Error fetching sire_uplift data by sire:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (!results || results.length === 0) {
      return res.status(200).json({ data: [], message: "No Data Found" });
    }

    return res.status(200).json({ data: results });
  });
});



// ===============================
// Reports Routes
// ===============================

// Shared helper for generated report tables.
// These tables are created by the Python/Colab report-generation pipeline.
// Use SELECT * so the API stays compatible with the live generated schema.
const fetchGeneratedReport = (res, tableName) => {
  res.setHeader("Cache-Control", "no-store");

  const query = `SELECT * FROM \`${tableName}\``;

  console.log(`[REPORT] Fetching table: ${tableName}`);

  db.query(query, (err, results) => {
    if (err) {
      console.error(`Error fetching ${tableName}:`, err);
      return res.status(500).json({
        error: "Database error",
        table: tableName,
        details: err.message,
        code: err.code,
      });
    }

    return res.status(200).json({
      data: results || [],
      count: results?.length || 0,
      ...(results?.length ? {} : { message: "No Data Found" }),
    });
  });
};

// The latest race in each report's own rows, for the Reports page's dates
// (reports/latestRaceDates.mjs). Registered before the report routes so the
// name is never read as a report.
app.get("/api/reports/latest_race_dates", async (req, res) => {
  try {
    const { latestRaceDates } = await import("./reports/latestRaceDates.mjs");
    res.setHeader("Cache-Control", "no-store");
    res.json({ reports: await latestRaceDates(db) });
  } catch (err) {
    console.error("latest_race_dates failed:", err.message);
    res.status(500).json({ error: "Database error" });
  }
});

// 1) Blacktype ACTIVE Female Horses
app.get("/api/reports/blacktype_fillies", (req, res) => {
  return fetchGeneratedReport(res, "report_blacktype_fillies");
});

// 2) Out-of-Form Blacktype ACTIVE Female Horses
app.get("/api/reports/blacktype_fillies_out_of_form", (req, res) => {
  return fetchGeneratedReport(res, "report_blacktype_fillies_out_of_form");
});

// 3) Female Under 90 + Dam Value
// Keep the existing frontend URL for compatibility.
app.get("/api/reports/female_under80_damvalue", (req, res) => {
  return fetchGeneratedReport(res, "report_female_under80_damvalue");
});

// 4) Female Under 90 + Dam Value + Owners Filtered
app.get(
  "/api/reports/report_female_under90_damvalue_owners_filtered",
  (req, res) => {
    return fetchGeneratedReport(
      res,
      "report_female_under90_damvalue_owners_filtered"
    );
  }
);

// 5) Potential Stallion Report
app.get("/api/reports/potential_stallions", (req, res) => {
  return fetchGeneratedReport(res, "report_potential_stallions");
});

// 6) Trainer Uplift Report - horse-level
app.get("/api/reports/trainer_uplift", (req, res) => {
  return fetchGeneratedReport(res, "report_trainer_uplift_moves");
});

// 7) Trainer Uplift Summary - trainer-level
app.get("/api/reports/trainer_uplift_summary", (req, res) => {
  return fetchGeneratedReport(res, "report_trainer_uplift_summary");
});

// Track & distance pars from the two sectional sources the database holds:
// Timeform's race-level closing sectionals and Racing TV's per-furlong
// times. Generated tables, rebuilt daily by the cron below; the builder
// lives in reports/trackPars.mjs.
const loadTrackPars = () => import("./reports/trackPars.mjs");

// Trainer form: rolling 25/300/1000-run windows of run-to-form, placed
// strike rate and impact value per UK/IRE flat yard. Builder in
// reports/trainerForm.mjs; rebuilt daily with the track pars.
const loadTrainerForm = () => import("./reports/trainerForm.mjs");
// French yards, off the France Galop and PMU feed alone (26 November 2026): reports/trainerFormFrance.mjs
const loadTrainerFormFrance = () => import("./reports/trainerFormFrance.mjs");

app.get("/api/reports/trainer_form_fr", (req, res) => {
  return fetchGeneratedReport(res, "report_trainer_form_fr");
});

app.post("/api/reports/trainer_form_fr/rebuild", async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const { buildTrainerFormFrance } = await loadTrainerFormFrance();
    res.status(200).json({ ok: true, ...(await buildTrainerFormFrance(db)) });
  } catch (err) {
    console.error("[trainer-form-fr] rebuild:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/reports/trainer_form", (req, res) => {
  return fetchGeneratedReport(res, "report_trainer_form");
});

app.post("/api/reports/trainer_form/rebuild", async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const { buildTrainerForm } = await loadTrainerForm();
    res.status(200).json({ ok: true, ...(await buildTrainerForm(db)) });
  } catch (err) {
    console.error("[trainer-form] rebuild:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/reports/track_pars_tf", (req, res) => {
  return fetchGeneratedReport(res, "report_track_pars_tf");
});

app.get("/api/reports/track_pars_rtv", (req, res) => {
  return fetchGeneratedReport(res, "report_track_pars_rtv");
});

app.get("/api/reports/track_pars_atr", (req, res) => {
  return fetchGeneratedReport(res, "report_track_pars_atr");
});

app.get("/api/reports/track_pars_atr_going", (req, res) => {
  return fetchGeneratedReport(res, "report_track_pars_atr_going");
});

// Trainer uplift v2: moves table with country / flat-only / age / sex /
// distance dimensions, filtered aggregation, and the 0-100 uplift score.
// Builder in reports/trainerUplift.mjs; rebuilt weekly by the cron below.
const loadTrainerUplift = () => import("./reports/trainerUplift.mjs");

// Declared above the global express.json() mount, so the body is parsed
// route-level, the same way the bloodstock_clients routes do it.
app.post("/api/reports/trainer_uplift2/rebuild", express.json(), async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const tu = await loadTrainerUplift();
    const { init, finalize, codeFrom, codeTo, all } = req.body || {};
    if (all) return res.status(200).json({ ok: true, ...(await tu.rebuildAll(db, { log: (m) => console.log("[trainer-uplift]", m) })) });
    if (init) return res.status(200).json({ ok: true, ...(await tu.initMoves(db)) });
    if (finalize) return res.status(200).json({ ok: true, ...(await tu.finalizeMoves(db)) });
    if (Number.isFinite(Number(codeFrom)) && Number.isFinite(Number(codeTo))) {
      return res.status(200).json({ ok: true, ...(await tu.buildMovesRange(db, Number(codeFrom), Number(codeTo))) });
    }
    res.status(400).json({ error: "pass {all} or {init} or {codeFrom,codeTo} or {finalize}" });
  } catch (err) {
    console.error("[trainer-uplift] rebuild:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/reports/trainer_uplift2/summary", async (req, res) => {
  try {
    const tu = await loadTrainerUplift();
    const data = await tu.summary(db, req.query || {});
    res.status(200).json({ data, count: data.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/reports/trainer_uplift2/moves", async (req, res) => {
  try {
    const tu = await loadTrainerUplift();
    const data = await tu.moves(db, req.query || {});
    res.status(200).json({ data, count: data.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/reports/track_pars/rebuild", async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const { rebuildTrackPars } = await loadTrackPars();
    res.status(200).json({ ok: true, ...(await rebuildTrackPars(db)) });
  } catch (err) {
    console.error("[track-pars] rebuild:", err);
    res.status(500).json({ error: err.message });
  }
});


app.get("/api/attheraces/:racename/:date", (req, res) => {
  const raceName = req.params.racename; // e.g. "Newcastle"
  const raceDate = req.params.date;     // e.g. "31-01-2026"

  const query = `
    SELECT * FROM attheraces
    WHERE Racename = ? AND Date = ?
  `;

  db.query(query, [raceName, raceDate], (err, results) => {
    if (err) {
      console.error("Error fetching race data:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (results.length === 0) {
      return res.status(200).json({ data: [], message: "No Race Found" });
    }

    res.status(200).json({ data: results });
  });
});


// GET /api/pars/:racename
app.get("/api/pars/:racename", (req, res) => {
  const raceName = (req.params.racename || "").trim(); // don't wrap column in functions => keep index usable
  if (!raceName) {
    return res.status(400).json({ error: "racename is required" });
  }

  const sql = `
    SELECT *
    FROM pars_data
    WHERE Racename = ?
    ORDER BY Dist_f ASC
  `;

  db.query(sql, [raceName], (err, results) => {
    if (err) {
      console.error("Error fetching pars data:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (!results || results.length === 0) {
      return res.status(200).json({ data: [], message: "No Pars Found" });
    }
    res.status(200).json({ data: results });
  });
});

// GET /api/pars-ga/:racename/:date/:time
// Example: /api/pars-ga/Ascot/26-07-2025/17:15
app.get("/api/pars-ga/:racename/:date/:time", (req, res) => {
  const raceName = decodeURIComponent((req.params.racename || "").trim());
  const dateUK   = (req.params.date || "").trim();   // dd-mm-YYYY expected
  const timeIn   = (req.params.time || "").trim();   // HH:MM or HH:MM:SS (24h) or h:mm AM/PM

  if (!raceName || !dateUK || !timeIn) {
    return res.status(400).json({ error: "racename, date and time are required" });
  }

  // --- helpers ---
  const toISODate = (uk) => {
    // dd-mm-YYYY or dd/mm/YYYY
    const m = uk.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (!m) return null;
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    const yyyy = m[3];
    return `${yyyy}-${mm}-${dd}`; // MySQL DATE
  };

  const toHHMMSS = (t) => {
    // 24h: H:MM or HH:MM[:SS]
    let m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (m) {
      let hh = m[1].padStart(2, "0");
      const mm = m[2];
      const ss = (m[3] || "00").padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    }
    // 12h: H:MM AM/PM
    m = t.match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])$/);
    if (m) {
      let hh = parseInt(m[1], 10);
      const mm = m[2];
      const ap = m[3].toUpperCase();
      if (ap === "PM" && hh < 12) hh += 12;
      if (ap === "AM" && hh === 12) hh = 0;
      return `${String(hh).padStart(2, "0")}:${mm}:00`;
    }
    return null;
  };


  const dateISO = toISODate(dateUK);
  const timeSQL = toHHMMSS(timeIn);

  if (!dateISO || !timeSQL) {
    return res.status(400).json({ error: "Invalid date or time format" });
  }

  const sql = `
    SELECT *
    FROM pars_data_ga
    WHERE Racename = ? AND Date = ? AND Time = ?
    ORDER BY Dist_f ASC
  `;

  db.query(sql, [raceName, dateISO, timeSQL], (err, results) => {
    if (err) {
      console.error("Error fetching pars_data_ga:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (!results || results.length === 0) {
      return res.status(200).json({ data: [], message: "No rows found" });
    }
    res.status(200).json({ data: results });
  });
});


// GET /api/stride/percentiles/:course
app.get("/api/stride/percentiles/:course", (req, res) => {
  const course = decodeURIComponent((req.params.course || "").trim()); // e.g., "ascot"
  if (!course) {
    return res.status(400).json({ error: "course is required" });
  }

  const sql = `
    SELECT *
    FROM StrideParsPercentilesPerTrack
    WHERE CourseSlug = ?
  `;

  db.query(sql, [course], (err, results) => {
    if (err) {
      console.error("Error fetching stride percentiles:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (!results || results.length === 0) {
      return res.status(200).json({ data: [], message: "No Percentiles Found" });
    }
    // return as an array (in case you ever store multiple rows per course)
    res.status(200).json({ data: results });
  });
});

// GET /api/stride/meeting/:course/:dateUK
// Example: /api/stride/meeting/aintree/13-04-2023
app.get("/api/stride/meeting/:course/:dateUK", (req, res) => {
  const course = decodeURIComponent((req.params.course || "").trim());
  const dateUK = (req.params.dateUK || "").trim(); // dd-mm-YYYY or dd/mm/YYYY

  if (!course || !dateUK) {
    return res.status(400).json({ error: "course and date are required" });
  }

  // dd-mm-YYYY or dd/mm/YYYY -> YYYY-mm-dd
  const toISODate = (uk) => {
    const m = uk.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (!m) return null;
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    const yyyy = m[3];
    return `${yyyy}-${mm}-${dd}`;
  };

  const dateISO = toISODate(dateUK);
  if (!dateISO) {
    return res.status(400).json({ error: "Invalid date format (use dd-mm-YYYY)" });
  }

  const sql = `
    SELECT *
    FROM StrideParsPerMeeting
    WHERE CourseSlug = ?
      AND RaceDate = ?
  `;

  db.query(sql, [course, dateISO], (err, results) => {
    if (err) {
      console.error("Error fetching stride meeting pars:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (!results || results.length === 0) {
      return res.status(200).json({ data: [], message: "No Meeting Pars Found" });
    }
    res.status(200).json({ data: results });
  });
});

// Put THIS FIRST
app.get("/api/racingtv/race/:track/:date", (req, res) => {
  const track = String(req.params.track || "").trim().toLowerCase();
  const raceDate = String(req.params.date || "").trim();

  if (!track || !raceDate) {
    return res.status(400).json({
      error: "Track and date are required",
      debug: { track, raceDate },
    });
  }

  const query = `
    SELECT *
    FROM racingtv
    WHERE Track = ? AND Date_fromURL = ?
  `;

  db.query(query, [track, raceDate], (err, results) => {
    if (err) {
      console.error("❌ Error fetching RacingTV race data:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (!results || results.length === 0) {
      return res.status(200).json({
        data: [],
        message: "No RacingTV Race Data Found",
        debug: { track, raceDate },
      });
    }

    res.status(200).json({ data: results });
  });
});

// Put the horse route AFTER the /race route
app.get("/api/racingtv/:horseName", (req, res) => {
  const horseName = String(req.params.horseName || "").trim().toLowerCase();

  const query = `
    SELECT * FROM racingtv
    WHERE LOWER(horseName) = ?
  `;

  db.query(query, [horseName], (err, results) => {
    if (err) {
      console.error("❌ Error fetching RacingTV data:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (!results || results.length === 0) {
      return res.status(200).json({ data: [], message: "No RacingTV Data Found" });
    }

    res.status(200).json({ data: results });
  });
});


app.get("/api/racingtv/url/:raceUrl", (req, res) => {
  const raceUrl = req.params.raceUrl;

  const query = `
    SELECT * FROM racingtv
    WHERE RaceURL = ?
  `;

  db.query(query, [raceUrl], (err, results) => {
    if (err) {
      console.error("❌ Error fetching RacingTV (by RaceURL):", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (results.length === 0) {
      return res.status(200).json({ data: [], message: "No RacingTV Data Found" });
    }

    res.status(200).json({ data: results });
  });
});


app.get("/api/RacesAndEntries/horse/:horseName", (req, res) => {
  const horseName = req.params.horseName;

  const columnQuery = `
    SHOW COLUMNS FROM RacesAndEntries 
    WHERE Field IN ('Horse', 'horse', 'horseName', 'HorseName')
  `;

  db.query(columnQuery, (colErr, columns) => {
    if (colErr) {
      console.error("Error checking RacesAndEntries columns:", colErr);
      return res.status(500).json({ error: "Database error" });
    }

    const preferred = ["Horse", "horse", "horseName", "HorseName"];
    const horseColumn = preferred.find((c) => columns.some((x) => x.Field === c));

    if (!horseColumn) {
      return res.status(500).json({ error: "No horse name column found" });
    }

    const query = `SELECT * FROM RacesAndEntries WHERE LOWER(TRIM(??)) = LOWER(TRIM(?))`;

    db.query(query, [horseColumn, horseName], (err, results) => {
      if (err) {
        console.error("Error fetching RacesAndEntries by horse:", err);
        return res.status(500).json({ error: "Database error" });
      }

      res.status(200).json({ data: results });
    });
  });
});


app.get('/api/RacesAndEntries', (req, res) => {
  // ?tagged=1 returns only the entries carrying a tag. The notification bell
  // needs nothing else, and it runs on every page in the dashboard layout, so
  // without this every page load pulled the whole table - 4,399 rows and
  // 3.5 MB - to find the handful of rows somebody had tagged.
  const taggedOnly = ["1", "true", "yes"].includes(String(req.query.tagged || "").toLowerCase());
  const tagged = taggedOnly
    ? {
        sql: `(COALESCE(TRIM(taggedBy), '') <> ''
            OR COALESCE(TRIM(taggedUser), '') <> ''
            OR COALESCE(TRIM(tagComments), '') <> '')`,
        params: [],
      }
    : null;
  const where = whereOf([tagged, fromDateCondition(req, 'FixtureDate')]);
  const query = `SELECT * FROM RacesAndEntries${where.sql}`;

  db.query(query, where.params, (err, results) => {
    if (err) {
      console.error("Error fetching ClosingEntries:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});



app.get('/api/racingpost', (req, res) => {
  const { horseName } = req.query;

  let query = `SELECT * FROM racingpost`;
  let params = [];

  if (horseName) {
    query += ` WHERE horseName = ?`;
    params.push(horseName);
  }

  db.query(query, params, (err, results) => {
    if (err) {
      console.error("Error fetching racingpost:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});

app.get('/api/EntriesTracking', (req, res) => {
  const where = whereOf([fromDateCondition(req, 'Date')]);
  const query = `SELECT * FROM EntriesTracking${where.sql}`;

  db.query(query, where.params, (err, results) => {
    if (err) {
      console.error("Error fetching EntriesTracking:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


app.get('/api/DeclarationsTracking', (req, res) => {
  const where = whereOf([fromDateCondition(req, 'Date')]);
  const query = `SELECT * FROM DeclarationsTracking${where.sql}`;

  db.query(query, where.params, (err, results) => {
    if (err) {
      console.error("Error fetching DeclarationsTracking:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


app.get('/api/ConfirmationsTracking', (req, res) => {
  const query = `SELECT * FROM ConfirmationsTracking`;

  db.query(query, (err, results) => {
    if (err) {
      console.error("Error fetching ConfirmationsTracking:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


// Every JSON body from here down is read here first, before a route's own
// express.json() sees it, so this limit is the one that holds: at the
// default 100 KB it answered 413 to the mating plan's drafting request and
// to every other route below that declares more (up to 8 MB, the bookings
// import). A route below that declares less is held to this too; the
// hit-sales settings, which keep to 64–256 KB, are registered above it.
app.use(express.json({ limit: "8mb" }));

// A change to what a user tracks, or a result they mark reviewed, rebuilds
// their home page lists a few seconds later (home/builder.mjs). The deletes by
// id do not say whose row it was, so that is read before the row goes.
const HOME_TRACKING_WRITE = /^\/api\/(horseTracking|sire_tracking|dam_tracking|owner_tracking|jockey_tracking|reviewed_results)(\/|$)/;
app.use((req, res, next) => {
  if (req.method === "GET" || !HOME_TRACKING_WRITE.test(req.path)) return next();
  const named = req.body?.user_id || req.body?.user || req.body?.User || req.body?.userId || req.query?.user || req.query?.user_id;
  const byId = /^\/api\/(sire|dam|owner|jockey)_tracking\/([^/]+)$/.exec(req.path);
  const who = !named && req.method === "DELETE" && byId
    ? runQuery(`SELECT user_id FROM ${byId[1]}_tracking WHERE id = ? LIMIT 1`, [byId[2]]).then((r) => r?.[0]?.user_id).catch(() => null)
    : Promise.resolve(named);
  who.then((user) => {
    if (user) {
      res.on("finish", () => {
        if (res.statusCode < 400) homeBuilder().then((b) => b.rebuildSoon(user)).catch(() => {});
      });
    }
    next();
  });
});


app.post("/api/calendar/invite", (req, res) => {
  // ✅ DEBUG LOGS: show exactly what the backend receives
  console.log("====== /api/calendar/invite ======");
  console.log("method:", req.method);
  console.log("url:", req.originalUrl);
  console.log("content-type:", req.headers["content-type"]);
  console.log("body (parsed):", req.body);
  console.log("body keys:", req.body ? Object.keys(req.body) : null);
  console.log("==================================");

  const {
    user_id,         // optional if toEmail provided
    toEmail,         // optional if user_id provided
    title,
    description,
    location,
    startUtc,        // "20251224T150000Z"
    endUtc,          // "20251224T153000Z"
    attendeeName,    // optional
  } = req.body || {};

  // ✅ Extra logs for missing fields
  if (!title || !startUtc || !endUtc) {
    console.log("[calendar invite] ❌ Missing required fields:", {
      title,
      startUtc,
      endUtc,
    });
    return res.status(400).json({ error: "title, startUtc, endUtc are required" });
  }

  if (!user_id && !toEmail) {
    console.log("[calendar invite] ❌ Missing recipient:", { user_id, toEmail });
    return res.status(400).json({ error: "Provide user_id or toEmail" });
  }

  const sendInvite = (email) => {
  const organizerEmail = GMAIL_USER; // or process.env.GMAIL_USER

  const ics = buildICSInvite({
    title,
    description,
    location,
    startUtc,
    endUtc,
    organizerEmail,
    attendeeEmail: email,
    attendeeName: attendeeName || email,
  });

  const googleUrl = buildGoogleCalendarLink({ title, description, location, startUtc, endUtc });
const outlookUrl = buildOutlookCalendarLink({ title, description, location, startUtc, endUtc });

const mailOptions = {
  from: `"Blandford Bloodstock" <${organizerEmail}>`,
  to: email,
  subject: `Calendar Invite: ${title}`,

  // ✅ Good practice for meeting requests
  headers: {
    "Content-Class": "urn:content-classes:calendarmessage",
  },

  // Plain-text fallback
  text:
`You have been invited: ${title}

${description || ""}

Location: ${location || ""}

Add to Google Calendar: ${googleUrl}
Add to Outlook Calendar: ${outlookUrl}
`,

  // ✅ Your header card HTML
  html: `
    <div style="font-family: Arial, Helvetica, sans-serif; max-width: 640px; margin: 0 auto;">
      <div style="border: 1px solid #e6e6e6; border-radius: 14px; overflow: hidden; box-shadow: 0 6px 18px rgba(0,0,0,0.06);">
        <div style="background: #0b5fff; padding: 18px 20px; color: #ffffff;">
          <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.9;">
            Calendar Invitation
          </div>
          <div style="font-size: 18px; font-weight: 700; line-height: 1.25; margin-top: 6px;">
            You have been invited
          </div>
          <div style="font-size: 14px; line-height: 1.35; margin-top: 8px; opacity: 0.95;">
            ${escapeHtml(title)}
          </div>
        </div>

        <div style="background: #ffffff; padding: 18px 20px;">
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; width: 90px; color: #6b7280; font-size: 13px;">Location</td>
              <td style="padding: 8px 0; color: #111827; font-size: 14px; font-weight: 600;">
                ${escapeHtml(location || "—")}
              </td>
            </tr>
          </table>

          ${description ? `
            <div style="margin-top: 14px; padding: 12px 14px; background: #f9fafb; border: 1px solid #eef2f7; border-radius: 12px; color: #111827; font-size: 13px; line-height: 1.45;">
              ${escapeHtml(description)}
            </div>
          ` : ""}

          <div style="margin-top: 16px; display: flex; gap: 10px; flex-wrap: wrap;">
            <a href="${googleUrl}" style="display: inline-block; padding: 10px 14px; background: #0b5fff; color: #ffffff; text-decoration: none; border-radius: 10px; font-size: 14px; font-weight: 700;">
              Add to Google Calendar
            </a>
            <a href="${outlookUrl}" style="display: inline-block; padding: 10px 14px; background: #111827; color: #ffffff; text-decoration: none; border-radius: 10px; font-size: 14px; font-weight: 700;">
              Add to Outlook Calendar
            </a>
          </div>

          <div style="margin-top: 14px; color: #6b7280; font-size: 12px; line-height: 1.4;">
            If your email client supports meeting requests, you can also <b>Accept</b> directly from the email.
          </div>
        </div>
      </div>
    </div>
  `,

  // ✅ Most reliable way: include as an attachment, but force INLINE + no “download needed” UX
  // Many clients will still show “Accept” even if an .ics exists, as long as it’s REQUEST + inline.
  attachments: [
    {
      filename: "invite.ics",
      content: ics,
      contentType: "text/calendar; charset=UTF-8; method=REQUEST",
      contentDisposition: "inline",
    },
  ],
};


  transporter.sendMail(mailOptions, (err, info) => {
    if (err) {
      console.error("[calendar invite] sendMail error:", err);
      return res.status(500).json({ error: "Failed to send invite" });
    }
    return res.status(200).json({ message: "Invite sent", to: email });
  });
};


  // If toEmail passed directly, skip DB
  if (toEmail) {
    console.log("[calendar invite] using toEmail directly:", toEmail);
    return sendInvite(String(toEmail).trim());
  }

  // Otherwise fetch from UserAccounts by user_id
  console.log("[calendar invite] lookup by user_id:", user_id);
  db.query(
    "SELECT email, name FROM UserAccounts WHERE user_id = ? LIMIT 1",
    [user_id],
    (err, rows) => {
      if (err) {
        console.error("[calendar invite] ❌ DB error:", err);
        return res.status(500).json({ error: "Database error" });
      }
      if (!rows || rows.length === 0 || !rows[0].email) {
        console.log("[calendar invite] ❌ User email not found for user_id:", user_id);
        return res.status(404).json({ error: "User email not found" });
      }

      const dbName = rows[0].name;
      const finalEmail = String(rows[0].email).trim();
      const finalName = attendeeName || dbName || finalEmail;

      console.log("[calendar invite] DB result:", { finalEmail, finalName });

      // Optional: if you want attendeeName from DB
      req.body.attendeeName = finalName;

      return sendInvite(finalEmail);
    }
  );
});


// =====================================================
// HORSE TRACKING ROUTES
// Table: horse_tracking
// =====================================================

// ✅ GET: All active tracking entries for a specific user
app.get("/api/horseTracking", (req, res) => {
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "Missing user parameter" });
  }

  const query = `
    SELECT *
    FROM horse_tracking
    WHERE User = ?
    ORDER BY trackingDate DESC, noteDateTime DESC
  `;

  db.query(query, [user], (err, results) => {
    if (err) {
      console.error("Error fetching tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }

    return res.status(200).json({ data: results });
  });
});


// ✅ GET: All tracking/history rows for one horse and one user
app.get("/api/horseTracking/:horseName", (req, res) => {
  const { horseName } = req.params;
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "Missing user parameter" });
  }

  const query = `
    SELECT *
    FROM horse_tracking
    WHERE horseName = ? AND User = ?
    ORDER BY trackingDate DESC, noteDateTime DESC, id DESC
  `;

  db.query(query, [horseName, user], (err, results) => {
    if (err) {
      console.error("Error fetching horseTracking:", err);
      return res.status(500).json({ error: "Database error" });
    }

    return res.status(200).json({ data: results });
  });
});


// ✅ POST: Add tracking row OR add private note row
app.post("/api/horseTracking", (req, res) => {
  const {
    horseName,
    note,
    noteDateTime,
    trackingDate,
    trackingType,
    TrackingType,
    user,
    User,
    sireName,
    damName,
    ownerFullName,
    trainerFullName,
    horseAge,
    horseGender,
    horseColour,
    silkCode,
  } = req.body;

  const finalTrackingType = trackingType || TrackingType || "Prospect";
  const finalUser = user || User;
  const finalNote = note && String(note).trim() !== "" ? String(note).trim() : null;

  if (!horseName || !trackingDate || !finalUser || !finalTrackingType) {
    return res.status(400).json({
      error: "horseName, trackingDate, user, and trackingType are required.",
    });
  }

  // Important:
  // If finalNote exists, this is a private comment row.
  // Allow multiple private comment rows.
  // If finalNote is empty, this is a normal tracking row.
  // Only block duplicate active tracking rows.
  if (!finalNote) {
    const checkQuery = `
      SELECT id
      FROM horse_tracking
      WHERE horseName = ?
        AND User = ?
        AND TrackingType = ?
        AND (note IS NULL OR TRIM(note) = '')
      LIMIT 1
    `;

    db.query(
      checkQuery,
      [horseName, finalUser, finalTrackingType],
      (checkErr, existingRows) => {
        if (checkErr) {
          console.error("Error checking horseTracking:", checkErr);
          return res.status(500).json({ error: "Database error" });
        }

        if (existingRows.length > 0) {
          return res.status(409).json({
            error: "This horse is already tracked under this category.",
            id: existingRows[0].id,
          });
        }

        insertHorseTrackingRow();
      }
    );
  } else {
    insertHorseTrackingRow();
  }

  function insertHorseTrackingRow() {
    const insertQuery = `
      INSERT INTO horse_tracking (
        horseName,
        note,
        noteDateTime,
        trackingDate,
        TrackingType,
        User,
        sireName,
        damName,
        ownerFullName,
        trainerFullName,
        horseAge,
        horseGender,
        horseColour,
        silkCode
      ) VALUES (
        ?,
        ?,
        COALESCE(?, NOW()),
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?
      )
    `;

    const values = [
      horseName,
      finalNote,
      noteDateTime || null,
      trackingDate,
      finalTrackingType,
      finalUser,
      sireName || null,
      damName || null,
      ownerFullName || null,
      trainerFullName || null,
      horseAge || null,
      horseGender || null,
      horseColour || null,
      silkCode || null,
    ];

    db.query(insertQuery, values, (insertErr, result) => {
      if (insertErr) {
        console.error("Error inserting horseTracking:", insertErr);
        return res.status(500).json({ error: "Database error" });
      }

      return res.status(201).json({
        message: finalNote
          ? "Private note added."
          : "Horse tracking category added.",
        id: result.insertId,
        horseName,
        user: finalUser,
        TrackingType: finalTrackingType,
      });
    });
  }
});


// ✅ DELETE: Stop tracking historically instead of deleting rows
app.delete("/api/horseTracking/:horseName", (req, res) => {
  const { horseName } = req.params;
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "Missing user parameter" });
  }

  const findSql = `
    SELECT *
    FROM horse_tracking
    WHERE horseName = ?
      AND User = ?
      AND TrackingType <> 'Stopped'
    ORDER BY trackingDate DESC, noteDateTime DESC, id DESC
    LIMIT 1
  `;

  db.query(findSql, [horseName, user], (findErr, rows) => {
    if (findErr) {
      console.error("Error finding horseTracking row:", findErr);
      return res.status(500).json({ error: "Database error" });
    }

    if (!rows || rows.length === 0) {
      return res.status(404).json({
        error: "No active tracking entries found for that horse and user.",
      });
    }

    const latest = rows[0];

    const insertStoppedSql = `
      INSERT INTO horse_tracking (
        horseName,
        note,
        noteDateTime,
        trackingDate,
        TrackingType,
        User,
        sireName,
        damName,
        ownerFullName,
        trainerFullName,
        horseAge,
        horseGender,
        horseColour,
        silkCode
      ) VALUES (
        ?,
        ?,
        NOW(),
        NOW(),
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?
      )
    `;

    const values = [
      latest.horseName,
      "Stopped tracking",
      "Stopped",
      user,
      latest.sireName || null,
      latest.damName || null,
      latest.ownerFullName || null,
      latest.trainerFullName || null,
      latest.horseAge || null,
      latest.horseGender || null,
      latest.horseColour || null,
      latest.silkCode || null,
    ];

    db.query(insertStoppedSql, values, (insertErr, result) => {
      if (insertErr) {
        console.error("Error inserting stopped tracking row:", insertErr);
        return res.status(500).json({ error: "Database error" });
      }

      return res.status(200).json({
        message: "Stopped tracking recorded historically.",
        id: result.insertId,
      });
    });
  });
});


// ✅ DELETE: Stop/remove one tracking category historically
app.delete("/api/horseTracking/:horseName/type", (req, res) => {
  const { horseName } = req.params;
  const { user, trackingType } = req.query;

  if (!user) {
    return res.status(400).json({ error: "Missing user parameter" });
  }

  if (!trackingType) {
    return res.status(400).json({ error: "Missing trackingType parameter" });
  }

  const findSql = `
    SELECT *
    FROM horse_tracking
    WHERE horseName = ?
      AND User = ?
      AND TrackingType = ?
    ORDER BY trackingDate DESC, noteDateTime DESC, id DESC
    LIMIT 1
  `;

  db.query(findSql, [horseName, user, trackingType], (findErr, rows) => {
    if (findErr) {
      console.error("Error finding tracking category:", findErr);
      return res.status(500).json({ error: "Database error" });
    }

    if (!rows || rows.length === 0) {
      return res.status(404).json({
        error: "No tracking category found for that horse and user.",
      });
    }

    const latest = rows[0];

    const insertStoppedSql = `
      INSERT INTO horse_tracking (
        horseName,
        note,
        noteDateTime,
        trackingDate,
        TrackingType,
        User,
        sireName,
        damName,
        ownerFullName,
        trainerFullName,
        horseAge,
        horseGender,
        horseColour,
        silkCode
      ) VALUES (
        ?,
        ?,
        NOW(),
        NOW(),
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?
      )
    `;

    const values = [
      latest.horseName,
      `Stopped tracking category: ${trackingType}`,
      "Stopped",
      user,
      latest.sireName || null,
      latest.damName || null,
      latest.ownerFullName || null,
      latest.trainerFullName || null,
      latest.horseAge || null,
      latest.horseGender || null,
      latest.horseColour || null,
      latest.silkCode || null,
    ];

    db.query(insertStoppedSql, values, (insertErr, result) => {
      if (insertErr) {
        console.error("Error inserting stopped category row:", insertErr);
        return res.status(500).json({ error: "Database error" });
      }

      return res.status(200).json({
        message: "Tracking category stop recorded historically.",
        id: result.insertId,
      });
    });
  });
});


// ✅ PATCH: Rename/change one tracking category
// Reset a tracked horse's details from its own runs (home/trackerIdentity.mjs).
// The horse id picks the horse; every row the user holds under that name is
// set to that horse's sire, dam, trainer, owner, age, sex, colour and silk.
// Without apply=true it only says what would change.
app.patch("/api/horseTracking/:id/identity", async (req, res) => {
  const { id } = req.params;
  const user = req.query.user || req.body?.user;
  const horseCode = String(req.body?.horseCode ?? "").trim();
  const apply = req.body?.apply === true;
  if (!user || !horseCode) return res.status(400).json({ error: "user and horseCode are required." });
  try {
    const { identityFromRuns, identityChanges } = await import("./home/trackerIdentity.mjs");
    const [record] = await runQuery("SELECT * FROM horse_tracking WHERE id = ? AND User = ? LIMIT 1", [id, user]);
    if (!record) return res.status(404).json({ error: "No such tracker record for this user." });
    const runs = await runQuery(
      `SELECT horseName, horseCode, sireName, damName, trainerFullName, ownerFullName,
              horseAge, horseGender, horseColour, silkCode, meetingDate
         FROM APIData_Table2 WHERE horseCode = ?`,
      [horseCode],
    );
    const identity = identityFromRuns(runs, record.horseName);
    if (!identity) {
      return res.status(422).json({ error: "That horse id has no runs under this record's name.", runs: runs.length });
    }
    const rows = await runQuery("SELECT * FROM horse_tracking WHERE User = ? AND horseName = ?", [user, record.horseName]);
    const changes = identityChanges(rows, identity);
    if (apply && changes.length) {
      const fields = [...new Set(changes.map((c) => c.field))];
      await runQuery(
        `UPDATE horse_tracking SET ${fields.map((f) => `${f} = ?`).join(", ")} WHERE User = ? AND horseName = ?`,
        [...fields.map((f) => identity[f]), user, record.horseName],
      );
    }
    return res.json({ horseName: record.horseName, identity, changes, applied: apply && changes.length > 0 });
  } catch (err) {
    console.error("Error resetting tracker identity:", err);
    return res.status(500).json({ error: "Database error" });
  }
});

// PATCH / DELETE: change or remove one comment the user saved (Review List).
app.patch("/api/horseTracking/:id/note", async (req, res) => {
  const user = req.query.user || req.body?.user;
  const text = String(req.body?.note ?? "").trim();
  if (!user) return res.status(400).json({ error: "Missing user parameter" });
  if (!text) return res.status(400).json({ error: "A comment cannot be empty. Delete it instead." });
  try {
    const { noteRefusal, editedNote } = await import("./home/trackerNotes.mjs");
    const [row] = await runQuery("SELECT * FROM horse_tracking WHERE id = ? AND User = ? LIMIT 1", [req.params.id, user]);
    const refusal = noteRefusal(row);
    if (refusal) return res.status(row ? 422 : 404).json({ error: refusal });
    const note = editedNote(row, text);
    await runQuery("UPDATE horse_tracking SET note = ? WHERE id = ? AND User = ?", [note, row.id, user]);
    return res.json({ id: row.id, note });
  } catch (err) {
    console.error("Error editing tracker comment:", err);
    return res.status(500).json({ error: "Database error" });
  }
});

app.delete("/api/horseTracking/:id/note", async (req, res) => {
  const user = req.query.user || req.body?.user;
  if (!user) return res.status(400).json({ error: "Missing user parameter" });
  try {
    const { noteRefusal, deleteAction } = await import("./home/trackerNotes.mjs");
    const [row] = await runQuery("SELECT * FROM horse_tracking WHERE id = ? AND User = ? LIMIT 1", [req.params.id, user]);
    const refusal = noteRefusal(row);
    if (refusal) return res.status(row ? 422 : 404).json({ error: refusal });
    const action = deleteAction(row);
    if (action.kind === "update") {
      await runQuery("UPDATE horse_tracking SET note = ? WHERE id = ? AND User = ?", [action.note, row.id, user]);
    } else {
      await runQuery("DELETE FROM horse_tracking WHERE id = ? AND User = ?", [row.id, user]);
    }
    return res.json({ id: row.id, deleted: action.kind === "delete" });
  } catch (err) {
    console.error("Error deleting tracker comment:", err);
    return res.status(500).json({ error: "Database error" });
  }
});

app.patch("/api/horseTracking/:horseName/type", (req, res) => {
  const { horseName } = req.params;
  const { user } = req.query;

  const {
    oldTrackingType,
    newTrackingType,
    trackingType,
    TrackingType,
  } = req.body;

  const finalOldType = oldTrackingType || trackingType || TrackingType || null;
  const finalNewType = newTrackingType || null;

  if (!user) {
    return res.status(400).json({ error: "Missing user parameter" });
  }

  if (!finalOldType || !finalNewType) {
    return res.status(400).json({
      error: "oldTrackingType and newTrackingType are required.",
    });
  }

  const duplicateCheckQuery = `
    SELECT id
    FROM horse_tracking
    WHERE horseName = ? AND User = ? AND TrackingType = ?
    LIMIT 1
  `;

  db.query(
    duplicateCheckQuery,
    [horseName, user, finalNewType],
    (dupErr, duplicateRows) => {
      if (dupErr) {
        console.error("Error checking duplicate TrackingType:", dupErr);
        return res.status(500).json({ error: "Database error" });
      }

      if (duplicateRows.length > 0) {
        return res.status(409).json({
          error: "Horse is already tracked under the new category.",
        });
      }

      const updateQuery = `
        UPDATE horse_tracking
        SET TrackingType = ?
        WHERE horseName = ? AND User = ? AND TrackingType = ?
      `;

      db.query(
        updateQuery,
        [finalNewType, horseName, user, finalOldType],
        (err, result) => {
          if (err) {
            console.error("Error updating TrackingType:", err);
            return res.status(500).json({ error: "Database error" });
          }

          if (result.affectedRows === 0) {
            return res.status(404).json({
              error: "No matching tracking category found for that horse and user.",
            });
          }

          return res.status(200).json({
            message: "Tracking category updated.",
            horseName,
            user,
            oldTrackingType: finalOldType,
            newTrackingType: finalNewType,
            updatedRows: result.affectedRows,
          });
        }
      );
    }
  );
});

// 1. sire_birthyear_reports
app.get('/api/sire_crop_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_crop_reports for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_crop_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_crop_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


// 1. sire_birthyear_reports
app.get('/api/sire_distance_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_distance_reports for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_distance_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_distance_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});

// 2. sire_country_reports
app.get('/api/sire_country_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_country_reports for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_country_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_country_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


// 2. sire_country_reports
app.get('/api/sire_country_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_country_reports for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_country_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_country_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


// 3. sire_sex_reports
app.get('/api/sire_sex_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_sex_reports for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_sex_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_sex_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


// 4. sire_worldwide_reports
app.get('/api/sire_worldwide_reports', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_worldwide_reports for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_worldwide_reports
    WHERE LOWER(TRIM(Sire)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_worldwide_reports:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});


app.get('/api/sire_uplift', (req, res) => {
  const { sire } = req.query;

  if (!sire) {
    return res.status(400).json({ error: "Missing required query parameter: sire" });
  }

  console.log("Filtering sire_uplift for sire:", sire);

  const query = `
    SELECT * 
    FROM sire_uplift
    WHERE LOWER(TRIM(sireName)) = LOWER(TRIM(?));
  `;

  db.query(query, [sire], (err, results) => {
    if (err) {
      console.error("Error fetching sire_uplift:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: results });
  });
});



// Autocomplete suggestions endpoint
app.get('/api/companies/suggestions', (req, res) => {
  const { query } = req.query;

  if (!query || query.trim().length < 2) {
    return res.status(400).json({ error: "Query too short" });
  }

  const searchTerm = `%${query}%`;

  const sql = `
    SELECT DISTINCT company_name, first_name, last_name 
    FROM Companies 
    WHERE 
      first_name LIKE ? OR 
      last_name LIKE ? OR 
      company_name LIKE ?
    LIMIT 10
  `;

  db.query(sql, [searchTerm, searchTerm, searchTerm], (err, results) => {
    if (err) {
      console.error("Error fetching suggestions:", err);
      return res.status(500).json({ error: "Database error" });
    }

    const suggestions = results
      .map((row) => row.company_name || row.first_name || row.last_name)
      .filter(Boolean);

    res.status(200).json([...new Set(suggestions)]);
  });
});


app.get('/api/companies', (req, res) => {
  const {
    query,
    firstName,
    lastName,
    company,
    category,
    country,
    listingCategory,
    region,
    servicesOffered
  } = req.query;

  // ✅ Include `city` in selected columns
  let sql = `
    SELECT 
      company_name,
      first_name,
      last_name,
      category,
      country,
      region,
      city,
      services_offered,
      listing_category,
      email,
      phone,
      website
    FROM Companies
    WHERE 1=1
  `;

  const params = [];

  if (query) {
    const searchTerm = `%${query}%`;
    sql += ` AND (
      first_name LIKE ? OR 
      last_name LIKE ? OR 
      company_name LIKE ? OR 
      category LIKE ? OR 
      country LIKE ? OR 
      city LIKE ? OR 
      email LIKE ? OR 
      phone LIKE ? OR 
      website LIKE ? OR 
      description LIKE ? OR 
      listing_category LIKE ? OR 
      region LIKE ? OR 
      services_offered LIKE ?
    )`;
    for (let i = 0; i < 13; i++) {
      params.push(searchTerm);
    }
  }

  // Optional filters (excluding operatingHours)
  if (firstName) {
    sql += ` AND first_name LIKE ?`;
    params.push(`%${firstName}%`);
  }

  if (lastName) {
    sql += ` AND last_name LIKE ?`;
    params.push(`%${lastName}%`);
  }

  if (company) {
    sql += ` AND company_name LIKE ?`;
    params.push(`%${company}%`);
  }

  if (category) {
    sql += ` AND category LIKE ?`;
    params.push(`%${category}%`);
  }

  if (country) {
    sql += ` AND country LIKE ?`;
    params.push(`%${country}%`);
  }

  if (listingCategory) {
    sql += ` AND listing_category LIKE ?`;
    params.push(`%${listingCategory}%`);
  }

  if (region) {
    sql += ` AND region LIKE ?`;
    params.push(`%${region}%`);
  }

  if (servicesOffered) {
    sql += ` AND services_offered LIKE ?`;
    params.push(`%${servicesOffered}%`);
  }

  db.query(sql, params, (err, results) => {
    if (err) {
      console.error("Error fetching companies:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.status(200).json(results);
  });
});



// =======================================================
// Racing Post results diagnostic endpoint
// Example:
//   /api/racingpost_results?raceDate=2026-08-19&horse=PIAZZA
// =======================================================
app.get('/api/racingpost_results', (req, res) => {
  const raceDate = String(req.query.raceDate || '').trim();
  const horse = String(req.query.horse || '').trim();

  const where = [];
  const params = [];

  if (raceDate) {
    where.push('DATE(RaceDate) = ?');
    params.push(raceDate);
  }

  if (horse) {
    where.push(`
      UPPER(TRIM(REGEXP_REPLACE(Horse, '[[:space:]]*\\\\([A-Za-z]{2,4}\\\\)[[:space:]]*$', '')))
      =
      UPPER(TRIM(REGEXP_REPLACE(?, '[[:space:]]*\\\\([A-Za-z]{2,4}\\\\)[[:space:]]*$', '')))
    `);
    params.push(horse);
  }

  const sql = `
    SELECT
      RaceID,
      RaceDate,
      RaceTrack,
      RaceTime,
      RaceTitle,
      Position,
      Horse,
      HorseCountry,
      \`OR\`,
      TS,
      RPR,
      URL
    FROM racingpost_results
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY RaceDate DESC, RaceTime DESC, RaceID DESC, Position ASC
    LIMIT 500
  `;

  db.query(sql, params, (err, rows) => {
    if (err) {
      console.error('GET /api/racingpost_results error:', err);
      return res.status(500).json({ error: 'Database query failed' });
    }

    return res.status(200).json({
      data: rows,
      count: rows.length,
    });
  });
});

// =======================================================
// APIData_Table2 fast lookup routes
// Supports:
//   - single date:        /api/APIData_Table2?meetingDate=2026-06-18
//   - date range:         /api/APIData_Table2?startDate=2026-06-01&endDate=2026-06-18
//   - horse records:      /api/APIData_Table2/horse?horseName=Frankel&startDate=...&endDate=...
//   - sire records:       /api/APIData_Table2/sire?sireName=Galileo&startDate=...&endDate=...
//   - dam records:        /api/APIData_Table2/dam?damName=Kind&startDate=...&endDate=...
// Optional on all: limit, offset, order=asc|desc
// =======================================================

const normalizeApiDataDate = (value, endOfDay = false) => {
  if (!value) return null;

  const raw = String(value).trim();

  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return `${raw} ${endOfDay ? "23:59:59" : "00:00:00"}`;
  }

  // YYYY-MM-DD HH:mm:ss already
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(raw)) {
    return raw;
  }

  // ISO string fallback
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const yyyy = parsed.getFullYear();
    const mm = String(parsed.getMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${endOfDay ? "23:59:59" : "00:00:00"}`;
  }

  return null;
};

const getApiDataPaging = (req) => {
  const rawLimit = req.query.limit;
  const rawOffset = req.query.offset;

  const limit =
    rawLimit === undefined
      ? null
      : Math.max(1, Math.min(parseInt(rawLimit, 10) || 500, 5000));

  const offset =
    rawOffset === undefined ? 0 : Math.max(0, parseInt(rawOffset, 10) || 0);

  return { limit, offset };
};

/**
 * The index on APIData_Table2 that lets each runner's days off on a single
 * day's results answer from the index alone (results/indexes.mjs,
 * results/daysOff.mjs). It is added a few seconds after start where missing,
 * and tried again every ten minutes while the table is too busy to take it.
 * Until it is there, days off are left off.
 */
const loadDaysOff = () => import("./results/daysOff.mjs");
const loadTimeformOR = () => import("./results/timeformOR.mjs");
const loadOwnedNow = () => import("./results/ownedNow.mjs");
const loadIndexes = () => import("./results/indexes.mjs");
const loadOffspring = () => import("./results/offspring.mjs");

const indexState = () => ({ name: null, state: "checking", error: null, attempts: 0, since: new Date().toISOString() });
const apiIndexes = { daysOff: indexState() };
const daysOffIndex = apiIndexes.daysOff;

/** fn gets a query function on one connection of its own, closed after. */
const withOwnConnection = async (fn) => {
  const conn = await new Promise((resolve, reject) => db.getConnection((err, c) => (err ? reject(err) : resolve(c))));
  try {
    return await fn((sql, params) => new Promise((resolve, reject) =>
      conn.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))));
  } finally {
    // Closed rather than released: its session settings go with it.
    conn.destroy();
  }
};

const API_INDEX_RETRY_MS = 10 * 60 * 1000;
const API_INDEX_ATTEMPTS = 36;

const ensureApiIndexes = async ({ lockWaitSeconds } = {}) => {
  const [{ ensureIndex }, { INDEX_NAME, INDEX_COLUMNS }] = await Promise.all([loadIndexes(), loadDaysOff()]);
  const wanted = {
    daysOff: { name: INDEX_NAME, columns: INDEX_COLUMNS },
  };
  let again = false;
  for (const [key, { name, columns }] of Object.entries(wanted)) {
    const st = apiIndexes[key];
    if (st.state === "ready" || st.attempts >= API_INDEX_ATTEMPTS) continue;
    st.attempts += 1;
    st.state = "building";
    try {
      const { index } = await ensureIndex({ runQuery, withConnection: withOwnConnection, name, columns, lockWaitSeconds });
      Object.assign(st, { name: index, state: "ready", error: null, since: new Date().toISOString() });
    } catch (err) {
      Object.assign(st, { state: "failed", error: err.message, since: new Date().toISOString() });
      console.warn(`[indexes] ${name} not ready (attempt ${st.attempts}): ${err.message}`);
      if (st.attempts < API_INDEX_ATTEMPTS) again = true;
    }
  }
  if (again) setTimeout(ensureApiIndexes, API_INDEX_RETRY_MS);
};

setTimeout(() => ensureApiIndexes().catch((err) => console.warn("[indexes] not checked:", err.message)), 5000);

// An index still missing is built at night as well, when the table is quiet
// and a wait of a minute for its lock holds up nobody (indexes.mjs); the
// night's try starts the daytime count again, so a bad day never ends them.
{
  const cron = require("node-cron");
  cron.schedule("10 3 * * *", async () => {
    const { NIGHT_LOCK_WAIT_SECONDS } = await loadIndexes();
    for (const st of Object.values(apiIndexes)) if (st.state !== "ready") st.attempts = 0;
    await ensureApiIndexes({ lockWaitSeconds: NIGHT_LOCK_WAIT_SECONDS }).catch((err) => console.warn("[indexes] night build:", err.message));
  }, { timezone: "Europe/London" });
}

const attachDaysOff = async (rows) => {
  const { attachDaysOff: attach } = await loadDaysOff();
  return attach(rows, { runQuery, index: daysOffIndex.name });
};

app.get('/api/APIData_Table2/days-off-status', (req, res) => res.json(daysOffIndex));

// Each sire's and dam's horses, read a month at a time into memory
// (results/offspring.mjs), starting twenty seconds after start.
let offspring = null;
const getOffspring = async () => {
  if (!offspring) {
    const { createOffspring } = await loadOffspring();
    offspring = createOffspring({ runQuery });
  }
  return offspring;
};
setTimeout(() => getOffspring().then((o) => o.start(null)).catch(() => {}), 20000);

/**
 * Every user's home page lists, built ahead of time (home/builder.mjs) so the
 * page shows them at once: at 04:00 London, at 07:00 once the morning scrape
 * is in, every two hours to 21:00, a user's own a few seconds after they
 * change what they track, and once after a start if today's are not there.
 */
const loadHomeBuilder = () => import("./home/builder.mjs");
let homeBuilderPromise = null;
const homeBuilder = () => {
  if (!homeBuilderPromise) {
    homeBuilderPromise = loadHomeBuilder().then(({ createHomeBuilder }) =>
      createHomeBuilder({
        runQuery,
        // This server's own routes, so the lists are built from exactly what the page reads.
        fetchJson: async (path) => {
          const r = await fetch(`http://127.0.0.1:${port}${path}`);
          if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
          return r.json();
        },
        offspring: async (kind, names) => (names.length ? (await getOffspring()).lookup(kind, names) : {}),
      }));
    homeBuilderPromise.catch(() => { homeBuilderPromise = null; });
  }
  return homeBuilderPromise;
};

{
  const cron = require("node-cron");
  const round = (why) => homeBuilder().then((b) => b.buildAll(why)).catch((err) => console.warn("[home]", why, err.message));
  cron.schedule("0 4 * * *", () => round("04:00"), { timezone: "Europe/London" });
  cron.schedule("0 7-21/2 * * *", () => round("day"), { timezone: "Europe/London" });
  // After a start: build today's if they are not there, once the offspring list can answer.
  setTimeout(() => homeBuilder()
    .then(async (b) => { if (!(await b.builtToday())) await b.buildAll("start"); })
    .catch((err) => console.warn("[home] start:", err.message)), 90000);
}

/**
 * runners_merged: one row a runner across the six entry tables
 * (runners/build.mjs), so pages read the merge instead of making it on load
 * (21 December 2026: "run it in the background to merge data in the database
 * layer, not front end / page loads"). Built ten minutes before each home
 * round, at 03:30, and once after a start. The source tables are only read.
 */
const loadRunners = () => import("./runners/build.mjs");
const runnersMerged = { state: "not built", builtAt: null, counts: null, error: null };
const buildRunnersMerged = async (why) => {
  if (runnersMerged.state === "building") return;
  runnersMerged.state = "building";
  try {
    const { buildMergedRunners } = await loadRunners();
    const r = await buildMergedRunners(db);
    Object.assign(runnersMerged, { state: "ready", builtAt: r.builtAt, counts: r, error: null });
    console.log(`[runners] ${why}: ${r.rowsIn} rows in, ${r.runners} runners out, ${r.recordsFolded} records folded, ${r.ms} ms`);
  } catch (err) {
    Object.assign(runnersMerged, { state: "failed", error: err.message });
    console.warn("[runners]", why, err.message);
  }
};
{
  const cron = require("node-cron");
  cron.schedule("50 6-20/2 * * *", () => buildRunnersMerged("day"), { timezone: "Europe/London" });
  cron.schedule("30 3 * * *", () => buildRunnersMerged("night"), { timezone: "Europe/London" });
  setTimeout(() => buildRunnersMerged("start"), 60000);
}

// ?from=YYYY-MM-DD&to=YYYY-MM-DD&horse=Name&horses=A,B: merged runners, one a runner.
// POST the same as JSON for a long list of horses.
const runnerQuery = async (src) => {
  const { horseKey } = await import("./runners/sameRunner.mjs");
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : undefined);
  const list = [
    ...(Array.isArray(src.horses) ? src.horses : String(src.horses ?? "").split(",")),
    src.horse,
  ].map((h) => horseKey(h)).filter(Boolean);
  return { from: day(src.from), to: day(src.to), horseKeys: [...new Set(list)] };
};
const runnersRoute = (read) => async (req, res) => {
  try {
    const opts = await runnerQuery(req.method === "POST" ? req.body || {} : req.query);
    const mod = await loadRunners();
    return res.json({ builtAt: runnersMerged.builtAt, ...(await read(mod, opts)) });
  } catch (err) {
    console.error("[runners] read:", err.message);
    return res.status(503).json({ error: "Merged runners not ready", details: err.message });
  }
};
const readRows = (m, o) => m.readMergedRunners(db, o).then((data) => ({ data }));
// The six tables' shapes, every runner once, filed under the table that leads it.
const readFeeds = (m, o) => m.readMergedFeeds(db, o).then((tables) => ({ tables }));
app.get('/api/runners/merged', runnersRoute(readRows));
app.post('/api/runners/merged', runnersRoute(readRows));
app.get('/api/runners/feeds', runnersRoute(readFeeds));
app.post('/api/runners/feeds', runnersRoute(readFeeds));
app.get('/api/runners/status', (req, res) => res.json(runnersMerged));

// The user's lists as last built: { version, userId, day, builtAt, aux, dash }.
app.get('/api/home/dashboard', async (req, res) => {
  const user = String(req.query.user ?? "").trim();
  if (!user) return res.status(400).json({ error: "Missing user" });
  try {
    const b = await homeBuilder();
    const body = await b.readText(user);
    if (!body) {
      b.rebuildSoon(user);
      return res.status(404).json({ error: "Not built yet" });
    }
    res.set("Cache-Control", "no-store");
    // Sent as stored: it is JSON already, and parsing it to send it again cost time.
    return res.type("application/json").send(body);
  } catch (err) {
    console.error("[home] read:", err.message);
    return res.status(503).json({ error: "Could not read the lists just now.", details: err.message });
  }
});

app.get('/api/home/status', async (req, res) => {
  try {
    return res.json((await homeBuilder()).status());
  } catch (err) {
    return res.status(503).json({ error: err.message });
  }
});

app.get('/api/APIData_Table2/index-status', async (req, res) =>
  res.json({ ...apiIndexes, offspring: offspring ? offspring.status() : { state: "not started" } }));

// The horses each named sire and dam has had run, names only:
// /api/APIData_Table2/offspring?sire=Frankel&sire=Dubawi&dam=Kind
// gives { sires: { Frankel: [...], Dubawi: [...] }, dams: { Kind: [...] } }.
app.get('/api/APIData_Table2/offspring', async (req, res) => {
  const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]).map(String);
  const sires = list(req.query.sire);
  const dams = list(req.query.dam);
  if (!sires.length && !dams.length) {
    return res.status(400).json({ error: "Name at least one sire or dam: ?sire=...&dam=..." });
  }
  try {
    const o = await getOffspring();
    const [s, d] = await Promise.all([o.lookup("sire", sires), o.lookup("dam", dams)]);
    return res.json({ sires: s, dams: d });
  } catch (err) {
    console.error("[offspring]", err.message);
    return res.status(503).json({ error: "Could not read the horses just now; try again.", details: err.message });
  }
});

const runApiDataTable2Query = ({
  res,
  label,
  whereParts = [],
  params = [],
  startDate,
  endDate,
  limit,
  offset = 0,
  order = "desc",
  withDaysOff = false,
}) => {
  const startTime = Date.now();

  const normalizedStartDate = normalizeApiDataDate(startDate, false);
  const normalizedEndDate = normalizeApiDataDate(endDate, true);

  if (startDate && !normalizedStartDate) {
    return res.status(400).json({ error: "Invalid startDate. Use YYYY-MM-DD." });
  }

  if (endDate && !normalizedEndDate) {
    return res.status(400).json({ error: "Invalid endDate. Use YYYY-MM-DD." });
  }

  if (normalizedStartDate) {
    whereParts.push("a.meetingDate >= ?");
    params.push(normalizedStartDate);
  }

  if (normalizedEndDate) {
    whereParts.push("a.meetingDate <= ?");
    params.push(normalizedEndDate);
  }

  const safeOrder = String(order || "").toLowerCase() === "asc" ? "ASC" : "DESC";

  // Add Racing Post result ratings to each Timeform/APIData_Table2 row.
  //
  // Match:
  //   - normalized horse name
  //   - race date
  //   - official finishing position when available
  //
  // The subquery also collapses duplicate append uploads in
  // racingpost_results so a repeated daily scrape does not duplicate
  // Timeform rows in the API response.
  let query = `
    SELECT
      a.*,
      rp.rpOR AS racingPostOR,
      rp.rpTS AS racingPostSpeedFig,
      rp.rpRPR AS racingPostRPR,
      rp.rpRaceID AS racingPostRaceID,
      rp.rpRaceTrack AS racingPostRaceTrack,
      rp.rpRaceTime AS racingPostRaceTime
    FROM APIData_Table2 a
    LEFT JOIN (
      SELECT
        UPPER(
          TRIM(
            REGEXP_REPLACE(
              Horse,
              '[[:space:]]*\\\\([A-Za-z]{2,4}\\\\)[[:space:]]*$',
              ''
            )
          )
        ) AS matchHorseName,
        DATE(RaceDate) AS matchRaceDate,
        CAST(Position AS SIGNED) AS matchPosition,
        MAX(CAST(\`OR\` AS DECIMAL(10,2))) AS rpOR,
        MAX(CAST(TS AS DECIMAL(10,2))) AS rpTS,
        MAX(CAST(RPR AS DECIMAL(10,2))) AS rpRPR,
        MAX(CAST(RaceID AS CHAR)) AS rpRaceID,
        MAX(RaceTrack) AS rpRaceTrack,
        MAX(RaceTime) AS rpRaceTime
      FROM racingpost_results
      WHERE Horse IS NOT NULL
        AND RaceDate IS NOT NULL
      GROUP BY
        UPPER(
          TRIM(
            REGEXP_REPLACE(
              Horse,
              '[[:space:]]*\\\\([A-Za-z]{2,4}\\\\)[[:space:]]*$',
              ''
            )
          )
        ),
        DATE(RaceDate),
        CAST(Position AS SIGNED)
    ) rp
      ON rp.matchHorseName = UPPER(
        TRIM(
          REGEXP_REPLACE(
            a.horseName,
            '[[:space:]]*\\\\([A-Za-z]{2,4}\\\\)[[:space:]]*$',
            ''
          )
        )
      )
     AND rp.matchRaceDate = DATE(a.meetingDate)
     AND (
       rp.matchPosition IS NULL
       OR a.positionOfficial IS NULL
       OR rp.matchPosition = CAST(a.positionOfficial AS SIGNED)
     )
  `;

  if (whereParts.length) {
    query += ` WHERE ${whereParts.join(" AND ")} `;
  }

  query += ` ORDER BY a.meetingDate ${safeOrder}, a.scheduledTimeOfRaceLocal ${safeOrder}, a.raceNumber ${safeOrder} `;

  if (limit !== null && limit !== undefined) {
    query += ` LIMIT ? OFFSET ? `;
    params.push(limit, offset);
  }

  db.query(query, params, async (err, rows) => {
    const elapsed = (Date.now() - startTime) / 1000;
    console.log(`[APIData_Table2] ${label} returned ${rows?.length || 0} rows in ${elapsed.toFixed(3)}s`);

    if (err) {
      console.error(`[APIData_Table2] ${label} error:`, err);
      return res.status(500).json({ error: "Database error", details: err.message });
    }

    if (withDaysOff) await attachDaysOff(rows).catch((e) => console.warn("[days off] not added:", e.message));
    // The official rating each run carried (results/timeformOR.mjs).
    await loadTimeformOR()
      .then(({ attachTimeformOR }) => attachTimeformOR(rows, { runQuery }))
      .catch((e) => console.warn("[timeform OR] not added:", e.message));

    return res.status(200).json({
      data: rows,
      count: rows.length,
      page: {
        limit: limit ?? rows.length,
        offset,
        hasMore: limit !== null && limit !== undefined ? rows.length === limit : false,
        nextOffset: limit !== null && limit !== undefined ? offset + rows.length : rows.length,
      },
      filters: {
        startDate: normalizedStartDate,
        endDate: normalizedEndDate,
      },
    });
  });
};

app.get('/api/APIData_Table2/horse', (req, res) => {
  const { horseName, horseCode, startDate, endDate, order = "desc" } = req.query;
  const { limit, offset } = getApiDataPaging(req);

  if (!horseName || !String(horseName).trim()) {
    return res.status(400).json({ error: "Missing required query parameter: horseName" });
  }

  // A name is not a horse. Across 1,042 days of this table, 2,535 of 117,003
  // names -- about one in forty -- belong to more than one animal: City Of Gold
  // is a 2yo Wootton Bassett colt of Aidan O'Brien's (horseCode 651466) and
  // also a French horse of J. Boisnard's that ran at Pornichet in 2024
  // (602533). Asked for the name alone this route returns both, and a caller
  // that does not separate them shows one career made of two horses.
  //
  // horseCode is the warehouse's per-horse id. Passing it narrows the answer to
  // one horse; without it the behaviour is unchanged, because callers that do
  // their own splitting need every row to split.
  const whereParts = ["a.horseName = ?"];
  const params = [String(horseName).trim()];

  const code = String(horseCode ?? "").trim();
  if (code) {
    whereParts.push("a.horseCode = ?");
    params.push(code);
  }

  return runApiDataTable2Query({
    res,
    label: `horseName=${horseName}${code ? ` horseCode=${code}` : ""}`,
    whereParts,
    params,
    startDate,
    endDate,
    limit,
    offset,
    order,
  });
});

// Career rows for several horses in one request. The Review List needs these
// for every horse it shows and was asking one horse at a time: 41 requests
// pooled twelve at a time, each taking the best part of a second. Same rows,
// same shape and the same query helper as /api/APIData_Table2/horse, so the
// client groups the response by horseName and nothing else changes.
app.get('/api/APIData_Table2/horses', (req, res) => {
  const { startDate, endDate, order = "desc" } = req.query;
  const { limit, offset } = getApiDataPaging(req);

  const names = String(req.query.horseNames || "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean)
    .slice(0, 300);

  if (!names.length) {
    return res.status(400).json({ error: "Missing required query parameter: horseNames" });
  }

  return runApiDataTable2Query({
    res,
    label: `horseNames=${names.length} names`,
    whereParts: [`a.horseName IN (${names.map(() => "?").join(", ")})`],
    params: names,
    startDate,
    endDate,
    limit,
    offset,
    order,
  });
});

app.get('/api/entries_timeform/horse', (req, res) => {
  const { horseName } = req.query;

  if (!horseName) {
    return res.status(400).json({ error: "Missing required query parameter: horseName" });
  }

  const startTime = Date.now();

  const query = `
    SELECT horseName, sireName, damName, horseAge, horseColour, silkCode
    FROM Entries_Timeform
    WHERE horseName = ?;
  `;

  db.query(query, [horseName], (err, rows) => {
    const elapsed = (Date.now() - startTime) / 1000;
    console.log(`Entries_Timeform query for "${horseName}" took ${elapsed.toFixed(3)}s`);

    if (err) {
      console.error("Error fetching Entries_Timeform records:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({ data: rows });
  });
});

app.patch('/api/APIData_Table2/public_comments', (req, res) => {
  const { horseName, public_comments } = req.body;

  if (!horseName || !public_comments?.trim()) {
    return res.status(400).json({
      error: "horseName and public_comments are required",
    });
  }

  const query = `
    UPDATE APIData_Table2
    SET public_comments = CASE
      WHEN public_comments IS NULL OR TRIM(public_comments) = '' THEN ?
      ELSE CONCAT(public_comments, ' | ', ?)
    END
    WHERE horseName = ?
    ORDER BY meetingDate DESC
    LIMIT 1
  `;

  db.query(
    query,
    [public_comments.trim(), public_comments.trim(), horseName],
    (err, result) => {
      if (err) {
        console.error("Error updating public_comments:", err);
        return res.status(500).json({ error: "Database error" });
      }

      if (result.affectedRows === 0) {
        return res.status(404).json({ error: "Horse not found" });
      }

      res.status(200).json({
        message: "Public comment added to latest race",
        affectedRows: result.affectedRows,
      });
    }
  );
});

app.get('/api/APIData_Table2/sire', (req, res) => {
  const { sireName, startDate, endDate, order = "desc" } = req.query;
  const { limit, offset } = getApiDataPaging(req);

  if (!sireName || !String(sireName).trim()) {
    return res.status(400).json({ error: "Missing required query parameter: sireName" });
  }

  return runApiDataTable2Query({
    res,
    label: `sireName=${sireName}`,
    whereParts: ["a.sireName = ?"],
    params: [String(sireName).trim()],
    startDate,
    endDate,
    limit,
    offset,
    order,
  });
});

app.get('/api/APIData_Table2/dam', (req, res) => {
  const { damName, startDate, endDate, order = "desc" } = req.query;
  const { limit, offset } = getApiDataPaging(req);

  if (!damName || !String(damName).trim()) {
    return res.status(400).json({ error: "Missing required query parameter: damName" });
  }

  return runApiDataTable2Query({
    res,
    label: `damName=${damName}`,
    whereParts: ["a.damName = ?"],
    params: [String(damName).trim()],
    startDate,
    endDate,
    limit,
    offset,
    order,
  });
});

app.get('/api/APIData_Table2/owner', (req, res) => {
  const { ownerLatest, startDate, endDate, order = "desc" } = req.query;
  const { limit, offset } = getApiDataPaging(req);

  if (!ownerLatest || !String(ownerLatest).trim()) {
    return res.status(400).json({
      error: "Missing required query parameter: ownerLatest"
    });
  }

  return runApiDataTable2Query({
    res,
    label: `ownerLatest=${ownerLatest}`,
    whereParts: ["a.ownerLatest = ?"],
    params: [String(ownerLatest).trim()],
    startDate,
    endDate,
    limit,
    offset,
    order,
  });
});

app.get('/api/APIData_Table2/jockey', (req, res) => {
  const { jockeyLatest, startDate, endDate, order = "desc" } = req.query;
  const { limit, offset } = getApiDataPaging(req);

  if (!jockeyLatest || !String(jockeyLatest).trim()) {
    return res.status(400).json({
      error: "Missing required query parameter: jockeyLatest"
    });
  }

  return runApiDataTable2Query({
    res,
    label: `jockeyLatest=${jockeyLatest}`,
    whereParts: ["a.jockeyLatest = ?"],
    params: [String(jockeyLatest).trim()],
    startDate,
    endDate,
    limit,
    offset,
    order,
  });
});

app.get('/api/APIData_Table2', (req, res) => {
  const {
    meetingDate,
    startDate,
    endDate,
    horseName,
    sireName,
    damName,
    courseName,
    countryCode,
    order = "desc",
  } = req.query;

  const { limit, offset } = getApiDataPaging(req);

  const whereParts = [];
  const params = [];

  if (meetingDate) {
    const normalizedMeetingDateStart = normalizeApiDataDate(meetingDate, false);
    const normalizedMeetingDateEnd = normalizeApiDataDate(meetingDate, true);

    if (!normalizedMeetingDateStart || !normalizedMeetingDateEnd) {
      return res.status(400).json({ error: "Invalid meetingDate. Use YYYY-MM-DD." });
    }

    whereParts.push("a.meetingDate BETWEEN ? AND ?");
    params.push(normalizedMeetingDateStart, normalizedMeetingDateEnd);
  }

  if (horseName && String(horseName).trim()) {
    whereParts.push("a.horseName = ?");
    params.push(String(horseName).trim());
  }

  if (sireName && String(sireName).trim()) {
    whereParts.push("a.sireName = ?");
    params.push(String(sireName).trim());
  }

  if (damName && String(damName).trim()) {
    whereParts.push("a.damName = ?");
    params.push(String(damName).trim());
  }

  if (courseName && String(courseName).trim()) {
    whereParts.push("a.courseName = ?");
    params.push(String(courseName).trim());
  }

  if (countryCode && String(countryCode).trim()) {
    whereParts.push("a.countryCode = ?");
    params.push(String(countryCode).trim());
  }

  // Keep the old behavior safe: require at least one filter.
  // This prevents accidentally returning the full APIData_Table2 table.
  if (!whereParts.length && !startDate && !endDate) {
    return res.status(400).json({
      error: "Provide at least one filter: meetingDate, startDate/endDate, horseName, sireName, damName, courseName, or countryCode",
    });
  }

  return runApiDataTable2Query({
    res,
    label: "generic-filter",
    whereParts,
    params,
    startDate,
    endDate,
    limit,
    offset,
    order,
    // One day's runners: few enough to look each one's last run up.
    withDaysOff: Boolean(meetingDate),
  });
});



app.get('/api/APIData_Table2/previousPerformance', (req, res) => {
  const { horseName, meetingDate } = req.query;

  if (!horseName || !meetingDate) {
    return res.status(400).json({ error: "horseName and meetingDate are required" });
  }

  const query = `
    SELECT performanceRating
    FROM APIData_Table2
    WHERE horseName = ?
      AND meetingDate < ?
      AND performanceRating IS NOT NULL
    ORDER BY meetingDate DESC
    LIMIT 1;
  `;

  db.query(query, [horseName, meetingDate], (err, results) => {
    if (err) {
      console.error("Database error:", err);
      return res.status(500).json({ error: "Internal server error" });
    }

    if (results.length === 0) {
      return res.status(404).json({ message: "No previous performance rating found" });
    }

    res.json({ performanceRating: results[0].performanceRating });
  });
});


// app.get('/api/selected_horses', (req, res) => {
//   console.log("GET request received at /api/selected_horses");

//   // Extract user identifiers and sorting parameters
//   const { user_id, user, sortBy, order = 'asc' } = req.query;

//   if (!user_id && !user) {
//     return res.status(400).json({ error: "User ID or username is required" });
//   }

//   // Define valid columns for sorting
//   const validSortColumns = [
//     "HorseName", "Sire", "Dam", "Trainer", "Jockey", "Owner",
//     "Country", "Age", "Runs", "Wins", "Stakes_Wins", "Group_Wins", 
//     "Group_1_Wins", "Earnings"
//   ]; 

//   // Validate sorting column
//   const safeSortBy = sortBy && validSortColumns.includes(sortBy) ? sortBy : null;
//   const safeOrder = order.toLowerCase() === "desc" ? "DESC" : "ASC";

//   // Construct SQL query and parameters
//   let query = `SELECT * FROM selected_horses WHERE `;
//   let params = [];

//   if (user_id) {
//     query += ` user_id = ? `;
//     params.push(user_id);
//   } else if (user) {
//     query += ` user = ? `;
//     params.push(user);
//   }

//   if (safeSortBy) {
//     query += ` ORDER BY \`${safeSortBy}\` ${safeOrder}`;
//   }

//   console.log("Final Query:", query, "Params:", params);

//   db.query(query, params, (err, results) => {
//     if (err) {
//       console.error("Error fetching horses from the database:", err);
//       return res.status(500).json({ error: "Database error" });
//     }

//     console.log(`Horses fetched successfully for user ${user_id || user}: ${results.length} rows`);
//     res.status(200).json(results);
//   });
// });


// GET: Fetch all race logs for a specific user
app.get("/api/race_selection_log", (req, res) => {
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "User is required" });
  }

  const query = `SELECT * FROM race_selection_log WHERE user = ? ORDER BY meetingDate DESC`;

  db.query(query, [user], (err, results) => {
    if (err) {
      console.error("Error fetching race logs:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.status(200).json({ data: results });
  });
});


app.post("/api/sire_tracking", (req, res) => {
  const { sireName, correspondingHorses, user_id } = req.body;

  if (!sireName || !correspondingHorses || !user_id) {
    return res.status(400).json({ error: "Missing required fields." });
  }

  const query = `
    INSERT INTO sire_tracking (sireName, correspondingHorses, user_id)
    VALUES (?, ?, ?);
  `;

  db.query(query, [sireName, JSON.stringify(correspondingHorses), user_id], (err, results) => {
    if (err) {
      console.error("Error saving sire tracking:", err);
      return res.status(500).json({ error: "Database error." });
    }
    res.status(200).json({ message: "Sire tracking saved successfully!" });
  });
});


app.get("/api/sire_tracking", (req, res) => {
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "User is required" });
  }

  const query = `SELECT * FROM sire_tracking WHERE user_id = ? ORDER BY created_at DESC`;

  db.query(query, [user], (err, results) => {
    if (err) {
      console.error("Error fetching sire tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.status(200).json({ data: results });
  });
});


app.delete("/api/sire_tracking/:id", (req, res) => {
  const id = req.params.id;
  if (!id) return res.status(400).json({ error: "ID is required" });

  const query = `DELETE FROM sire_tracking WHERE id = ?`;

  db.query(query, [id], (err, result) => {
    if (err) {
      console.error("Error deleting sire tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Record not found" });
    }
    res.status(200).json({ message: "Sire tracking deleted successfully." });
  });
});





app.post("/api/dam_tracking", (req, res) => {
  const { damName, correspondingHorses, user_id } = req.body;

  if (!damName || !correspondingHorses || !user_id) {
    return res.status(400).json({ error: "Missing required fields." });
  }

  const query = `
    INSERT INTO dam_tracking (damName, correspondingHorses, user_id)
    VALUES (?, ?, ?);
  `;

  db.query(query, [damName, JSON.stringify(correspondingHorses), user_id], (err, results) => {
    if (err) {
      console.error("Error saving dam tracking:", err);
      return res.status(500).json({ error: "Database error." });
    }
    res.status(200).json({ message: "Dam tracking saved successfully!" });
  });
});


app.get("/api/dam_tracking", (req, res) => {
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "User is required" });
  }

  const query = `SELECT * FROM dam_tracking WHERE user_id = ? ORDER BY created_at DESC`;

  db.query(query, [user], (err, results) => {
    if (err) {
      console.error("Error fetching dam tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.status(200).json({ data: results });
  });
});


app.delete("/api/dam_tracking/:id", (req, res) => {
  const id = req.params.id;
  if (!id) return res.status(400).json({ error: "ID is required" });

  const query = `DELETE FROM dam_tracking WHERE id = ?`;

  db.query(query, [id], (err, result) => {
    if (err) {
      console.error("Error deleting dam tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Record not found" });
    }
    res.status(200).json({ message: "Dam tracking deleted successfully." });
  });
});




app.post("/api/owner_tracking", (req, res) => {
  const { ownerFullName, correspondingHorses, user_id } = req.body;

  if (!ownerFullName || !correspondingHorses || !user_id) {
    return res.status(400).json({ error: "Missing required fields." });
  }

  const query = `
    INSERT INTO owner_tracking (ownerFullName, correspondingHorses, user_id)
    VALUES (?, ?, ?);
  `;

  db.query(query, [ownerFullName, JSON.stringify(correspondingHorses), user_id], (err, results) => {
    if (err) {
      console.error("Error saving Owner tracking:", err);
      return res.status(500).json({ error: "Database error." });
    }
    res.status(200).json({ message: "Owner tracking saved successfully!" });
  });
});


// ---------------------------------------------------------------------------
// Who owns a horse now.
//
// Owner tracking stores `correspondingHorses`, a snapshot of horse names taken
// when the owner was tracked, and nothing ever revisited it -- so a horse sold
// on stayed on the list for good, and its entries kept arriving under the old
// owner. Fortification left Wathnan Racing for Spring Cottage Syndicate in
// August 2026 and was still being declared at Doncaster under Wathnan.
//
// The list it was built from, timeform_latest_by_horse, is stale as well: it
// still had Fortification and Underwriter under Wathnan while APIData_Table2 --
// refreshed daily -- had four newer runs each naming the new owner. Nothing in
// this repository writes that table, so the fix is to stop trusting it and read
// ownership off the runs themselves.
//
// Current owner = the owner named on the horse's most recent run that names one
// at all. That last clause matters: the French feed frequently records no
// owner, so "most recent run" alone would blank out a horse whose latest start
// was at Deauville.
// ---------------------------------------------------------------------------

/**
 * Of `names`, the horses whose current owner is `owner`. One query, bounded by
 * the names given, so it stays cheap enough to run on a page load.
 */
const OWNERSHIP_BATCH = 400;

function filterHorsesStillOwnedBy(owner, names, cb) {
  const wanted = [...new Set((names || []).map((n) => String(n || "").trim()).filter(Boolean))];
  const who = String(owner || "").trim();
  if (!wanted.length || !who) return cb(null, []);

  // In batches: one tracker here holds 2,900 horses under a single owner, and
  // a 2,900-placeholder IN clause is a query nobody wants to plan or send.
  const batches = [];
  for (let i = 0; i < wanted.length; i += OWNERSHIP_BATCH) {
    batches.push(wanted.slice(i, i + OWNERSHIP_BATCH));
  }

  const kept = new Set();
  let remaining = batches.length;
  let failed = false;

  // The latest run is found per horse (horseName and horseCode), so a
  // namesake's run can neither take a horse off this list nor put one on it
  // (results/ownedNow.mjs).
  loadOwnedNow()
    .then(({ latestOwnerRunsSql, namesStillOwnedBy }) => {
      for (const batch of batches) {
        db.query(latestOwnerRunsSql(batch.length), batch, (err, rows) => {
          if (failed) return;
          if (err) {
            failed = true;
            return cb(err);
          }
          for (const n of namesStillOwnedBy(rows, who, batch)) kept.add(n.toUpperCase());
          if (--remaining === 0) {
            // Keep the caller's spelling and order; the query decides membership only.
            cb(null, wanted.filter((n) => kept.has(n.toUpperCase())));
          }
        });
      }
    }, (err) => {
      // the module would not load; nothing has been sent, so this is the only answer
      failed = true;
      cb(err);
    });
}

// APIData_Table2 is refreshed once a day, so an owner's horses hold for half an
// hour: one visit reads them for the Tracker, the Dashboard and My Owners, and
// Godolphin's 2,300 take seconds to check. Callers asking while a check is
// running wait for that one.
const OWNED_NOW_TTL_MS = 30 * 60 * 1000;
const ownedNowCache = new Map();

/**
 * Every horse `owner` owns now: each horse with a run under the owner's name
 * whose most recent owner-bearing run still names them, alphabetically.
 *
 * This is what owner tracking means -- all three Track Owner buttons on the
 * site save the owner's whole list -- and it is read fresh rather than off the
 * saved snapshot, which could only ever lose horses. Earth Shot ran for Paul &
 * Sally Flatt until May 2026 and for Wathnan Racing from June; richardbrown1's
 * Wathnan Racing list, saved in February, never had her or 64 others Wathnan
 * has had runners with since, and their entries never reached his Tracker.
 */
function horsesOwnedNow(owner, cb) {
  const who = String(owner || "").trim();
  if (!who) return cb(null, []);

  // Owner names compare without case in the database, so they share a key.
  const key = who.toUpperCase();
  const hit = ownedNowCache.get(key);
  if (hit && Date.now() - hit.at < OWNED_NOW_TTL_MS) {
    if (hit.waiting) return hit.waiting.push(cb);
    return cb(null, hit.kept.slice());
  }

  const entry = { at: Date.now(), waiting: [cb], kept: null };
  ownedNowCache.set(key, entry);
  const done = (err, kept) => {
    const waiting = entry.waiting;
    entry.waiting = null;
    if (err) {
      if (ownedNowCache.get(key) === entry) ownedNowCache.delete(key);
    } else {
      entry.kept = kept;
    }
    for (const fn of waiting) fn(err || null, err ? undefined : kept.slice());
  };

  // Every horse this owner has ever had a runner with: an indexed lookup, and
  // a superset of what they hold now, which the latest-run check narrows.
  db.query(`SELECT DISTINCT horseName FROM APIData_Table2 WHERE ownerFullName = ?`, [who], (err, rows) => {
    if (err) return done(err);
    const names = (rows || []).map((r) => r.horseName).filter(Boolean);
    filterHorsesStillOwnedBy(who, names, (fErr, kept) => {
      if (fErr) return done(fErr);
      done(null, kept.slice().sort((a, b) => String(a).localeCompare(String(b))));
    });
  });
}

app.get("/api/owner_tracking", (req, res) => {
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "User is required" });
  }

  const query = `SELECT * FROM owner_tracking WHERE user_id = ? ORDER BY created_at DESC`;

  db.query(query, [user], async (err, results) => {
    if (err) {
      console.error("Error fetching owner tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }

    // Each owner's horses as they are now (horsesOwnedNow). The saved list is
    // kept only to count what has come and gone since it was taken.
    const ownedNow = (owner) =>
      new Promise((resolve) => horsesOwnedNow(owner, (oErr, kept) => resolve(oErr ? { error: oErr } : { kept })));

    const rows = await Promise.all(
      (results || []).map(async (row) => {
        let stored = [];
        try {
          stored = JSON.parse(row.correspondingHorses || "[]");
        } catch {
          stored = [];
        }
        if (!Array.isArray(stored)) stored = [];

        const { kept, error } = await ownedNow(row.ownerFullName);
        if (error) {
          // A failed check must not empty somebody's tracker: serve the
          // stored list and say so in the log.
          console.error("owner_tracking: ownership check failed:", error.message);
          return row;
        }
        const was = new Set(stored.map((n) => String(n || "").trim().toUpperCase()));
        const now = new Set(kept.map((n) => String(n).toUpperCase()));
        return {
          ...row,
          correspondingHorses: JSON.stringify(kept),
          storedHorseCount: stored.length,
          droppedHorseCount: [...was].filter((n) => n && !now.has(n)).length,
          addedHorseCount: [...now].filter((n) => !was.has(n)).length,
        };
      }),
    );

    res.status(200).json({ data: rows });
  });
});


app.delete("/api/owner_tracking/:id", (req, res) => {
  const id = req.params.id;
  if (!id) return res.status(400).json({ error: "ID is required" });

  const query = `DELETE FROM owner_tracking WHERE id = ?`;

  db.query(query, [id], (err, result) => {
    if (err) {
      console.error("Error deleting owner tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Record not found" });
    }
    res.status(200).json({ message: "Owner tracking deleted successfully." });
  });
});


// ==============================
// JOCKEY TRACKING ROUTES (UPDATED: NO HORSES)
// Table columns now assumed as:
// id, jockeyFullName, user_id, trackingDate, notes, created_at
// ==============================

// ✅ SAVE jockey tracking (NO correspondingHorses)
app.post("/api/jockey_tracking", (req, res) => {
  const { jockeyFullName, user_id, trackingDate, notes } = req.body;

  // ✅ Required fields
  if (!jockeyFullName || !user_id) {
    return res.status(400).json({ error: "Missing required fields: jockeyFullName, user_id" });
  }

  const query = `
    INSERT INTO jockey_tracking (jockeyFullName, user_id, trackingDate, notes)
    VALUES (?, ?, ?, ?);
  `;

  // If trackingDate not provided, store NULL (or you can default to NOW() in SQL)
  const trackingDateValue = trackingDate ? new Date(trackingDate) : null;
  const notesValue = notes ?? null;

  db.query(query, [jockeyFullName, user_id, trackingDateValue, notesValue], (err, results) => {
    if (err) {
      console.error("Error saving Jockey tracking:", err);
      return res.status(500).json({ error: "Database error." });
    }

    res.status(200).json({
      message: "Jockey tracking saved successfully!",
      id: results.insertId,
    });
  });
});

// ✅ FETCH jockey tracking for a user
app.get("/api/jockey_tracking", (req, res) => {
  const { user } = req.query;

  if (!user) {
    return res.status(400).json({ error: "User is required" });
  }

  const query = `
    SELECT *
    FROM jockey_tracking
    WHERE user_id = ?
    ORDER BY created_at DESC
  `;

  db.query(query, [user], (err, results) => {
    if (err) {
      console.error("Error fetching jockey tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    res.status(200).json({ data: results });
  });
});

// ✅ DELETE a jockey tracking record by id
app.delete("/api/jockey_tracking/:id", (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "ID is required" });

  const query = `DELETE FROM jockey_tracking WHERE id = ?`;

  db.query(query, [id], (err, result) => {
    if (err) {
      console.error("Error deleting jockey tracking:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Record not found" });
    }
    res.status(200).json({ message: "Jockey tracking deleted successfully." });
  });
});

// ✅ FETCH horses by ownerFullName
app.get("/api/timeform/owner", (req, res) => {
  const { ownerFullName } = req.query;

  if (!ownerFullName) {
    return res.status(400).json({ error: "ownerFullName is required" });
  }

  // timeform_latest_by_horse used to answer this on its own and is stale:
  // it had Fortification and Underwriter under Wathnan Racing months after
  // both had moved on, which is how they ended up on a tracker. Nothing in
  // this repository maintains it. horsesOwnedNow reads the runs instead.
  const owner = String(ownerFullName).trim();

  horsesOwnedNow(owner, (err, kept) => {
    if (err) {
      console.error("Error fetching horses by owner:", err);
      return res.status(500).json({ error: "Database error" });
    }
    if (!kept.length) return res.status(200).json({ count: 0, data: [] });

    // The silk is cosmetic and the stale table is still the only place it
    // lives, so it is looked up separately and its absence is not an error.
    const silks = `SELECT horseName, silkCode FROM timeform_latest_by_horse WHERE horseName IN (${kept.map(() => "?").join(", ")})`;
    db.query(silks, kept, (sErr, silkRows) => {
      const silkByName = new Map(
        (sErr ? [] : silkRows || []).map((r) => [String(r.horseName || "").toUpperCase(), r.silkCode]),
      );
      const data = kept.map((horseName) => ({
        horseName,
        silkCode: silkByName.get(String(horseName).toUpperCase()) ?? null,
      }));
      res.status(200).json({ count: data.length, data });
    });
  });
});


// ✅ FETCH horses by jockeyFullName
app.get("/api/timeform/jockey", (req, res) => {
  const { jockeyFullName } = req.query;

  if (!jockeyFullName) {
    return res.status(400).json({ error: "jockeyFullName is required" });
  }

  const query = `
    SELECT horseName, silkCode
    FROM timeform_latest_by_horse
    WHERE jockeyFullName = ?
    ORDER BY horseName ASC
  `;

  db.query(query, [jockeyFullName], (err, results) => {
    if (err) {
      console.error("Error fetching horses by jockey:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(200).json({
      count: results.length,
      data: results
    });
  });
});



// Dynamic field mapping based on table name
const tableFieldMap = {
  sire_profile: 'Sire',
  sire_profile_three: 'Sire',
  sire_profile_one: 'Sire',
  dam_profile: 'Sire',
  dam_profile_three: 'Sire',
  dam_profile_one: 'Sire',
  owner_profile: 'Sire',
  owner_profile_three: 'Sire',
  owner_profile_one: 'Sire',
  jockey_name_profile: 'Sire',
  jockey_name_profile_three: 'Sire',
  jockey_name_profile_one: 'Sire',
  trainer_name_profile: 'Sire',
  trainer_name_profile_three: 'Sire',
  trainer_name_profile_one: 'Sire',
  horse_names: 'Sire',
};



// app.get('/api/api_races', (req, res) => {
//   const { meetingDate } = req.query;

//   let dataQuery = `
//     SELECT * FROM api_races
//   `;
//   const params = [];

//   if (meetingDate) {
//     const startOfDay = `${meetingDate} 00:00:00`;
//     const endOfDay = `${meetingDate} 23:59:59`;
//     dataQuery += ` WHERE meetingDate BETWEEN ? AND ?`;
//     params.push(startOfDay, endOfDay);
//   }

//   db.query(dataQuery, params, (err, rows) => {
//     if (err) {
//       console.error("Database Error:", err);
//       return res.status(500).json({ error: "Database error" });
//     }

//     console.log(`Total records fetched for ${meetingDate}:`, rows.length);
//     res.json({ data: rows });
//   });
// });


app.get('/api/mareupdates', (req, res) => {
  console.log("GET request received at /api/mareupdates");

  const { sireName, page = 1, limit = 10 } = req.query;
  const offset = (page - 1) * limit;

  let query = `SELECT * FROM mareupdates`;
  let params = [];

  if (sireName) {
    query += " WHERE sireName LIKE ?";
    params.push(`%${sireName}%`);
  }

  query += ` LIMIT ? OFFSET ?`;
  params.push(Number(limit), Number(offset));

  db.query(query, params, (err, results) => {
    if (err) {
      console.error("Error fetching mare updates from the database:", err);
      return res.status(500).json({ error: "Database error" });
    }

    db.query(`SELECT COUNT(*) AS total FROM mareupdates${sireName ? " WHERE sireName LIKE ?" : ""}`, sireName ? [`%${sireName}%`] : [], (countErr, countResults) => {
      if (countErr) {
        console.error("Error counting mare updates:", countErr);
        return res.status(500).json({ error: "Database error" });
      }

      const totalPages = Math.ceil(countResults[0].total / limit);
      console.log(`Mare updates fetched successfully: ${results.length} rows`);

      res.status(200).json({ data: results, totalPages });
    });
  });
});


app.get('/api/userSearch', (req, res) => {
  const searchQuery = req.query.q;

  if (!searchQuery || searchQuery.trim().length === 0) {
    return res.status(400).json({ message: 'Missing search query.' });
  }

  const sql = `
    SELECT name, user_id, email 
    FROM UserAccounts 
    WHERE name LIKE ? OR user_id LIKE ?
    LIMIT 10
  `;

  const queryParam = `%${searchQuery.trim()}%`;

  db.query(sql, [queryParam, queryParam], (err, results) => {
    if (err) {
      console.error("User search error:", err);
      return res.status(500).json({ message: "Server error." });
    }

    return res.status(200).json({ results });
  });
});


app.post('/api/horse_tracking_shares', (req, res) => {
  const { owner_user_id, shared_with_user_id } = req.body;

  if (!owner_user_id || !shared_with_user_id) {
    return res.status(400).json({ message: 'Both owner_user_id and shared_with_user_id are required.' });
  }

  const checkQuery = `
    SELECT * FROM horse_tracking_shares 
    WHERE owner_user_id = ? AND shared_with_user_id = ?
  `;

  db.query(checkQuery, [owner_user_id, shared_with_user_id], (err, results) => {
    if (err) {
      console.error('Error checking existing share:', err);
      return res.status(500).json({ message: 'Database error.' });
    }

    if (results.length > 0) {
      return res.status(409).json({ message: 'Tracking already shared with this user.' });
    }

    const insertQuery = `
      INSERT INTO horse_tracking_shares (owner_user_id, shared_with_user_id)
      VALUES (?, ?)
    `;

    db.query(insertQuery, [owner_user_id, shared_with_user_id], (insertErr) => {
      if (insertErr) {
        console.error('Insert error:', insertErr);
        return res.status(500).json({ message: 'Failed to share tracking.' });
      }

      return res.status(201).json({ message: 'Tracking shared successfully.' });
    });
  });
});


app.get('/api/horse_tracking_shares', (req, res) => {
  console.log("GET /api/horse_tracking_shares hit");

  const sql = `
    SELECT 
      s.owner_user_id, 
      s.shared_with_user_id, 
      u1.name AS owner_name, 
      u2.name AS shared_with_name 
    FROM horse_tracking_shares s
    LEFT JOIN UserAccounts u1 ON s.owner_user_id = u1.user_id
    LEFT JOIN UserAccounts u2 ON s.shared_with_user_id = u2.user_id
    ORDER BY s.id DESC
  `;

  db.query(sql, (err, results) => {
    if (err) {
      console.error("Error fetching shared tracking records:", err);
      return res.status(500).json({ message: "Failed to fetch data." });
    }

    return res.status(200).json({ data: results });
  });
});



app.get('/api/dampedigree_ratings', (req, res) => {
  console.log("GET request received at /api/dampedigree_ratings");

  const { horseName, page = 1, limit = 10, sortBy, order = 'asc' } = req.query;
  const offset = (page - 1) * limit;

  // Define valid columns for sorting
  const validSortColumns = [
    "horseName", "sireName", "damName", "ownerFullName",
    "max_performanceRating_Target_Variable", "avg_performanceRating_Target_Variable"
  ];

  // Validate sorting column and order
  const safeSortBy = sortBy && validSortColumns.includes(sortBy) ? sortBy : null;
  const safeOrder = order.toLowerCase() === "desc" ? "DESC" : "ASC";

  let query = `SELECT * FROM dampedigree_ratings`;
  let params = [];

  // Apply filtering by horseName if provided
  if (horseName) {
    query += " WHERE horseName LIKE ?";
    params.push(`%${horseName}%`);
  }

  // Apply sorting if a valid column is provided
  if (safeSortBy) {
    query += ` ORDER BY \`${safeSortBy}\` ${safeOrder}`;
  }

  // Apply pagination
  query += ` LIMIT ? OFFSET ?`;
  params.push(Number(limit), Number(offset));

  console.log("Final Query:", query, "Params:", params);

  db.query(query, params, (err, results) => {
    if (err) {
      console.error("Error fetching dampedigree_ratings from the database:", err);
      return res.status(500).json({ error: "Database error" });
    }

    // Count total records for pagination
    const countQuery = `SELECT COUNT(*) AS total FROM dampedigree_ratings${horseName ? " WHERE horseName LIKE ?" : ""}`;
    const countParams = horseName ? [`%${horseName}%`] : [];

    db.query(countQuery, countParams, (countErr, countResults) => {
      if (countErr) {
        console.error("Error counting dampedigree_ratings:", countErr);
        return res.status(500).json({ error: "Database error" });
      }

      const totalPages = Math.ceil(countResults[0].total / limit);
      console.log(`Data fetched successfully: ${results.length} rows`);

      res.status(200).json({ data: results, totalPages });
    });
  });
});

app.get("/api/stallion-fee", (req, res) => {
  const sql = `
    SELECT *
    FROM stallion_fee
    ORDER BY stallion ASC
  `;

  db.query(sql, (err, rows) => {
    if (err) {
      console.error("stallion_fee database error:", err);

      return res.status(500).json({
        error: "Database fetch failed",
        details: err.message,
      });
    }

    return res.status(200).json({
      data: rows,
      count: rows.length,
    });
  });
});



// ============================================================
// HOT FORM / HOT RACES
// ============================================================
//
// GET /api/hot_form?days=28&minRunners=6
//
// Definition:
//   A race is "hot" according to what its ORIGINAL runners do AFTER that race.
//   For every runner in every race inside the requested window, this endpoint
//   finds later APIData_Table2 runs for the same horse and returns:
//
//     hotScore = (3 * subsequentWins) + subsequentPlaces
//
// IMPORTANT: subsequentPlaces includes finishing positions 1-3. Therefore a
// subsequent winner is also a subsequent placer, which matches the feature
// specification example where 2 subsequent runs can contain 1 win + 2 places.
//
// This is deliberately a derived API. There is NO `hot_form` MySQL table and
// the generic /api/:tableName route must never handle this URL.
// ============================================================

const HOT_FORM_SOURCE_TABLE = "APIData_Table2";

// Date-specific Hot Form cache. Each selected result date gets its own cache
// entry so moving between race days is fast without recalculating the same
// subsequent form over and over.
const HOT_FORM_CACHE_TTL_MS = 15 * 60 * 1000;
const hotFormCache = new Map();
const hotFormInFlight = new Map();

// The newest stored result date changes at most when fresh result data is loaded.
// Keep it separately cached so every Hot Form request does NOT scan/aggregate the
// whole results table just to rediscover the same horizon.
const HOT_FORM_HORIZON_CACHE_TTL_MS = 5 * 60 * 1000;
let hotFormHorizonCache = { createdAt: 0, latestResultDate: null };
let hotFormHorizonInFlight = null;

const HOT_FORM_DEFAULT_SCORE_THRESHOLD = 4;
const HOT_FORM_DEFAULT_MIN_RUNNERS_SINCE = 1;

const hotFormQuery = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.query(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });

// Fast, index-backed result-data horizon lookup.
// idx_apidata_meetingdate lets MySQL jump directly to the newest row instead of
// calculating MAX(meetingDate) across the table. Concurrent callers share the
// same promise and the result is cached for five minutes.
const getHotFormLatestResultDate = async () => {
  const now = Date.now();
  if (
    hotFormHorizonCache.latestResultDate &&
    now - hotFormHorizonCache.createdAt < HOT_FORM_HORIZON_CACHE_TTL_MS
  ) {
    return hotFormHorizonCache.latestResultDate;
  }

  if (hotFormHorizonInFlight) return hotFormHorizonInFlight;

  hotFormHorizonInFlight = (async () => {
    const rows = await hotFormQuery(`
      SELECT meetingDate
      FROM \`${HOT_FORM_SOURCE_TABLE}\`
      WHERE meetingDate IS NOT NULL
      ORDER BY meetingDate DESC
      LIMIT 1
    `);

    const latestResultDate = hotFormDateOnly(rows?.[0]?.meetingDate);
    hotFormHorizonCache = {
      createdAt: Date.now(),
      latestResultDate: latestResultDate || null,
    };
    return latestResultDate || null;
  })();

  try {
    return await hotFormHorizonInFlight;
  } finally {
    hotFormHorizonInFlight = null;
  }
};

const hotFormCleanText = (value) => String(value ?? "").trim();

const hotFormHorseKey = (value) =>
  hotFormCleanText(value)
    .replace(/\s*\([^)]*\)\s*$/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();

const hotFormDateOnly = (value) => {
  if (!value) return "";

  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return [
      value.getFullYear(),
      String(value.getMonth() + 1).padStart(2, "0"),
      String(value.getDate()).padStart(2, "0"),
    ].join("-");
  }

  const raw = String(value).trim();
  const direct = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (direct) return `${direct[1]}-${direct[2]}-${direct[3]}`;

  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "";

  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
};

const hotFormDateNumber = (value) => {
  const iso = hotFormDateOnly(value);
  if (!iso) return NaN;
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};

const hotFormDaysBetween = (fromDate, toDate) => {
  const from = hotFormDateNumber(fromDate);
  const to = hotFormDateNumber(toDate);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.max(0, Math.floor((to - from) / 86400000));
};

const hotFormNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const hotFormPosition = (row = {}) =>
  hotFormNumber(
    row.positionOfficial ??
      row.position ??
      row.Position ??
      row.finishingPosition ??
      row.finishPos
  );

const hotFormPerformanceRating = (row = {}) =>
  hotFormNumber(
    row.performanceRating ??
      row.timeformRating ??
      row.tfRating ??
      row.timeform
  );

const hotFormTimefigure = (row = {}) =>
  hotFormNumber(row.timefigure ?? row.TFig ?? row.tfig ?? row.timeformFigure);

const hotFormHorseName = (row = {}) =>
  hotFormCleanText(row.horseName ?? row.Horse ?? row.horse ?? row.HorseName);

const hotFormHorseCode = (row = {}) =>
  hotFormCleanText(
    row.horseCode ??
      row.horse_code ??
      row.HorseCode ??
      row.horseId ??
      row.horseID ??
      row.HorseID
  );

const hotFormRaceId = (row = {}) =>
  hotFormCleanText(
    row.raceId ??
      row.raceID ??
      row.RaceID ??
      row.race_id ??
      row.meetingRaceId
  );

const hotFormCourseName = (row = {}) =>
  hotFormCleanText(
    row.courseName ?? row.Course ?? row.course ?? row.raceTrack ?? row.Track
  );

const hotFormRaceTitle = (row = {}) =>
  hotFormCleanText(row.raceTitle ?? row.RaceTitle ?? row.raceName ?? row.Type);

const hotFormMeetingDate = (row = {}) =>
  hotFormDateOnly(
    row.meetingDate ?? row.raceDate ?? row.date ?? row.FixtureDate
  );

const hotFormRaceTime = (row = {}) =>
  hotFormCleanText(
    row.scheduledTimeOfRaceLocal ??
      row.scheduledTime ??
      row.raceTime ??
      row.RaceTime ??
      row.time
  );

const hotFormRaceKey = (row = {}) => {
  const raceId = hotFormRaceId(row);
  if (raceId) return `id:${raceId}`;

  // Fallback keeps the endpoint compatible with historical rows where raceId
  // is blank. Race time is included where available to avoid collisions.
  return [
    hotFormMeetingDate(row).toLowerCase(),
    hotFormCourseName(row).toLowerCase(),
    hotFormRaceTime(row).toLowerCase(),
    hotFormRaceTitle(row).toLowerCase(),
  ].join("__");
};

const hotFormDistinctRunnerCount = (rows = []) =>
  new Set(
    rows
      .map((row) => hotFormHorseKey(hotFormHorseName(row)))
      .filter(Boolean)
  ).size;

const hotFormPickFirst = (...values) =>
  values.find((value) => value !== null && value !== undefined && value !== "");

const buildHotFormData = (
  allRows = [],
  {
    minRunners = 6,
    sourceMeetingDate = null,
    hotScoreThreshold = HOT_FORM_DEFAULT_SCORE_THRESHOLD,
    minRunnersSince = HOT_FORM_DEFAULT_MIN_RUNNERS_SINCE,
  } = {}
) => {
  const rows = (Array.isArray(allRows) ? allRows : []).filter(
    (row) => hotFormMeetingDate(row) && hotFormHorseName(row)
  );

  // Every horse's runs in this 28-day (or requested) dataset, ordered oldest
  // first. Since target races are inside the same window, these rows contain
  // every possible subsequent run through today for those target races.
  const rowsByHorse = new Map();
  for (const row of rows) {
    const key = hotFormHorseKey(hotFormHorseName(row));
    if (!key) continue;
    if (!rowsByHorse.has(key)) rowsByHorse.set(key, []);
    rowsByHorse.get(key).push(row);
  }

  for (const horseRows of rowsByHorse.values()) {
    horseRows.sort(
      (a, b) => hotFormDateNumber(hotFormMeetingDate(a)) - hotFormDateNumber(hotFormMeetingDate(b))
    );
  }

  // Group original result rows back into races.
  const races = new Map();
  for (const row of rows) {
    const key = hotFormRaceKey(row);
    if (!key || key.replace(/_/g, "").trim() === "") continue;
    if (!races.has(key)) races.set(key, []);
    races.get(key).push(row);
  }

  const output = [];

  for (const [raceKey, raceRowsRaw] of races.entries()) {
    // Deduplicate any repeated copy of the same runner in the original race.
    const raceRunnerMap = new Map();
    for (const row of raceRowsRaw) {
      const horseKey = hotFormHorseKey(hotFormHorseName(row));
      if (!horseKey) continue;

      const current = raceRunnerMap.get(horseKey);
      if (!current) {
        raceRunnerMap.set(horseKey, row);
        continue;
      }

      // If duplicates exist, retain whichever row has the better usable TF
      // performanceRating, otherwise keep the first row.
      const currentRating = hotFormPerformanceRating(current);
      const candidateRating = hotFormPerformanceRating(row);
      if (
        candidateRating !== null &&
        (currentRating === null || candidateRating > currentRating)
      ) {
        raceRunnerMap.set(horseKey, row);
      }
    }

    const raceRows = [...raceRunnerMap.values()];
    if (!raceRows.length) continue;

    const first = raceRows[0];
    const raceDate = hotFormMeetingDate(first);
    const raceDateN = hotFormDateNumber(raceDate);
    if (!Number.isFinite(raceDateN)) continue;

    // When the endpoint is called for one selected race day, histories from
    // later dates are present only to calculate subsequent form. They must not
    // themselves become returned source races.
    if (sourceMeetingDate && raceDate !== sourceMeetingDate) continue;

    const distinctRunners = hotFormDistinctRunnerCount(raceRows);
    const declaredRunnerCount = Math.max(
      0,
      ...raceRows
        .map((row) => hotFormNumber(row.numberOfRunners ?? row.runners ?? row.Runners))
        .filter((n) => n !== null)
    );

    // Use actual distinct result rows first because subsequent-form matching
    // can only be performed for runners we actually hold. Fall back to the
    // declared number only if necessary.
    const runnerCount = distinctRunners || declaredRunnerCount;
    if (runnerCount < minRunners) continue;

    let subsequentWins = 0;
    let subsequentPlaces = 0;
    let runnersSinceRun = 0;

    const horses = raceRows
      .map((originalRow) => {
        const horseName = hotFormHorseName(originalRow);
        const horseKey = hotFormHorseKey(horseName);
        const history = rowsByHorse.get(horseKey) || [];

        // Strictly AFTER the original race date. Same-day rows are deliberately
        // excluded; horses should not receive subsequent-form credit on the same
        // date as the source race.
        const laterRuns = history.filter((laterRow) => {
          const laterDateN = hotFormDateNumber(hotFormMeetingDate(laterRow));
          return Number.isFinite(laterDateN) && laterDateN > raceDateN;
        });

        const horseSubsequentWins = laterRuns.filter(
          (row) => hotFormPosition(row) === 1
        ).length;

        // "Places" means finishing 1st, 2nd or 3rd. A winner is therefore also
        // a placer, consistent with the supplied product specification example.
        const horseSubsequentPlaces = laterRuns.filter((row) => {
          const p = hotFormPosition(row);
          return p !== null && p >= 1 && p <= 3;
        }).length;

        if (laterRuns.length > 0) runnersSinceRun += 1;
        subsequentWins += horseSubsequentWins;
        subsequentPlaces += horseSubsequentPlaces;

        return {
          horseName,
          horseCode: hotFormHorseCode(originalRow) || null,
          finishPos: hotFormPosition(originalRow),
          performanceRating: hotFormPerformanceRating(originalRow),
          timefigure: hotFormTimefigure(originalRow),
          subsequentRuns: laterRuns.length,
          subsequentWins: horseSubsequentWins,
          subsequentPlaces: horseSubsequentPlaces,
        };
      })
      .sort((a, b) => {
        const ap = Number.isFinite(Number(a.finishPos)) ? Number(a.finishPos) : 9999;
        const bp = Number.isFinite(Number(b.finishPos)) ? Number(b.finishPos) : 9999;
        return ap - bp || String(a.horseName).localeCompare(String(b.horseName));
      });

    const ratings = raceRows
      .map((row) => hotFormPerformanceRating(row))
      .filter((n) => n !== null && n !== 999 && n < 200);

    const winnerRow = raceRows.find((row) => hotFormPosition(row) === 1);
    const winnerRating = winnerRow ? hotFormPerformanceRating(winnerRow) : null;
    const topRating = ratings.length ? Math.max(...ratings) : null;

    const hotScore = 3 * subsequentWins + subsequentPlaces;
    const normalizedHotScore = runnersSinceRun > 0 ? hotScore / runnersSinceRun : 0;
    const isHot =
      hotScore >= hotScoreThreshold &&
      runnersSinceRun >= minRunnersSince;

    output.push({
      raceId: hotFormRaceId(first) || raceKey,
      raceTitle: hotFormRaceTitle(first),
      courseName: hotFormCourseName(first),
      meetingDate: raceDate,
      distance: hotFormPickFirst(
        hotFormNumber(first.distance),
        hotFormNumber(first.distanceFurlongs),
        hotFormNumber(first.Distance)
      ) ?? null,
      raceClass: hotFormPickFirst(
        first.raceClass,
        first.class,
        first.raceClassCode,
        first.Class
      ) ?? null,
      runners: runnerCount,
      runnersSinceRun,
      subsequentWins,
      subsequentPlaces,
      hotScore,
      normalizedHotScore: Number(normalizedHotScore.toFixed(3)),
      isHot,
      hotScoreThreshold,
      minRunnersSince,
      winnerRating:
        winnerRating !== null && winnerRating !== 999 && winnerRating < 200
          ? winnerRating
          : null,
      topRating,
      horses,
    });
  }

  // Denominator-aware ranking: points per runner who has actually run since is
  // the primary sort, then raw Hot Score, then number of runners who have run.
  return output.sort((a, b) => {
    if (b.normalizedHotScore !== a.normalizedHotScore) {
      return b.normalizedHotScore - a.normalizedHotScore;
    }
    if (b.hotScore !== a.hotScore) return b.hotScore - a.hotScore;
    if (b.runnersSinceRun !== a.runnersSinceRun) {
      return b.runnersSinceRun - a.runnersSinceRun;
    }
    return String(b.meetingDate).localeCompare(String(a.meetingDate));
  });
};

app.get("/api/hot_form", async (req, res) => {
  // This endpoint is intentionally DATE-SPECIFIC. The races page already has a
  // selected meetingDate, so loading the whole 28-day universe is unnecessary.
  // One small response is returned for the races on that selected date.
  const rawMeetingDate = String(req.query.meetingDate || "").trim();
  const rawMinRunners = Number.parseInt(req.query.minRunners, 10);
  const rawHotThreshold = Number.parseInt(req.query.hotThreshold, 10);
  const rawMinRunnersSince = Number.parseInt(req.query.minRunnersSince, 10);

  const minRunners = Number.isFinite(rawMinRunners)
    ? Math.max(1, Math.min(rawMinRunners, 50))
    : 6;

  const hotScoreThreshold = Number.isFinite(rawHotThreshold)
    ? Math.max(0, Math.min(rawHotThreshold, 1000))
    : HOT_FORM_DEFAULT_SCORE_THRESHOLD;

  const minRunnersSince = Number.isFinite(rawMinRunnersSince)
    ? Math.max(0, Math.min(rawMinRunnersSince, 50))
    : HOT_FORM_DEFAULT_MIN_RUNNERS_SINCE;

  // Accept YYYY-MM-DD only. Keeping the column bare in SQL allows MySQL to use
  // idx_apidata_meetingdate rather than wrapping meetingDate in DATE().
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rawMeetingDate)) {
    return res.status(400).json({
      error: "meetingDate is required in YYYY-MM-DD format",
    });
  }

  const cacheKey = [
    rawMeetingDate,
    minRunners,
    hotScoreThreshold,
    minRunnersSince,
  ].join("|");

  const cached = hotFormCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < HOT_FORM_CACHE_TTL_MS) {
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.status(200).json({
      ...cached.payload,
      meta: {
        ...cached.payload.meta,
        cache: "HIT",
      },
    });
  }

  // If two browser requests arrive together, let them share one calculation.
  if (hotFormInFlight.has(cacheKey)) {
    try {
      const payload = await hotFormInFlight.get(cacheKey);
      res.setHeader("Cache-Control", "private, max-age=60");
      return res.status(200).json({
        ...payload,
        meta: { ...payload.meta, cache: "SHARED" },
      });
    } catch (err) {
      console.error("❌ shared GET /api/hot_form failed:", err);
      return res.status(500).json({
        error: "Failed to calculate Hot Form",
        details: err.message,
        code: err.code || null,
      });
    }
  }

  const work = (async () => {
    // Establish the REAL result-data horizon using the cached, index-backed lookup.
    // Hot Form is judged against the newest result stored in APIData_Table2, not
    // today's calendar date.
    const latestResultDate = await getHotFormLatestResultDate();
    const coverageDays = latestResultDate
      ? hotFormDaysBetween(rawMeetingDate, latestResultDate)
      : 0;
    const hasLaterResults = Boolean(
      latestResultDate &&
      hotFormDateNumber(latestResultDate) > hotFormDateNumber(rawMeetingDate)
    );

    // Critical fast path: if this is the newest stored result day (or a newer
    // selected date), there cannot be any subsequent results yet. Return PENDING
    // immediately. We do NOT query the day's runners and we do NOT query horse
    // histories. The normal races endpoint already supplies the frontend race list.
    if (latestResultDate && !hasLaterResults) {
      return {
        data: [],
        meta: {
          meetingDate: rawMeetingDate,
          minRunners,
          hotScoreThreshold,
          minRunnersSince,
          source: HOT_FORM_SOURCE_TABLE,
          formula: "(3 * subsequentWins) + subsequentPlaces",
          placeDefinition: "finish position 1-3 inclusive",
          raceCount: null,
          formSinceRaceCount: 0,
          hotRaceCount: 0,
          latestResultDate,
          dataThroughDate: latestResultDate,
          coverageDays,
          hasLaterResults: false,
          analysisStatus: "PENDING_NO_LATER_RESULTS",
          sourceRows: 0,
          subsequentRows: 0,
          fastPath: true,
          generatedAt: new Date().toISOString(),
          cache: "MISS",
        },
      };
    }

    // Query 1: only the original result rows for the selected race date.
    const sourceSql = `
      SELECT
        horseName,
        horseCode,
        raceTitle,
        courseName,
        meetingDate,
        scheduledTimeOfRaceLocal,
        positionOfficial,
        performanceRating,
        timefigure,
        numberOfRunners,
        distance,
        raceClass
      FROM \`${HOT_FORM_SOURCE_TABLE}\`
      WHERE meetingDate >= ?
        AND meetingDate < DATE_ADD(?, INTERVAL 1 DAY)
      ORDER BY meetingDate ASC, courseName ASC, raceTitle ASC
    `;

    const sourceRows = await hotFormQuery(sourceSql, [rawMeetingDate, rawMeetingDate]);

    if (!sourceRows.length) {
      return {
        data: [],
        meta: {
          meetingDate: rawMeetingDate,
          minRunners,
          hotScoreThreshold,
          minRunnersSince,
          source: HOT_FORM_SOURCE_TABLE,
          formula: "(3 * subsequentWins) + subsequentPlaces",
          placeDefinition: "finish position 1-3 inclusive",
          raceCount: 0,
          formSinceRaceCount: 0,
          hotRaceCount: 0,
          latestResultDate: latestResultDate || null,
          dataThroughDate: latestResultDate || null,
          coverageDays,
          hasLaterResults,
          analysisStatus: hasLaterResults ? "READY" : "PENDING_NO_LATER_RESULTS",
          sourceRows: 0,
          subsequentRows: 0,
          generatedAt: new Date().toISOString(),
          cache: "MISS",
        },
      };
    }

    // Only horses from that day's qualifying source data can affect the answer.
    // The composite index (horseName, meetingDate) makes this query efficient.
    const horseNames = [
      ...new Set(
        sourceRows
          .map((row) => hotFormHorseName(row))
          .filter(Boolean)
      ),
    ];

    let subsequentRows = [];

    if (horseNames.length && hasLaterResults) {
      // Chunk to keep the IN() list comfortably bounded on large race days.
      const chunkSize = 250;
      for (let i = 0; i < horseNames.length; i += chunkSize) {
        const chunk = horseNames.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(",");

        const subsequentSql = `
          SELECT
            horseName,
            horseCode,
            raceTitle,
            courseName,
            meetingDate,
            scheduledTimeOfRaceLocal,
            positionOfficial,
            performanceRating,
            timefigure,
            numberOfRunners,
            distance,
            raceClass
          FROM \`${HOT_FORM_SOURCE_TABLE}\`
          WHERE horseName IN (${placeholders})
            AND meetingDate >= DATE_ADD(?, INTERVAL 1 DAY)
            AND meetingDate < DATE_ADD(?, INTERVAL 1 DAY)
          ORDER BY horseName ASC, meetingDate ASC
        `;

        const rows = await hotFormQuery(subsequentSql, [
          ...chunk,
          rawMeetingDate,
          latestResultDate,
        ]);
        subsequentRows.push(...rows);
      }
    }

    const calculatedData = buildHotFormData(
      [...sourceRows, ...subsequentRows],
      {
        minRunners,
        sourceMeetingDate: rawMeetingDate,
        hotScoreThreshold,
        minRunnersSince,
      }
    );

    const data = calculatedData.map((race) => {
      if (!hasLaterResults) {
        return {
          ...race,
          isHot: null,
          hotStatus: "PENDING",
          analysisStatus: "PENDING_NO_LATER_RESULTS",
          latestResultDate: latestResultDate || null,
          dataThroughDate: latestResultDate || null,
          coverageDays,
        };
      }

      return {
        ...race,
        hotStatus: race.isHot
          ? "HOT"
          : race.runnersSinceRun > 0
          ? "FORMING"
          : "NO_RUNNERS_SINCE",
        analysisStatus: "READY",
        latestResultDate: latestResultDate || null,
        dataThroughDate: latestResultDate || null,
        coverageDays,
      };
    });

    return {
      data,
      meta: {
        meetingDate: rawMeetingDate,
        minRunners,
        hotScoreThreshold,
        minRunnersSince,
        source: HOT_FORM_SOURCE_TABLE,
        formula: "(3 * subsequentWins) + subsequentPlaces",
        placeDefinition: "finish position 1-3 inclusive",
        raceCount: data.length,
        formSinceRaceCount: data.filter((race) => Number(race.runnersSinceRun) > 0).length,
        hotRaceCount: data.filter((race) => race.isHot === true).length,
        latestResultDate: latestResultDate || null,
        dataThroughDate: latestResultDate || null,
        coverageDays,
        hasLaterResults,
        analysisStatus: hasLaterResults ? "READY" : "PENDING_NO_LATER_RESULTS",
        sourceRows: sourceRows.length,
        subsequentRows: subsequentRows.length,
        generatedAt: new Date().toISOString(),
        cache: "MISS",
      },
    };
  })();

  hotFormInFlight.set(cacheKey, work);

  try {
    const payload = await work;
    hotFormCache.set(cacheKey, {
      createdAt: Date.now(),
      payload,
    });

    res.setHeader("Cache-Control", "private, max-age=60");
    return res.status(200).json(payload);
  } catch (err) {
    console.error("❌ GET /api/hot_form failed:", err);
    return res.status(500).json({
      error: "Failed to calculate Hot Form",
      details: err.message,
      code: err.code || null,
    });
  } finally {
    hotFormInFlight.delete(cacheKey);
  }
});


// -----------------------------------------------------
// GET /api/review_horse_actions
// The Action List: every saved action, newest first.
//
// This has to be declared ABOVE the generic /api/:tableName
// handler below, or that one matches "review_horse_actions"
// first and rejects it as an invalid table name. That is
// exactly what used to happen: the Action List's fetch always
// failed, the page quietly fell back to actions held in
// memory, and so the list looked right until you reloaded and
// then looked empty. Nothing was ever lost - the rows were in
// the table the whole time, there was simply no route that
// would read them back.
//
// Optional filters: userId, horseName, status, action, limit.
// -----------------------------------------------------
// The same person has signed actions under more than one id as the login
// changed: "Tom" and "TomWilson" are one person, "Stuart" and "StuartBoman"
// another. Filtering on the exact id alone hid a user's own older actions
// from them. Each group is matched as a whole, in either direction, so it
// does not matter which spelling is asked for or which one was stored.
// Add a row here if another id appears; nothing else needs to change.
const USER_ID_ALIASES = [
  ["tom", "tomwilson"],
  ["stuart", "stuartboman"],
];

const userIdGroup = (value) => {
  const wanted = String(value || "").trim().toLowerCase();
  if (!wanted) return [];
  const group = USER_ID_ALIASES.find((names) => names.includes(wanted));
  return group ? [...group] : [wanted];
};

app.get("/api/review_horse_actions", (req, res) => {
  const { userId, horseName, status, action } = req.query;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 5000);

  const where = [];
  const params = [];

  const userIds = userIdGroup(userId);
  if (userIds.length) {
    where.push(`LOWER(TRIM(user_id)) IN (${userIds.map(() => "?").join(", ")})`);
    params.push(...userIds);
  }
  if (String(horseName || "").trim()) {
    where.push("LOWER(TRIM(horse_name)) = LOWER(TRIM(?))");
    params.push(String(horseName).trim());
  }
  if (String(status || "").trim()) {
    where.push("LOWER(TRIM(action_status)) = LOWER(TRIM(?))");
    params.push(String(status).trim());
  }
  if (String(action || "").trim()) {
    where.push("LOWER(TRIM(action_assigned)) = LOWER(TRIM(?))");
    params.push(String(action).trim());
  }

  const sql = `
    SELECT
      id,
      user_id AS userId,
      user_id AS assignedBy,
      horse_name AS horseName,
      horse_code AS horseCode,
      action_assigned AS action,
      action_status AS status,
      action_note AS notes,
      DATE_FORMAT(assigned_at, '%Y-%m-%d %H:%i:%s') AS assignedAt,
      reason_to_track AS reasonToTrack,
      qualifying_reason AS qualifyingReason,
      DATE_FORMAT(meetingDate, '%Y-%m-%d') AS meetingDate,
      raceTitle,
      courseName,
      DATE_FORMAT(scheduledTimeOfRaceLocal, '%Y-%m-%d %H:%i:%s') AS scheduledTimeOfRaceLocal,
      performanceRating,
      sireName,
      damName,
      ownerFullName,
      trainerFullName,
      horseAge,
      horseGender,
      horseColour,
      silkCode,
      source,
      DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt,
      DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
    FROM review_horse_actions
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY assigned_at DESC, id DESC
    LIMIT ${limit}
  `;

  db.query(sql, params, (err, rows) => {
    if (err) {
      console.error("❌ Error listing review_horse_actions:", err);
      return res.status(500).json({ error: "Database error", details: err.message });
    }
    return res.status(200).json({ data: rows });
  });
});

// NOTE: these are declared above the generic /api/:tableName route below.
// Express matches in declaration order, so a single-segment path like
// /api/pedigree is otherwise swallowed by it and answers "Invalid table
// name" — which is exactly what it did in production until this moved.

// ---------------------------------------------------------------------------
// Pedigrees
//
// The frontend is a static deploy, so it cannot hold the pedigree source's API
// key: anything shipped to the browser is readable by anyone who opens dev
// tools. These two routes are the proxy — they hold the key, cache what comes
// back, and stand between the source and everyone using the site.
//
// The caching is not an optimisation, it is most of the point. A pedigree
// never changes, so a horse is fetched once ever and read from MySQL after
// that. Upstream calls are serialised through one queue with a 45-second gap
// (see pedigree/client.mjs), which is slower than a person clicking through
// the source's own website — deliberately, because it answered one request
// during development with "Site protection is currently blocking all proxies".
//
// The raw response is stored and returned. Normalising it into a grid and an
// inbreeding list happens in the frontend, which already has a tested module
// for it; a second normaliser here would drift from that one.
// ---------------------------------------------------------------------------
const loadPedigreeClient = () => import("./pedigree/client.mjs");
const loadPedigreeStore = () => import("./pedigree/store.mjs");
const loadPedigreeGrid = () => import("./pedigree/grid.mjs");
const loadLineage = () => import("./breeding/lineage.mjs");
const loadUpload = () => import("./pedigree/upload.mjs");
const loadFoals = () => import("./breeding/foals.mjs");
const loadBookings = () => import("./breeding/bookings.mjs");

loadPedigreeStore().then(({ CREATE_TABLE }) => {
  db.query(CREATE_TABLE, (err) => {
    if (err) console.error("pedigree_cache table check failed:", err.message);
  });
}).catch((err) => console.error("pedigree store failed to load:", err.message));

const queryOne = (sql, args) =>
  new Promise((resolve, reject) => {
    db.query(sql, args, (err, rows) => (err ? reject(err) : resolve(rows?.[0] ?? null)));
  });

const runQuery = (sql, args) =>
  new Promise((resolve, reject) => {
    db.query(sql, args, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

/**
 * A pedigree, from the cache where we have it and from the source where we do
 * not.
 *
 * `refresh=1` forces an upstream call. It exists for the case where a stored
 * payload is known to be wrong, not for routine use — a pedigree does not
 * change, and every forced call spends the source's patience.
 */
app.get("/api/pedigree", async (req, res) => {
  const name = (req.query.name ?? "").toString().trim();
  const ref = (req.query.ref ?? "").toString().trim() || null;
  const yearRaw = Number(req.query.year);
  const year = Number.isFinite(yearRaw) && yearRaw > 1700 ? yearRaw : null;
  const refresh = req.query.refresh === "1";

  if (!name && !ref) {
    return res.status(400).json({ error: "give a name, or a reference number" });
  }

  try {
    const store = await loadPedigreeStore();

    if (!refresh) {
      const q = store.findQuery({ name, year, ref });
      const hit = q ? await queryOne(q.sql, q.args) : null;
      if (hit) {
        return res.json({
          source: "cache",
          reference: hit.reference,
          fetched: hit.fetched_at,
          data: JSON.parse(hit.payload),
        });
      }
    }

    // A bare reference is not a query the source accepts.
    //
    // It answers "Provide horse_name, or horse_name with foaling_year, or
    // foaling_year with dam_name": the reference tells two horses of a name
    // apart, it does not identify one on its own. Worth refusing here rather
    // than upstream, because upstream costs a place in the queue and the better
    // part of a minute to be told the same thing — and most of the time it came
    // back as an opaque 500 instead, which is why this took a day to find.
    //
    // The cache above is not subject to this: there a reference is a primary
    // key and answers perfectly well by itself.
    if (!name && !(year && (req.query.dam ?? "").toString().trim())) {
      return res.status(400).json({
        error:
          "a reference alone cannot be looked up: give a name as well, or a foaling year and dam",
        needsName: true,
      });
    }

    const client = await loadPedigreeClient();

    // Arion's 5x5 grid, when Equineline will not answer for a named horse:
    // a rejected key, a throttle, or a horse the scraper does not find. Not
    // for a name the scraper could not settle (409): that choice is the
    // user's, and Arion would face the same namesakes.
    const country = (req.query.country ?? "").toString().trim() || null;
    const askedBy = (req.query.userId ?? "").toString().trim() || null;
    const viaArion = async (why) => {
      if (!name || (req.query.source ?? "") === "equineline") throw why;
      try {
        const grid = await arionGrid();
        return await grid.fetchGrid({ name, year, country, userId: askedBy });
      } catch (err2) {
        console.error("pedigree: Arion could not stand in:", err2.message);
        why.message = `${why.message}; Arion: ${err2.message}`;
        throw why;
      }
    };

    let source = "upstream";
    let payload;
    if ((req.query.source ?? "") === "arion") {
      payload = await (await arionGrid()).fetchGrid({ name, year, country, userId: askedBy });
      source = "arion";
    } else if (client.throttle.isBlocked) {
      // A caller that would sit behind a long queue is told so rather than
      // left hanging on a request that may take minutes to reach the front
      // — unless Arion can answer now.
      const wait = client.throttle.waitEstimateMs();
      const blocked = Object.assign(new Error("the pedigree source is throttling us; try again shortly"), { blocked: true, retryAfterSeconds: Math.ceil(wait / 1000) });
      payload = await viaArion(blocked);
      source = "arion";
    } else {
      try {
        payload = await client.getPedigree({ name, year, ref });
      } catch (err) {
        if (err?.ambiguous) throw err;
        payload = await viaArion(err);
        source = "arion";
      }
    }
    const row = store.rowFor(payload);
    if (row) {
      await runQuery(store.UPSERT, store.upsertArgs(row));
      forgetGrids();
    } else {
      // Returned but not cached: without a reference number there is no key to
      // file it under, and inventing one would collide two horses.
      console.warn("pedigree not cacheable (no reference):", name || ref);
    }
    return res.json({
      source,
      reference: row?.reference ?? null,
      cached: Boolean(row),
      data: payload,
    });
  } catch (err) {
    if (err?.unconfigured) {
      // A key the source rejects is said by name: until PARSE_API_KEY is
      // replaced on this server, nothing will work, and "lookup failed" for
      // every horse hid that for a day.
      if (err.rejectedKey) console.error("pedigree source:", err.message);
      return res.status(501).json({ error: err.rejectedKey ? err.message : "pedigree lookup is not configured on this server", rejectedKey: Boolean(err.rejectedKey) });
    }
    if (err?.blocked) {
      return res.status(503).json({ error: err.message, blocked: true, retryAfterSeconds: err.retryAfterSeconds ?? undefined });
    }
    // Which parse.bot resource answered, so a caller comparing the personal
    // scraper against the named Equineline API can tell them apart in the
    // response rather than by reading the server's environment.
    if (err?.ambiguous) {
      // The source names the horses it could have meant. They go back as data
      // as well as in its sentence, each with the reference number the next
      // request needs, so the page can offer the choice rather than guess.
      return res.status(409).json({
        error: err.message,
        ambiguous: true,
        count: err.count ?? null,
        matches: err.matches ?? [],
      });
    }
    console.error("pedigree lookup failed:", err.message);
    // Pass the source's own words through. "pedigree lookup failed" told a
    // reader nothing and told us nothing either: a horse the source does not
    // have, a scrape that came back empty and a service having a bad afternoon
    // all arrived as the same sentence, so there was no way to tell a wasted
    // retry from a worthwhile one. The key never appears in these messages —
    // it travels in a header, and this is the scraper describing a scrape.
    return res.status(502).json({
      error: "pedigree lookup failed",
      detail: String(err.message ?? "").slice(0, 300),
      scraper: process.env.PARSE_SCRAPER_ID || "default",
    });
  }
});

// ---------------------------------------------------------------------------
// Mares
//
// The starting point for every female is the Timeform results table: it holds
// every horse that has run, with its sex, sire, dam, foaling date and ratings,
// which is everything a mare needs to be found and identified.
//
// "Female" is BOTH 'f' and 'm'. Timeform records the sex as at the running, so
// a filly becomes a mare with age and the same horse carries different codes
// across her career: Enable's Arc run says 'm' while Treve, Zarkava and Ouija
// Board all say 'f'. Filtering on 'm' alone silently loses most of the best
// mares in the database, which looks exactly like a search that simply found
// nothing.
//
// One row per horse, not per run. A mare with forty starts must appear once,
// with her best figures rather than her latest, because a search result is a
// horse and a career is what identifies her.
// ---------------------------------------------------------------------------
const FEMALE_CODES = ["f", "m"];

db.query(
  `CREATE TABLE IF NOT EXISTS my_mares (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    horse_name VARCHAR(191) NOT NULL,
    name_key VARCHAR(191) NOT NULL,
    country_code VARCHAR(8),
    foaling_year SMALLINT NULL,
    sire_name VARCHAR(191),
    dam_name VARCHAR(191),
    best_rating SMALLINT NULL,
    pedigree_reference VARCHAR(32) NULL,
    note TEXT,
    added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user_mare (user_id, name_key, foaling_year),
    KEY idx_my_mares_user (user_id)
  )`,
  (err) => {
    if (err) return console.error("my_mares table check failed:", err.message);
    // The band, the season and the plan — the three things a mating pack
    // needs that a mare's identity row cannot carry. Chained off the table
    // check rather than fired beside it, because widening my_mares before it
    // exists is a race the pool would win on a cold database.
    loadMares()
      .then(({ ensureMareSchema }) => ensureMareSchema(runQuery))
      .catch((e) => console.error("mare schema check failed:", e.message));
    // Where a chart came from, and the foal it produced a year later. Both
    // are widenings of tables that already exist, so both are safe to apply
    // on every boot and both no-op once applied.
    loadUpload()
      .then(({ ensureUploadSchema }) => ensureUploadSchema(runQuery))
      .catch((e) => console.error("pedigree cache schema check failed:", e.message));
    loadFoals()
      .then(({ CREATE_FOALS }) => runQuery(CREATE_FOALS, []))
      .catch((e) => console.error("mare_foals table check failed:", e.message));
    // The season's book: rights and bookings, keyed by user like the mares.
    loadBookings()
      .then(({ ensureBookingsSchema }) => ensureBookingsSchema(runQuery))
      .catch((e) => console.error("bookings schema check failed:", e.message));
    // Matings notes, one per mare per season, and the text each save replaced.
    loadMareNotes()
      .then(({ ensureNotesSchema }) => ensureNotesSchema(runQuery))
      .catch((e) => console.error("mare notes schema check failed:", e.message));
  },
);

const loadMares = () => import("./breeding/mares.mjs");
const loadMareNotes = () => import("./breeding/mareNotes.mjs");
const loadDamTracking = () => import("./breeding/damTracking.mjs");
// a mare's description and pictures shared by every account that has her (breeding/sharedMares.mjs, 2 January 2027)
const loadSharedMares = () => import("./breeding/sharedMares.mjs");

// A mare's matings notes, every season's, for one user: ?mare=<name>&year=<foaling year>.
app.get("/api/mare-notes/:userId", async (req, res) => {
  try {
    const { mareKey, listNotes } = await loadMareNotes();
    const key = mareKey(req.query.mare, req.query.year);
    if (!key) return res.status(400).json({ error: "mare is required" });
    res.json({ mare: key, notes: await listNotes(runQuery, String(req.params.userId), key) });
  } catch (err) {
    console.error("mare notes read failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

// Save one season's note: { mare, year, season, body }.
app.put("/api/mare-notes/:userId", express.json({ limit: "256kb" }), async (req, res) => {
  try {
    const { readSave, saveNote } = await loadMareNotes();
    let save;
    try {
      save = readSave(req.body ?? {});
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    // who saved it: the person signed in, which differs from the profile while working in someone else's
    const by = String(req.get("X-Acting-User") || req.params.userId).slice(0, 64);
    res.json({ ok: true, note: await saveNote(runQuery, String(req.params.userId), { ...save, by }) });
  } catch (err) {
    console.error("mare notes write failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

// A mare's pedigree, fetched in the background the moment she is added, for
// every way she can be added. See breeding/pedigreeFetch.mjs.
let mareFetcher = null;
async function pedigreeFetcher() {
  if (!mareFetcher) {
    const { createMareFetcher } = await import("./breeding/pedigreeFetch.mjs");
    mareFetcher = createMareFetcher({ runQuery, queryOne, loadClient: loadPedigreeClient, loadStore: loadPedigreeStore, loadGrid: arionGrid, onHeld: mareChartHeld });
  }
  return mareFetcher;
}
/** Arion's 5x5 grid as a pedigree source: the client the Arion routes run, read into the cache's shape. */
let gridFetcher = null;
async function arionGrid() {
  if (!gridFetcher) {
    const { createGridFetcher } = await import("./arion/pedigreeGrid.mjs");
    gridFetcher = createGridFetcher({ loadArion: arion, log: console });
  }
  return gridFetcher;
}
/**
 * Her chart is held: the held-charts list is forgotten when it was just
 * written, so her page reads it at once, and her damsire is filled from the
 * chart where her row has none, so a chart rebuilt from her parents still
 * has a dam's side.
 */
async function mareChartHeld({ mare, reference, written }) {
  // forgotten when just written, or when the list kept was built before she was
  if (written || (gridsCache && !gridsCache.body?.horses?.[String(reference)])) forgetGrids();
  if (mare.damsire_name) return;
  const r = await queryOne("SELECT payload FROM pedigree_cache WHERE reference = ? LIMIT 1", [String(reference)]);
  if (!r?.payload) return;
  const { gridFromPayload } = await loadPedigreeGrid();
  const { damsireFromGrid } = await import("./breeding/pedigreeFetch.mjs");
  const damsire = damsireFromGrid(gridFromPayload(JSON.parse(r.payload)));
  if (damsire) await runQuery("UPDATE my_mares SET damsire_name = ? WHERE id = ? AND (damsire_name IS NULL OR damsire_name = '')", [damsire, mare.id]);
}

/** Start her fetch, and say "held" or "pending"; an add is never failed by it. */
async function fetchPedigreeFor(mareId, { ref = null, again = false, source = null } = {}) {
  try {
    const mare = await queryOne("SELECT id, user_id, horse_name, foaling_year, country_code, sire_name, dam_name, damsire_name, pedigree_reference FROM my_mares WHERE id = ? LIMIT 1", [mareId]);
    if (!mare) return null;
    return await (await pedigreeFetcher()).queue(mare, { ref, again, source });
  } catch (err) {
    console.error("mares: pedigree fetch not started:", err.message);
    return "failed";
  }
}
const pedigreeFetchStatus = (id) => mareFetcher?.statusOf(id) ?? null;

/** The same reduction the pedigree cache uses, so the two can be joined. */
const mareNameKey = (raw) =>
  String(raw ?? "")
    .trim()
    .replace(/^[*=$]+/, "")
    .replace(/\s*\([A-Za-z]{2,3}\)\s*$/, "")
    .toLowerCase()
    .replace(/['\u2019`\u00b4]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Find females in the Timeform data by name.
 *
 * Grouped by horse so one mare is one result. `MAX(performanceRating)` is her
 * best, not her most recent — a mare rated 115 once and 80 since is a 115 mare
 * for the purposes of finding her.
 *
 * ## Two passes, because one of them has to be cheap
 *
 * A prefix (`LIKE 'x%'`) can use the index on the name; a contains cannot, and
 * on a table of this size a leading wildcard turns every keystroke into a full
 * scan. But a prefix alone cannot find a mare by a word inside her name —
 * "in the hand" returns nothing for Cash in the Hand — which is exactly how
 * someone searches when they remember part of a name and not its first word.
 *
 * So: the prefix runs first and answers most searches on the index. Only when
 * it comes back short of the limit does the second pass look for the term at
 * the start of any *later* word (`LIKE '% x%'`), and it asks only for the rows
 * the first pass did not fill. A common prefix stays fast; an unusual fragment
 * pays for a scan once.
 *
 * Neither pass can find a mare who never ran, or whose races our feeds do not
 * cover. That is not a bug in the query and cannot be fixed by widening it:
 * the stud book is the other half of the answer, and the mares page searches
 * it separately.
 */
const MARE_SEARCH_SQL = `
    SELECT horseName AS horse_name,
           MAX(countryCode)          AS country_code,
           MAX(horseGender)          AS sex,
           MAX(sireName)             AS sire_name,
           MAX(damName)              AS dam_name,
           MAX(YEAR(foalingDate))    AS foaling_year,
           MAX(performanceRating)    AS best_rating,
           MAX(preRaceMasterRating)  AS best_master_rating,
           COUNT(*)                  AS runs,
           MAX(meetingDate)          AS last_run
      FROM APIData_Table2
     WHERE horseGender IN (?, ?)
       AND horseName LIKE ?
     GROUP BY horseName
     ORDER BY best_rating DESC, runs DESC
     LIMIT ?`;

/**
 * Horse name search for the Horse Profile page: every horse in the results
 * table, not only the ones the old `horse_names` summary holds. See
 * results/horseSearch.mjs for the passes and why.
 */
const loadHorseSearch = () => import("./results/horseSearch.mjs");

app.get("/api/horses/search", async (req, res) => {
  try {
    const { parseSearchParams, searchHorses, MIN_QUERY_LENGTH } = await loadHorseSearch();
    const { q, limit } = parseSearchParams(req.query);
    if (!q) return res.status(400).json({ error: `give at least ${MIN_QUERY_LENGTH} characters` });
    const body = await searchHorses(runQuery, q, limit);
    res.json(body);
  } catch (err) {
    console.error("horse search failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

app.get("/api/mares/search", (req, res) => {
  const q = (req.query.q ?? "").toString().trim();
  if (q.length < 2) return res.status(400).json({ error: "give at least two characters" });
  const limit = Math.min(Number(req.query.limit) || 25, 100);

  const send = (rows) =>
    res.json({
      count: rows.length,
      mares: rows.map((r) => ({ ...r, name_key: mareNameKey(r.horse_name) })),
    });

  const fail = (err) => {
    console.error("mare search failed:", err.message);
    return res.status(500).json({ error: "database error" });
  };

  db.query(MARE_SEARCH_SQL, [...FEMALE_CODES, `${q}%`, limit], (err, rows) => {
    if (err) return fail(err);
    if (rows.length >= limit) return send(rows);

    // The mid-name pass. `% q%` is the start of a later word, not any position
    // inside one: "ash" should not offer every horse with those letters buried
    // in the middle of a name.
    db.query(
      // Capped, because this is the pass that cannot use the index. Measured
      // on the live table: "the hand" took 75 seconds uncapped, which is past
      // the browser's own timeout — so a rare term did not read as a slow
      // search, it read as a broken one. Six seconds is the budget; over it,
      // MySQL interrupts the statement, the error handler below keeps the
      // prefix results, and the reader gets a fast partial answer instead of
      // no answer at all.
      MARE_SEARCH_SQL.replace("SELECT ", "SELECT /*+ MAX_EXECUTION_TIME(6000) */ "),
      // The full limit, not the shortfall: this pass can return rows the first
      // one already has, and asking only for the gap would leave it short after
      // de-duplication.
      [...FEMALE_CODES, `% ${q}%`, limit],
      (err2, more) => {
        if (err2) {
          // The expensive half failing — including being cut off at the cap
          // above — is not a reason to lose the cheap half.
          console.error("mare search (mid-name) failed:", err2.message);
          return send(rows);
        }
        const seen = new Set(rows.map((r) => r.horse_name));
        const merged = [...rows];
        for (const r of more) {
          if (merged.length >= limit) break;
          if (seen.has(r.horse_name)) continue;
          seen.add(r.horse_name);
          merged.push(r);
        }
        return send(merged);
      },
    );
  });
});

/**
 * One user's mares.
 *
 * Bare, this is the list the My Mares page has always read and the shape must
 * not change. With `?season=` it becomes the band index the user
 * works from, and each mare carries three more things:
 *
 *   season     what happened in that covering year - who she went to,
 *              whether she held, when she was last served, what she foaled
 *   previous   the year before, so "she was covered by X last year" is on the
 *              same row as "she is suggested for Y next year"
 *   plan       the latest mating plan for that season, as a summary
 *
 * They are attached rather than joined in SQL because a mare with no season
 * row and a mare with an empty one are different facts, and a LEFT JOIN
 * flattens both to nulls.
 */
app.get("/api/mares/:userId", async (req, res) => {
  const userId = String(req.params.userId);
  const client = (req.query.client ?? "").toString().trim();
  const seasonRaw = Number(req.query.season);
  const season = Number.isFinite(seasonRaw) && seasonRaw > 1900 ? seasonRaw : null;

  try {
    const where = ["user_id = ?"];
    const args = [userId];
    if (client) {
      where.push("client_name = ?");
      args.push(client);
    }
    const mares = await runQuery(
      `SELECT * FROM my_mares WHERE ${where.join(" AND ")} ORDER BY horse_name ASC`,
      args,
    );
    // a description another account wrote for the same mare shows on this account's row too (2 January 2027: "ensure
    // any notes, descriptions, pictures of mares are shared across all accounts")
    await (await loadSharedMares()).fillDescriptions(runQuery, mares).catch((e) => console.warn("[my_mares] shared descriptions:", e.message));
    if (!season || !mares.length) {
      return res.json({ count: mares.length, mares: mares.map((m) => ({ ...m, pedigreeFetch: pedigreeFetchStatus(m.id) })) });
    }

    const ids = mares.map((m) => m.id);
    const holes = ids.map(() => "?").join(", ");
    const [seasons, plans, held] = await Promise.all([
      runQuery(
        `SELECT * FROM mare_seasons WHERE mare_id IN (${holes}) AND season IN (?, ?)`,
        [...ids, season, season - 1],
      ).catch(() => []),
      // The newest version of each mare's plan for the season. Ordered so the
      // first row per mare wins; the map below keeps it.
      runQuery(
        `SELECT mare_id, id, season, version, status, author, preferences, updated_at
           FROM mating_plans WHERE mare_id IN (${holes}) AND season = ?
          ORDER BY mare_id, version DESC`,
        [...ids, season],
      ).catch(() => []),
      // Two ways a mare can have a chart, and the second is the common one.
      //
      // `pedigree_reference` is exact and is what a mare added through the
      // pedigree search carries. A mare who arrived from a seed or a client's
      // index has no reference at all, and the warming script that later
      // fetches her chart writes it into the cache under her name and year
      // without ever coming back to her row. So a band read on the reference
      // alone reports "no chart" for every mare the user has just spent a
      // night warming — which is the one moment the answer matters, because
      // it is what decides whether a report can draw a grid.
      //
      // Name and year together, which is the rule `findQuery` uses: a name on
      // its own is not an identity, and two horses of the same name foaled in
      // different years are different horses.
      runQuery(
        `SELECT reference, name_key, foaling_year FROM pedigree_cache
          WHERE reference IN (${
            mares.filter((m) => m.pedigree_reference).map(() => "?").join(", ") || "NULL"
          })
             OR name_key IN (${mares.map(() => "?").join(", ") || "NULL"})`,
        [
          ...mares.filter((m) => m.pedigree_reference).map((m) => String(m.pedigree_reference)),
          ...mares.map((m) => String(m.name_key ?? "")),
        ],
      ).catch(() => []),
    ]);

    const byMare = new Map();
    for (const s of seasons) {
      const at = byMare.get(s.mare_id) ?? {};
      at[s.season] = s;
      byMare.set(s.mare_id, at);
    }
    const planOf = new Map();
    for (const p of plans) {
      if (planOf.has(p.mare_id)) continue;
      planOf.set(p.mare_id, { ...p, preferences: parseJsonCol(p.preferences) });
    }
    const heldRefs = new Set(held.map((h) => String(h.reference)));
    // Keyed on name and year, and only where the year is known on both sides.
    // A chart with no foaling year against a mare with no foaling year is two
    // unknowns agreeing, which is not a match.
    const byNameYear = new Map();
    for (const h of held) {
      if (h.foaling_year === null || h.foaling_year === undefined) continue;
      byNameYear.set(`${h.name_key}|${h.foaling_year}`, String(h.reference));
    }
    const chartFor = (m) => {
      if (m.pedigree_reference && heldRefs.has(String(m.pedigree_reference))) {
        return String(m.pedigree_reference);
      }
      if (!m.foaling_year) return null;
      return byNameYear.get(`${m.name_key}|${m.foaling_year}`) ?? null;
    };

    // Adopt the reference onto the mare, once, so the link is exact from here
    // on and the next read does not have to match on a name at all. After the
    // response: the answer does not depend on the write, and a write that
    // fails must not cost the user their band.
    const adopt = mares
      .filter((m) => !m.pedigree_reference && chartFor(m))
      .map((m) => [chartFor(m), m.id]);
    if (adopt.length) {
      setImmediate(() => {
        Promise.all(
          adopt.map(([ref, id]) =>
            runQuery("UPDATE my_mares SET pedigree_reference = ? WHERE id = ? AND pedigree_reference IS NULL", [ref, id])
              .catch(() => null),
          ),
        ).then(() => console.log(`mares: linked ${adopt.length} newly warmed pedigree(s) to their mare`));
      });
    }

    res.json({
      count: mares.length,
      season,
      mares: mares.map((m) => ({
        ...m,
        season: byMare.get(m.id)?.[season] ?? null,
        previous: byMare.get(m.id)?.[season - 1] ?? null,
        plan: planOf.get(m.id) ?? null,
        pedigreeReference: m.pedigree_reference ?? chartFor(m),
        pedigreeHeld: Boolean(chartFor(m)),
        pedigreeFetch: pedigreeFetchStatus(m.id),
      })),
    });
  } catch (err) {
    console.error("my_mares read failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/**
 * Add a mare, or fold new facts onto one already held.
 *
 * Two identity traps, both met in production and both handled here rather
 * than by the caller:
 *
 * **A blank foaling year is not a year.** The unique key is
 * (user_id, name_key, foaling_year), so a mare stored with 0 because our
 * results feed did not know her age cannot be reached by an upsert carrying
 * her real year — it writes a second row for the same horse. When the body
 * gives no year, an existing row of that name is found first and updated by
 * id; when it gives one and a yearless row exists, that row is adopted rather
 * than duplicated.
 *
 * **A seeded field must never blank a typed one.** Every column the user can
 * edit is written with COALESCE(VALUES(x), x), so re-running an import fills
 * gaps and overwrites nothing with null.
 */
app.post("/api/mares", express.json(), async (req, res) => {
  const b = req.body ?? {};
  const userId = (b.userId ?? "").toString().trim();
  const horseName = (b.horseName ?? "").toString().trim();
  if (!userId || !horseName) {
    return res.status(400).json({ error: "userId and horseName are required" });
  }
  const nameKey = mareNameKey(horseName);
  const yearRaw = Number(b.foalingYear);
  const year = Number.isFinite(yearRaw) && yearRaw > 1900 ? yearRaw : null;
  const str = (v) => {
    const s = v === undefined || v === null ? "" : String(v).trim();
    return s === "" ? null : s;
  };
  const rating = Number.isFinite(Number(b.bestRating)) ? Number(b.bestRating) : null;

  try {
    // Which row, if any, is already this mare: the exact key first, then any
    // row of the name whose year is unset or agrees.
    const existing = await runQuery(
      "SELECT id, foaling_year FROM my_mares WHERE user_id = ? AND name_key = ?",
      [userId, nameKey],
    );
    const mine =
      existing.find((r) => Number(r.foaling_year) === Number(year)) ??
      existing.find((r) => !r.foaling_year) ??
      (year === null ? existing[0] : null) ??
      null;

    // The band's client id, where the user keeps that client on the Client
    // List. Absent is fine: the name is what groups a band.
    let clientId = Number.isFinite(Number(b.clientId)) ? Number(b.clientId) : null;
    const clientName = str(b.clientName);
    if (clientName && clientId === null) {
      const found = await queryOne(
        "SELECT id FROM bloodstock_clients WHERE user_id = ? AND name = ? LIMIT 1",
        [userId, clientName],
      ).catch(() => null);
      if (found) clientId = found.id;
    }

    const fields = {
      horse_name: horseName,
      country_code: str(b.countryCode),
      sire_name: str(b.sireName),
      dam_name: str(b.damName),
      damsire_name: str(b.damsireName),
      client_name: clientName,
      client_id: clientId,
      location: str(b.location),
      physical: str(b.physical),
      best_rating: rating,
      pedigree_reference: str(b.pedigreeReference),
      note: str(b.note),
    };
    const role = str(b.role);

    if (mine) {
      const sets = Object.keys(fields).map((k) => `${k} = COALESCE(?, ${k})`);
      const args = Object.values(fields);
      if (year !== null) { sets.push("foaling_year = ?"); args.push(year); }
      if (role) { sets.push("role = ?"); args.push(role); }
      await runQuery(`UPDATE my_mares SET ${sets.join(", ")} WHERE id = ?`, [...args, mine.id]);
      if (fields.physical) await (await loadSharedMares()).shareDescription(runQuery, mine.id, fields.physical).catch(() => {});
      return res.json({ ok: true, id: mine.id, updated: true, pedigree: await fetchPedigreeFor(mine.id) });
    }

    const result = await runQuery(
      `INSERT INTO my_mares
         (user_id, horse_name, name_key, country_code, foaling_year, sire_name, dam_name,
          damsire_name, client_name, client_id, location, physical, role, best_rating,
          pedigree_reference, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId, horseName, nameKey, fields.country_code, year, fields.sire_name, fields.dam_name,
        fields.damsire_name, fields.client_name, fields.client_id, fields.location,
        fields.physical, role || "broodmare", fields.best_rating,
        fields.pedigree_reference, fields.note,
      ],
    );
    const id = result?.insertId ?? null;
    if (id && fields.physical) await (await loadSharedMares()).shareDescription(runQuery, id, fields.physical).catch(() => {});
    // A new mare is tracked as a dam too, so her progeny reach the home page as they run (breeding/damTracking.mjs).
    // A failure here leaves the mare saved and says so in the log; the home lists are rebuilt for the user after.
    const damTracked = await loadDamTracking().then(({ trackMareAsDam }) => trackMareAsDam({ runQuery, userId, horseName })).catch((err) => {
      console.warn("[my_mares] dam tracking for", horseName, "failed:", err.message);
      return "failed";
    });
    if (damTracked === "added") homeBuilder().then((hb) => hb.rebuildSoon(userId)).catch(() => {});
    res.status(201).json({ ok: true, id, created: true, damTracked, pedigree: id ? await fetchPedigreeFor(id) : null });
  } catch (err) {
    console.error("my_mares insert failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/** Edit a mare's identity or her place in a band. */
app.patch("/api/mares/:userId/:id", express.json(), async (req, res) => {
  const b = req.body ?? {};
  const str = (v) => {
    if (v === undefined) return undefined;
    const s = v === null ? "" : String(v).trim();
    return s === "" ? null : s;
  };
  const map = {
    horse_name: str(b.horseName),
    country_code: str(b.countryCode),
    sire_name: str(b.sireName),
    dam_name: str(b.damName),
    damsire_name: str(b.damsireName),
    client_name: str(b.clientName),
    location: str(b.location),
    physical: str(b.physical),
    role: str(b.role),
    note: str(b.note),
    pedigree_reference: str(b.pedigreeReference),
  };
  const sets = [];
  const args = [];
  for (const [column, value] of Object.entries(map)) {
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    args.push(value);
  }
  if (b.foalingYear !== undefined) {
    const y = Number(b.foalingYear);
    sets.push("foaling_year = ?");
    args.push(Number.isFinite(y) && y > 1900 ? y : null);
  }
  if (map.horse_name !== undefined && map.horse_name !== null) {
    sets.push("name_key = ?");
    args.push(mareNameKey(map.horse_name));
  }
  if (b.bestRating !== undefined) {
    const r = Number(b.bestRating);
    sets.push("best_rating = ?");
    args.push(Number.isFinite(r) ? r : null);
  }
  if (!sets.length) return res.status(400).json({ error: "nothing to update" });

  try {
    const result = await runQuery(
      `UPDATE my_mares SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`,
      [...args, String(req.params.userId), Number(req.params.id)],
    );
    if (!result?.affectedRows) return res.status(404).json({ error: "no such mare for this user" });
    // her description is every account's: the same mare on another account's list takes it too
    if (map.physical !== undefined) await (await loadSharedMares()).shareDescription(runQuery, Number(req.params.id), map.physical).catch((e) => console.warn("[my_mares] share description:", e.message));
    res.json({ ok: true });
  } catch (err) {
    console.error("my_mares patch failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * The bands a user keeps, counted.
 *
 * Declared above `/api/mares/:userId/:id` so "bands" is read as the word it
 * is rather than as a mare's id.
 */
/* ---------------------------------------------------- stallion and mare videos */
// A video against a stallion's or a mare's profile (20 November 2026), kept in
// the database a 4 MB piece at a time and played back a byte range at a time.
// See breeding/videos.mjs.
let videosApi = null;
async function videos() {
  if (!videosApi) {
    const { createVideos } = await import("./breeding/videos.mjs");
    videosApi = createVideos({ runQuery });
  }
  return videosApi;
}
const sendVideo = (res, out) => (out.error ? res.status(out.status).json({ error: out.error }) : res.json(out.body));

app.put("/api/videos/:id/chunks/:n", express.raw({ type: "application/octet-stream", limit: "5mb" }), async (req, res) => {
  try {
    return sendVideo(res, await (await videos()).putChunk({ id: req.params.id, n: req.params.n, body: Buffer.isBuffer(req.body) ? req.body : null, userId: req.query.userId ?? null }));
  } catch (err) {
    console.error("video piece:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/videos/:id/finish", express.json({ limit: "16kb" }), async (req, res) => {
  try {
    return sendVideo(res, await (await videos()).finish({ id: req.params.id, userId: req.body?.userId ?? null }));
  } catch (err) {
    console.error("video finish:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

// after finish, which /api/videos/:kind/:subjectId would otherwise take
app.post("/api/videos/:kind/:subjectId", express.json({ limit: "16kb" }), async (req, res) => {
  try {
    const b = req.body ?? {};
    return sendVideo(res, await (await videos()).start({ kind: req.params.kind, subjectId: req.params.subjectId, name: b.name ?? null, title: b.title ?? null, type: b.type, bytes: b.bytes, userId: b.userId ?? null }));
  } catch (err) {
    console.error("video start:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/videos/:id/stream", async (req, res) => {
  try {
    const out = await (await videos()).stream({ id: req.params.id, userId: req.query.userId ?? null, range: req.headers.range ?? null });
    if (out.error) {
      if (out.headers) res.set(out.headers);
      return res.status(out.status).json({ error: out.error });
    }
    res.status(out.status).set(out.headers);
    for await (const part of out.parts()) {
      if (!res.write(part)) await new Promise((r) => res.once("drain", r));
      if (res.destroyed) return undefined;
    }
    return res.end();
  } catch (err) {
    console.error("video stream:", err.message);
    if (!res.headersSent) return res.status(500).json({ error: err.message });
    return res.end();
  }
});

// after the stream route, which /api/videos/:kind/:subjectId would otherwise take
app.get("/api/videos/:kind/:subjectId", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return sendVideo(res, await (await videos()).list({ kind: req.params.kind, subjectId: req.params.subjectId, userId: req.query.userId ?? null }));
  } catch (err) {
    console.error("videos list:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.delete("/api/videos/:id", async (req, res) => {
  try {
    return sendVideo(res, await (await videos()).remove({ id: req.params.id, userId: req.query.userId ?? null }));
  } catch (err) {
    console.error("video delete:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

/* -------------------------------------------- descriptions and pictures */
// A stallion's physical description (shared by everyone) and a mare's
// picture (hers alone). See breeding/profiles.mjs.
let profilesApi = null;
async function profiles() {
  if (!profilesApi) {
    const { createProfiles } = await import("./breeding/profiles.mjs");
    profilesApi = createProfiles({ runQuery });
  }
  return profilesApi;
}

app.get("/api/stallion-profiles", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ profiles: await (await profiles()).stallionProfiles() });
  } catch (err) {
    console.error("stallion profiles:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.put("/api/stallion-profiles/:id", express.json({ limit: "64kb" }), async (req, res) => {
  try {
    const b = req.body ?? {};
    const out = await (await profiles()).saveStallion({ id: req.params.id, name: b.name ?? null, physical: b.physical, height: b.height, appraiser: b.appraiser, appraised: b.appraised, userId: b.userId ?? null });
    return out.error ? res.status(out.status).json({ error: out.error }) : res.json(out.body);
  } catch (err) {
    console.error("stallion profile save:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/mares/:userId/photos", async (req, res) => {
  try {
    const times = await (await profiles()).photoTimes(req.params.userId);
    return res.json({ photos: Object.fromEntries(times) });
  } catch (err) {
    console.error("mare photos:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/mares/:userId/:id/photo", async (req, res) => {
  try {
    const p = await (await profiles()).marePhoto({ userId: req.params.userId, mareId: req.params.id });
    if (!p) return res.status(404).json({ error: "no picture of her yet" });
    res.set("Content-Type", p.type);
    // the page adds ?v=<when it changed>, so a cached copy is never stale
    res.set("Cache-Control", "private, max-age=86400");
    return res.send(p.body);
  } catch (err) {
    console.error("mare photo:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Her pictures beside the main one (breeding/profiles.mjs), for the full-screen viewer.
app.get("/api/mares/:userId/:id/gallery", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ photos: await (await profiles()).gallery({ userId: req.params.userId, mareId: req.params.id }) });
  } catch (err) {
    console.error("mare gallery:", err.message);
    return res.status(500).json({ error: err.message });
  }
});
app.get("/api/mares/:userId/:id/gallery/:photoId", async (req, res) => {
  try {
    const p = await (await profiles()).galleryPhoto({ userId: req.params.userId, mareId: req.params.id, photoId: req.params.photoId });
    if (!p) return res.status(404).json({ error: "no such picture of her" });
    res.set("Content-Type", p.type);
    res.set("Cache-Control", "private, max-age=86400");
    return res.send(p.body);
  } catch (err) {
    console.error("mare gallery photo:", err.message);
    return res.status(500).json({ error: err.message });
  }
});
app.post("/api/mares/:userId/:id/gallery", express.json({ limit: "6mb" }), async (req, res) => {
  try {
    const by = String(req.get("X-Acting-User") || req.params.userId);
    const out = await (await profiles()).addGalleryPhoto({ userId: req.params.userId, mareId: req.params.id, data: req.body?.data, by });
    return out.error ? res.status(out.status).json({ error: out.error }) : res.json(out.body);
  } catch (err) {
    console.error("mare gallery add:", err.message);
    return res.status(500).json({ error: err.message });
  }
});
app.delete("/api/mares/:userId/:id/gallery/:photoId", async (req, res) => {
  try {
    const out = await (await profiles()).deleteGalleryPhoto({ userId: req.params.userId, mareId: req.params.id, photoId: req.params.photoId });
    return res.json(out.body);
  } catch (err) {
    console.error("mare gallery delete:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.put("/api/mares/:userId/:id/photo", express.json({ limit: "6mb" }), async (req, res) => {
  try {
    const out = await (await profiles()).saveMarePhoto({ userId: req.params.userId, mareId: req.params.id, data: req.body?.data });
    return out.error ? res.status(out.status).json({ error: out.error }) : res.json(out.body);
  } catch (err) {
    console.error("mare photo save:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Her picture and description from the team's Matings App, where her row
 * lacks them (breeding/matingsApp.mjs). The app's login is the server's
 * MATINGS_APP_USER and MATINGS_APP_PASSWORD.
 */
let matingsAppClient = null;
app.post("/api/mares/:userId/:id/matings-app", async (req, res) => {
  try {
    const { createMatingsAppClient, importFromApp } = await import("./breeding/matingsApp.mjs");
    if (!process.env.MATINGS_APP_USER || !process.env.MATINGS_APP_PASSWORD) {
      return res.status(501).json({ error: "the Matings App login is not set on this server (MATINGS_APP_USER, MATINGS_APP_PASSWORD)" });
    }
    matingsAppClient = matingsAppClient ?? createMatingsAppClient({ user: process.env.MATINGS_APP_USER, password: process.env.MATINGS_APP_PASSWORD });
    const userId = String(req.params.userId);
    const mare = await queryOne("SELECT id, horse_name, foaling_year, physical FROM my_mares WHERE id = ? AND user_id = ? LIMIT 1", [Number(req.params.id), userId]);
    if (!mare) return res.status(404).json({ error: "no such mare on your list" });
    const p = await profiles();
    const [line] = await importFromApp({
      mares: [mare],
      photoAt: await p.photoTimes(userId),
      client: matingsAppClient,
      savePhysical: (m, text) => runQuery("UPDATE my_mares SET physical = ? WHERE id = ? AND user_id = ? AND (physical IS NULL OR physical = '')", [text, m.id, userId]),
      savePhoto: async (m, img) => {
        const out = await p.saveMarePhoto({ userId, mareId: m.id, bytes: img });
        if (out.error) throw new Error(out.error);
      },
      pause: async () => {},
    });
    if (line.error) matingsAppClient = null; // a stale session is logged in afresh next time
    return res.json(line);
  } catch (err) {
    matingsAppClient = null;
    console.error("matings app import:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Her own Arion page in Tatts style (breeding/mareTatts.mjs): the newest,
 * and one made now on asking. In November, December and January a page
 * older than a week is made again by the timer below.
 */
let mareTattsApi = null;
async function mareTatts() {
  if (!mareTattsApi) {
    const [{ createMareTatts }, { chooseCandidate }] = await Promise.all([import("./breeding/mareTatts.mjs"), import("./arion/pedigreeGrid.mjs")]);
    mareTattsApi = createMareTatts({ runQuery, loadArion: arion, chooseCandidate, log: console });
  }
  return mareTattsApi;
}
const mareOfUser = (userId, id) =>
  queryOne("SELECT id, user_id, horse_name, foaling_year, country_code, sire_name FROM my_mares WHERE id = ? AND user_id = ? LIMIT 1", [Number(id), String(userId)]);

app.get("/api/mares/:userId/:id/tatts", async (req, res) => {
  try {
    const mare = await mareOfUser(req.params.userId, req.params.id);
    if (!mare) return res.status(404).json({ error: "no such mare on your list" });
    return res.json({ page: await (await mareTatts()).latest(mare.horse_name, mare.foaling_year) });
  } catch (err) {
    console.error("mare tatts:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/mares/:userId/:id/tatts", async (req, res) => {
  try {
    const mare = await mareOfUser(req.params.userId, req.params.id);
    if (!mare) return res.status(404).json({ error: "no such mare on your list" });
    const page = await (await mareTatts()).make(mare);
    return page?.error && !page.pdfId && !page.htmlId ? res.status(502).json({ page, error: page.error }) : res.json({ page });
  } catch (err) {
    console.error("mare tatts make:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

// The season's weekly pages: looked at every hour, a few made at a time.
// MARE_TATTS_AUTO=off stops it.
if (process.env.MARE_TATTS_AUTO !== "off") {
  const tattsTick = () =>
    mareTatts()
      .then((t) => t.refresh({ limit: 25 }))
      .then((r) => r?.made && console.log(`[tatts] ${r.made} made; ${Math.max(0, (r.due ?? 0) - r.made)} still due`))
      .catch((err) => console.error("[tatts] refresh:", err.message));
  setTimeout(tattsTick, 10 * 60 * 1000).unref?.();
  setInterval(tattsTick, 60 * 60 * 1000).unref?.();
}

app.delete("/api/mares/:userId/:id/photo", async (req, res) => {
  try {
    const out = await (await profiles()).deleteMarePhoto({ userId: req.params.userId, mareId: req.params.id });
    return res.json(out.body);
  } catch (err) {
    console.error("mare photo delete:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/mares/:userId/bands", async (req, res) => {
  const userId = String(req.params.userId);
  const seasonRaw = Number(req.query.season);
  const season = Number.isFinite(seasonRaw) && seasonRaw > 1900 ? seasonRaw : null;
  try {
    const rows = await runQuery(
      `SELECT COALESCE(client_name, '') AS client, MAX(client_id) AS clientId,
              COUNT(*) AS mares,
              SUM(role = 'broodmare') AS broodmares,
              SUM(role <> 'broodmare') AS others
         FROM my_mares WHERE user_id = ?
        GROUP BY COALESCE(client_name, '') ORDER BY client`,
      [userId],
    );
    let byStatus = {};
    let planned = 0;
    if (season) {
      const s = await runQuery(
        `SELECT COALESCE(m.client_name, '') AS client, s.status, COUNT(*) AS n
           FROM mare_seasons s JOIN my_mares m ON m.id = s.mare_id
          WHERE s.user_id = ? AND s.season = ? GROUP BY client, s.status`,
        [userId, season - 1],
      ).catch(() => []);
      for (const r of s) {
        byStatus[r.client] = byStatus[r.client] ?? {};
        byStatus[r.client][r.status ?? "unknown"] = Number(r.n);
      }
      const p = await runQuery(
        `SELECT COALESCE(m.client_name, '') AS client, COUNT(DISTINCT p.mare_id) AS n
           FROM mating_plans p JOIN my_mares m ON m.id = p.mare_id
          WHERE p.user_id = ? AND p.season = ? GROUP BY client`,
        [userId, season],
      ).catch(() => []);
      planned = Object.fromEntries(p.map((r) => [r.client, Number(r.n)]));
    }
    res.json({
      season,
      bands: rows.map((r) => ({
        client: r.client || null,
        clientId: r.clientId ?? null,
        mares: Number(r.mares),
        broodmares: Number(r.broodmares),
        others: Number(r.others),
        byStatus: byStatus[r.client] ?? {},
        planned: (planned && planned[r.client]) || 0,
      })),
    });
  } catch (err) {
    console.error("mare bands failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/** One mare's whole file: her row, every season, every plan. */
app.get("/api/mares/:userId/:id/plan", async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  try {
    const mare = await queryOne("SELECT * FROM my_mares WHERE user_id = ? AND id = ?", [userId, id]);
    if (!mare) return res.status(404).json({ error: "no such mare for this user" });
    const [seasons, plans, held] = await Promise.all([
      runQuery("SELECT * FROM mare_seasons WHERE mare_id = ? ORDER BY season DESC", [id]).catch(() => []),
      runQuery(
        `SELECT id, season, version, status, author, updated_at FROM mating_plans
          WHERE mare_id = ? ORDER BY season DESC, version DESC`,
        [id],
      ).catch(() => []),
      // Same two ways as the band read above: her own reference if she has
      // one, else a chart filed under her name and year by the warmer.
      mare.pedigree_reference
        ? runQuery("SELECT reference FROM pedigree_cache WHERE reference = ?", [String(mare.pedigree_reference)]).catch(() => [])
        : mare.foaling_year
          ? runQuery(
              "SELECT reference FROM pedigree_cache WHERE name_key = ? AND foaling_year = ? LIMIT 1",
              [String(mare.name_key ?? ""), Number(mare.foaling_year)],
            ).catch(() => [])
          : Promise.resolve([]),
    ]);
    res.json({
      mare,
      seasons,
      plans,
      pedigreeHeld: held.length > 0,
      pedigreeReference: mare.pedigree_reference ?? (held[0] ? String(held[0].reference) : null),
    });
  } catch (err) {
    console.error("mare plan read failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/**
 * What happened to a mare in one covering season.
 *
 * A PUT replaces the row. The alternative — merging — would have to invent a
 * rule for "she is no longer in foal", and a status that can only be set and
 * never cleared is the wrong shape for a fact that changes twice a year.
 */
app.put("/api/mares/:userId/:id/seasons/:season", express.json(), async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  const season = Number(req.params.season);
  if (!Number.isFinite(season) || season < 1900) return res.status(400).json({ error: "season must be a year" });

  try {
    const mare = await queryOne("SELECT id FROM my_mares WHERE user_id = ? AND id = ?", [userId, id]);
    if (!mare) return res.status(404).json({ error: "no such mare for this user" });

    const { seasonRowFrom } = await loadMares();
    let row;
    try {
      row = seasonRowFrom(req.body ?? {});
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    await runQuery(
      `INSERT INTO mare_seasons
         (mare_id, user_id, season, status, covering_sire, last_service_date, foaled_date, foal_sex, foal_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         status = VALUES(status), covering_sire = VALUES(covering_sire),
         last_service_date = VALUES(last_service_date), foaled_date = VALUES(foaled_date),
         foal_sex = VALUES(foal_sex), foal_by = VALUES(foal_by), notes = VALUES(notes)`,
      [id, userId, season, row.status, row.covering_sire, row.last_service_date,
       row.foaled_date, row.foal_sex, row.foal_by, row.notes],
    );
    res.json({ ok: true, season: { season, ...row } });
  } catch (err) {
    console.error("mare season write failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

app.delete("/api/mares/:userId/:id/seasons/:season", async (req, res) => {
  try {
    const result = await runQuery(
      "DELETE FROM mare_seasons WHERE user_id = ? AND mare_id = ? AND season = ?",
      [String(req.params.userId), Number(req.params.id), Number(req.params.season)],
    );
    res.json({ ok: true, removed: result?.affectedRows ?? 0 });
  } catch (err) {
    console.error("mare season delete failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/* ----------------------------------------------------------- mating plans */

const planOut = (row) =>
  row && {
    ...row,
    preferences: parseJsonCol(row.preferences) ?? [],
    ruledOut: parseJsonCol(row.ruled_out) ?? [],
    brief: parseJsonCol(row.brief),
    statsSnapshot: parseJsonCol(row.stats_snapshot),
    draftMeta: parseJsonCol(row.draft_meta),
  };

/** The latest plan for a season, or a named version of it. */
app.get("/api/mares/:userId/:id/plans/:season", async (req, res) => {
  const versionRaw = Number(req.query.version);
  const version = Number.isFinite(versionRaw) ? versionRaw : null;
  try {
    const row = await queryOne(
      `SELECT * FROM mating_plans
        WHERE user_id = ? AND mare_id = ? AND season = ?${version ? " AND version = ?" : ""}
        ORDER BY version DESC LIMIT 1`,
      version
        ? [String(req.params.userId), Number(req.params.id), Number(req.params.season), version]
        : [String(req.params.userId), Number(req.params.id), Number(req.params.season)],
    );
    if (!row) return res.status(404).json({ error: "no plan for that mare and season" });
    res.json({ plan: planOut(row) });
  } catch (err) {
    console.error("mating plan read failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

const planBody = (b = {}) => {
  const sections = b.sections ?? b;
  const text = (v) => {
    const s = v === undefined || v === null ? "" : String(v).trim();
    return s === "" ? null : s;
  };
  return {
    status: b.status === "final" ? "final" : "draft",
    author: text(b.author),
    preferences: jsonOrNull(b.preferences ?? []),
    ruled_out: jsonOrNull(b.ruledOut ?? []),
    brief: jsonOrNull(b.brief ?? null),
    race_record: text(sections.race_record ?? sections.raceRecord),
    pedigree: text(sections.pedigree),
    produce_record: text(sections.produce_record ?? sections.produceRecord),
    analysis: text(sections.analysis),
    stats_snapshot: jsonOrNull(b.statsSnapshot ?? null),
    draft_meta: jsonOrNull(b.draftMeta ?? null),
  };
};

/**
 * Write a new version of a plan.
 *
 * Always a new version, never an overwrite: version 1 is what was sent to the
 * client, and the user changing their mind in March must not rewrite what they
 * read in January.
 */
app.post("/api/mares/:userId/:id/plans/:season", express.json({ limit: "4mb" }), async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  const season = Number(req.params.season);
  if (!Number.isFinite(season) || season < 1900) return res.status(400).json({ error: "season must be a year" });
  try {
    const mare = await queryOne("SELECT id FROM my_mares WHERE user_id = ? AND id = ?", [userId, id]);
    if (!mare) return res.status(404).json({ error: "no such mare for this user" });

    const last = await queryOne(
      "SELECT MAX(version) AS v FROM mating_plans WHERE mare_id = ? AND season = ?",
      [id, season],
    );
    const version = Number(last?.v ?? 0) + 1;
    const p = planBody(req.body);
    const result = await runQuery(
      `INSERT INTO mating_plans
         (mare_id, user_id, season, version, status, author, preferences, ruled_out, brief,
          race_record, pedigree, produce_record, analysis, stats_snapshot, draft_meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, season, version, p.status, p.author, p.preferences, p.ruled_out, p.brief,
       p.race_record, p.pedigree, p.produce_record, p.analysis, p.stats_snapshot, p.draft_meta],
    );
    res.status(201).json({ ok: true, id: result?.insertId ?? null, version });
  } catch (err) {
    console.error("mating plan write failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/** Edit the latest draft in place. A final plan is answered with a 409. */
app.patch("/api/mares/:userId/:id/plans/:season", express.json({ limit: "4mb" }), async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  const season = Number(req.params.season);
  try {
    const latest = await queryOne(
      "SELECT id, version, status FROM mating_plans WHERE user_id = ? AND mare_id = ? AND season = ? ORDER BY version DESC LIMIT 1",
      [userId, id, season],
    );
    if (!latest) return res.status(404).json({ error: "no plan for that mare and season" });
    if (latest.status === "final") {
      return res.status(409).json({
        error: "that plan is final; POST a new version rather than editing what was sent",
        version: latest.version,
      });
    }
    const p = planBody(req.body);
    await runQuery(
      `UPDATE mating_plans SET status = ?, author = COALESCE(?, author), preferences = ?, ruled_out = ?,
         brief = COALESCE(?, brief), race_record = ?, pedigree = ?, produce_record = ?, analysis = ?,
         stats_snapshot = COALESCE(?, stats_snapshot), draft_meta = COALESCE(?, draft_meta)
       WHERE id = ?`,
      [p.status, p.author, p.preferences, p.ruled_out, p.brief, p.race_record, p.pedigree,
       p.produce_record, p.analysis, p.stats_snapshot, p.draft_meta, latest.id],
    );
    res.json({ ok: true, version: latest.version });
  } catch (err) {
    console.error("mating plan patch failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Distance profiles for many sires at once.
 *
 * One request for a whole shortlist rather than one per stallion: the mating
 * search compares dozens of candidates, and a request each would be dozens of
 * round trips for a chart that is drawn in one go.
 *
 * Rows come back grouped by sire and otherwise untouched. The table holds more
 * than one row per (sire, band) for some sires — Lope de Vega has two sets, one
 * summing to roughly 4,700 band-appearances and another to 375, with no column
 * distinguishing them — so the aggregation is a judgement and belongs in one
 * place the frontend can test, not scattered across SQL.
 */
/**
 * Distance records for a set of sires, one request for the whole set.
 *
 * Two things about the shape of this, both driven by the caller asking for
 * every stallion on the roster rather than a shortlist of forty.
 *
 * **It aggregates here rather than there.** The table holds more than one row
 * per (sire, band) for some sires — different magnitudes, different rates, and
 * nothing in the data distinguishing them. Summing in SQL sends one row per
 * band instead of up to a dozen, which for the full roster is the difference
 * between a few hundred kilobytes and several megabytes. `sourceRows` carries
 * how many rows were folded together, so a reader can still see that a figure
 * is an aggregate rather than being handed a single clean number that isn't
 * one.
 *
 * **The cap is 2,000, not 200.** The roster is about 1,860 active stallions
 * and a cap below that silently truncated the field to whichever names
 * happened to be first. The cap still exists because an unbounded IN list is
 * a denial-of-service waiting to happen; it is now above the real workload
 * rather than below it, and `truncated` says plainly when it bites.
 */
const DISTANCE_PROFILE_LIMIT = 2000;

/**
 * Every sire's distance profile, held in memory.
 *
 * The table has no index a request can use: the route matched
 * `LOWER(TRIM(Sire))` against the names asked, which is a walk of the whole
 * table per request, and the Matings tab asks ten times on every load (the
 * roster, in pages of two hundred). Ten walks at once, beside the charts
 * and the ratings, and the database queued them into each other: 30 s a
 * page on 23 October, a quarter of them cut off, one name alone 6 s. One
 * walk grouped by sire is the same work once; its answer is a map of every
 * sire on the table, kept for twelve hours, rebuilt in the night, and
 * rebuilt behind a stale answer rather than in front of a waiting page.
 * Should the one walk fail, the request falls back to the walk for its own
 * names, as before.
 */
const DISTANCE_INDEX_TTL_MS = 12 * 60 * 60 * 1000;
const DISTANCE_INDEX_HINT = "/*+ MAX_EXECUTION_TIME(180000) */";
const distanceProfileSql = (where, hint = "") => `
    SELECT ${hint} LOWER(TRIM(Sire)) AS sireKey,
           Distancecategory,
           SUM(Runners) AS Runners,
           SUM(Winners) AS Winners,
           SUM(Wins)    AS Wins,
           COUNT(*)     AS sourceRows
      FROM sire_distance_reports
     ${where}
     GROUP BY sireKey, Distancecategory`;
const distanceProfileRow = (r) => ({
  Distancecategory: r.Distancecategory,
  // SUM() comes back as a string from the driver for DECIMAL columns, and a
  // string here would reach the client and be summed as text.
  Runners: Number(r.Runners) || 0,
  Winners: Number(r.Winners) || 0,
  Wins: Number(r.Wins) || 0,
  sourceRows: Number(r.sourceRows) || 1,
});
let distanceIndex = null;
let distanceIndexInFlight = null;

function buildDistanceIndex() {
  if (distanceIndexInFlight) return distanceIndexInFlight;
  const started = Date.now();
  distanceIndexInFlight = runQuery(distanceProfileSql("", DISTANCE_INDEX_HINT), [])
    .then((rows) => {
      const bySire = new Map();
      for (const r of rows) {
        const key = String(r.sireKey ?? "").trim();
        if (!key) continue;
        if (!bySire.has(key)) bySire.set(key, []);
        bySire.get(key).push(distanceProfileRow(r));
      }
      distanceIndex = { at: Date.now(), sires: bySire.size, rows: rows.length, tookMs: Date.now() - started, bySire };
      console.log(`distance profiles indexed: ${bySire.size} sires, ${rows.length} rows, ${distanceIndex.tookMs} ms`);
      return distanceIndex;
    })
    .finally(() => {
      distanceIndexInFlight = null;
    });
  return distanceIndexInFlight;
}

/** The index: built on first use, a stale one answered from while it rebuilds behind. */
async function distanceProfileIndex() {
  if (distanceIndex && Date.now() - distanceIndex.at < DISTANCE_INDEX_TTL_MS) return distanceIndex;
  if (distanceIndex) {
    buildDistanceIndex().catch((err) => console.warn("distance profiles not re-indexed:", err.message));
    return distanceIndex;
  }
  return buildDistanceIndex();
}

app.post("/api/sires/distance-profiles", async (req, res) => {
  const names = Array.isArray(req.body?.names) ? req.body.names : [];
  const all = names.map((n) => String(n ?? "").trim()).filter(Boolean);
  // De-duplicated before the cap, so a caller sending the same name twice does
  // not spend two of its allowance on one sire.
  const cleaned = [...new Set(all.map((n) => n.toLowerCase()))].slice(
    0,
    DISTANCE_PROFILE_LIMIT,
  );
  if (!cleaned.length) return res.status(400).json({ error: "names[] is required" });

  const answer = (bySire, served) =>
    res.json({
      asked: cleaned.length,
      found: Object.keys(bySire).length,
      truncated: all.length > cleaned.length ? all.length - cleaned.length : 0,
      profiles: bySire,
      served,
    });

  try {
    const index = await distanceProfileIndex();
    const bySire = {};
    for (const key of cleaned) {
      const rows = index.bySire.get(key);
      if (rows) bySire[key] = rows;
    }
    return answer(bySire, { from: "index", indexedAt: new Date(index.at).toISOString() });
  } catch (err) {
    console.warn("distance profiles: index not built, reading the names asked:", err.message);
  }

  const placeholders = cleaned.map(() => "?").join(", ");
  db.query(distanceProfileSql(`WHERE LOWER(TRIM(Sire)) IN (${placeholders})`), cleaned, (err, rows) => {
    if (err) {
      console.error("distance profiles failed:", err.message);
      return res.status(500).json({ error: "database error" });
    }
    const bySire = {};
    for (const r of rows) {
      const key = String(r.sireKey ?? "").trim();
      if (!key) continue;
      (bySire[key] = bySire[key] || []).push(distanceProfileRow(r));
    }
    answer(bySire, { from: "live" });
  });
});

// Fetch her pedigree again — after a failure, or with the reference of the
// horse the user picked when the source could not tell namesakes apart.
app.post("/api/mares/:userId/:id/pedigree", express.json(), async (req, res) => {
  try {
    const mine = await queryOne("SELECT id FROM my_mares WHERE user_id = ? AND id = ? LIMIT 1", [req.params.userId, req.params.id]);
    if (!mine) return res.status(404).json({ error: "no such mare on your list" });
    const ref = req.body?.ref ? String(req.body.ref).trim() : null;
    // "try Arion" on her row: that source alone, whatever the scraper says
    const source = req.body?.source === "arion" ? "arion" : null;
    const pedigree = await fetchPedigreeFor(mine.id, { ref, again: true, source });
    res.json({ ok: true, id: mine.id, pedigree, status: pedigreeFetchStatus(mine.id) });
  } catch (err) {
    console.error("mares: pedigree fetch failed to start:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

app.delete("/api/mares/:userId/:id", (req, res) => {
  db.query(
    "DELETE FROM my_mares WHERE user_id = ? AND id = ?",
    [req.params.userId, req.params.id],
    (err, result) => {
      if (err) {
        console.error("my_mares delete failed:", err.message);
        return res.status(500).json({ error: "database error" });
      }
      // Scoped by user_id as well as id, so an id from another user's list
      // deletes nothing rather than someone else's mare.
      res.json({ ok: true, removed: result?.affectedRows ?? 0 });
    },
  );
});

/** What we already hold, so a page can list without asking the source at all. */
app.get("/api/pedigree/held", async (req, res) => {
  try {
    const rows = await runQuery(
      `SELECT reference, display, name_key, foaling_year, sex, fetched_at
         FROM pedigree_cache ORDER BY display ASC`,
      [],
    );
    res.json({ count: rows.length, horses: rows });
  } catch (err) {
    console.error("pedigree held failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/**
 * Every cached pedigree as a bare grid of ancestor names.
 *
 * ## The request this replaces
 *
 * The Matings page screens a mare against the whole stallion roster for
 * inbreeding, and to do that it needs each horse's five generations. It used to
 * get them by asking for every held pedigree individually. At ten cached
 * horses that is ten small requests and nobody notices. The roster is 1,862,
 * and the pedigree cache is being filled towards it — so that same code was on
 * its way to firing 1,862 concurrent requests for 40 MB of JSON on every page
 * load. One request for the lot, before it gets there.
 *
 * ## Why names and nothing else
 *
 * The cross only asks one question of an ancestor: does the same horse appear
 * on both sides, and in which generations. That needs the name and the slot,
 * and the slot is the position in the array. Colour, foaling year, reference
 * and the rest are what the *chart* needs, and the chart is drawn for one horse
 * at a time from the full record.
 *
 * So each horse is five arrays — 2, 4, 8, 16, 32 — of display names, with null
 * where the pedigree runs out. A hole must stay a hole: close it up and every
 * ancestor after it shifts into the wrong generation and the grid lies.
 *
 * The client re-derives its own matching key from the name, exactly as it does
 * for a full pedigree, so the two paths cannot disagree about what counts as
 * the same horse.
 *
 * Roughly 1.2 kB per horse before gzip, and these payloads are mostly the same
 * few hundred ancestor names over and over, so they compress hard.
 */
/**
 * The list is every chart on file parsed on every request — six hundred
 * payloads, 600 kB — and the Matings tab asks for it on every load beside
 * everything else: 8 s alone on 23 October, a minute under the rest. Kept
 * for an hour, and forgotten the moment a chart is written, so a mare
 * fetched this minute is on the next list.
 */
const GRIDS_TTL_MS = 60 * 60 * 1000;
let gridsCache = null;
const forgetGrids = () => {
  gridsCache = null;
};

app.get("/api/pedigree/grids", async (req, res) => {
  if (gridsCache && Date.now() - gridsCache.at < GRIDS_TTL_MS) {
    return res.json({ ...gridsCache.body, cached: true });
  }
  const { gridFromPayload } = await loadPedigreeGrid();
  try {
    const rows = await runQuery(
      "SELECT reference, display, name_key, sex, foaling_year, payload FROM pedigree_cache",
      [],
    );

    const horses = {};
    for (const row of rows) {
      let data;
      try {
        data = JSON.parse(row.payload);
      } catch {
        // A row we cannot parse is one horse missing from the screen, not a
        // failed request for everybody else.
        console.warn("pedigree grids: unreadable payload for", row.reference);
        continue;
      }
      horses[String(row.reference)] = {
        name: row.display,
        key: row.name_key,
        sex: row.sex,
        year: row.foaling_year,
        grid: gridFromPayload(data),
      };
    }

    const body = { count: Object.keys(horses).length, horses, listedAt: new Date().toISOString() };
    gridsCache = { at: Date.now(), body };
    res.json(body);
  } catch (err) {
    console.error("pedigree grids failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/**
 * Name search, for resolving a horse before asking for its pedigree.
 *
 * Not cached: it is cheaper upstream than a pedigree, and its answer changes
 * as the source adds horses, which a pedigree does not.
 */
app.get("/api/pedigree/search", async (req, res) => {
  const name = (req.query.name ?? "").toString().trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  const yearRaw = Number(req.query.year);
  const year = Number.isFinite(yearRaw) && yearRaw > 1700 ? yearRaw : null;
  try {
    const client = await loadPedigreeClient();
    if (client.throttle.isBlocked) {
      return res.status(503).json({
        error: "the pedigree source is throttling us; try again shortly",
        retryAfterSeconds: Math.ceil(client.throttle.waitEstimateMs() / 1000),
        blocked: true,
      });
    }
    const data = await client.searchHorses({ name, year });
    res.json({ matches: data?.matches ?? [], count: data?.count ?? 0 });
  } catch (err) {
    if (err?.unconfigured) {
      // A key the source rejects is said by name: until PARSE_API_KEY is
      // replaced on this server, nothing will work, and "lookup failed" for
      // every horse hid that for a day.
      if (err.rejectedKey) console.error("pedigree source:", err.message);
      return res.status(501).json({ error: err.rejectedKey ? err.message : "pedigree lookup is not configured on this server", rejectedKey: Boolean(err.rejectedKey) });
    }
    if (err?.blocked) return res.status(503).json({ error: err.message, blocked: true });
    console.error("pedigree search failed:", err.message);
    res.status(502).json({
      error: "pedigree search failed",
      detail: String(err.message ?? "").slice(0, 300),
      scraper: process.env.PARSE_SCRAPER_ID || "default",
    });
  }
});


/* ------------------------------------------------------------------------- */
/* Breeding: what a hypothetical mating's relatives have actually done        */
/* ------------------------------------------------------------------------- */

/**
 * The results table, read as a stud book.
 *
 * Every run in APIData_Table2 names the horse's sire and dam, and every horse
 * that raced is therefore a data point about a mating that happened. Put a
 * mare to a stallion in your head and the question a breeder asks next is
 * "what did the ones like it do?" — the stallion's other runners, the mare's
 * own produce, and above all the same cross: his runners out of mares by her
 * sire. This endpoint answers that in one request, as per-horse career
 * summaries grouped by how they relate to the foal.
 *
 * ## Damsire, derived
 *
 * `damsireName` is a recent column: 2% of rows carry it and none before 2018.
 * So the damsire is read the way a stud book would read it — the dam is a
 * horse, her sire is on her own rows — by looking each dam up as a runner. A
 * dam who never raced has no rows and her sire stays unknown; that is a gap
 * in the record, reported as such, not a horse with no sire.
 *
 * ## Ratings
 *
 * Timeform's master rating is the horse's level; the performance rating is one
 * run's. Both carry a 999 sentinel for "none" which would make every horse a
 * champion if summed, so only figures inside the scale (1–140) count. A
 * horse's "best" is the higher of its best master and best performance rating.
 *
 * ## What stays server-side
 *
 * Only retrieval. Relationship coefficients and the expected rating are
 * arithmetic over what comes back, computed in the client where they can be
 * unit-tested against fixtures and shown with their working.
 */
const loadMating = () => import("./breeding/mating.mjs");
const loadHorses = () => import("./breeding/horses.mjs");

/**
 * The worldwide horse file, loaded into its table once, off the boot path.
 *
 * Five seconds after start, so the server is answering before the fill
 * begins; the fill itself is ~930 batched inserts and takes a couple of
 * minutes the first time and no time after — every later boot finds the
 * table full and returns. See breeding/horses.mjs.
 */
setTimeout(() => {
  loadHorses()
    .then(({ ensureWorldwideHorses }) => ensureWorldwideHorses(runQuery))
    .then((r) => console.log(`breeding horses: ready (${r.rows} rows${r.filled ? ", filled this boot" : ""})`))
    .catch((err) => console.warn("breeding horses: not loaded:", err.message));
}, 5000);

/**
 * Worldwide population black-type rates: one scan, kept in memory for a day
 * and in the baseline table for good.
 *
 * The scan is a walk of the worldwide file under a 20 s cap. On the cold
 * database after a redeploy it ran out of time on every request, which left
 * every mating report without a black-type reading and cost each one twenty
 * seconds, until a request happened to finish it. The last complete count is
 * now read from the table once after a start, whatever its age (the file
 * moves by a few hundred horses a week), and the night recounts it with a
 * longer cap.
 */
let worldwideBaseline = null;
let storedWorldwideRead = false;
async function worldwidePopulation({ fresh = false, hint = "/*+ MAX_EXECUTION_TIME(20000) */" } = {}) {
  if (!fresh && worldwideBaseline && Date.now() - worldwideBaseline.createdAt < BREEDING_BASELINE_TTL_MS) {
    return worldwideBaseline.value;
  }
  if (!fresh && !storedWorldwideRead) {
    storedWorldwideRead = true;
    try {
      const { readBaseline } = await loadSummaries();
      const kept = await readBaseline(runQuery, "worldwide");
      if (kept?.complete) {
        const { builtAt, ...value } = kept;
        worldwideBaseline = { createdAt: builtAt ?? Date.now(), value };
        return value;
      }
    } catch (err) {
      console.warn("worldwide population not read from the table:", err.message);
    }
  }
  if (!fresh && worldwideBaseline) return worldwideBaseline.value;
  const [row] = await runQuery(
    `SELECT ${hint} COUNT(*) AS n,
            SUM(s_wins > 0) AS stakesWinners, SUM(g_wins > 0) AS groupWinners, SUM(g1_wins > 0) AS group1Winners
       FROM breeding_horses`,
    [],
  );
  const { EXPECTED_ROWS } = await loadHorses();
  const value = {
    n: Number(row?.n) || 0,
    stakesWinners: Number(row?.stakesWinners) || 0,
    groupWinners: Number(row?.groupWinners) || 0,
    group1Winners: Number(row?.group1Winners) || 0,
    complete: (Number(row?.n) || 0) >= EXPECTED_ROWS,
  };
  // Only a full table is a population. The first request after a fresh
  // deploy landed while the fill was 4,500 rows in — the top of the 2014
  // file, which is sorted by class — and cached a 15% stakes-winner rate
  // for a day against a true 2.6%. A partial count is read fresh every time
  // and never served as the baseline.
  if (value.complete) {
    worldwideBaseline = { createdAt: Date.now(), value };
    loadSummaries()
      .then(({ writeBaseline }) => writeBaseline(runQuery, value, "worldwide"))
      .catch((err) => console.warn("worldwide population not kept:", err.message));
  }
  return value;
}

/** Worldwide rows by one condition, best class first. Empty on a missing table. */
async function worldwideWhere(where, params, limit = 5000) {
  const { summariseWorldwide, classScore } = await loadHorses();
  try {
    const rows = await runQuery(
      `SELECT ${BREEDING_HINT} * FROM breeding_horses WHERE ${where} LIMIT ${Number(limit)}`,
      params,
    );
    return rows.map(summariseWorldwide).sort((a, b) => classScore(b) - classScore(a));
  } catch (err) {
    // A read that ran out of time is not an empty group: Frankel's runners
    // read as none on 23 October and his black-type chance as 1.7%, below
    // the population, on a page that had every other figure. The section
    // is left out instead (the caller says so), never faked from nothing.
    if (isQueryTimeout(err)) throw err;
    // Before the first fill the table may not exist; the response then
    // carries no worldwide section rather than failing the request.
    console.warn("breeding worldwide read failed:", err.message);
    return [];
  }
}

/**
 * Each dam's sire from the worldwide file — only for dams young enough to be
 * in it themselves (2014 crops on), so this is the results table's map with
 * the file's added behind it.
 */
async function worldwideDamsiresOf(damKeys) {
  const out = new Map();
  const names = [...new Set(damKeys.filter(Boolean))];
  for (let i = 0; i < names.length; i += 400) {
    const chunk = names.slice(i, i + 400);
    const rows = await runQuery(
      `SELECT ${BREEDING_HINT} horse_name, MAX(sire_key) AS sire_key
         FROM breeding_horses WHERE horse_name IN (${chunk.map(() => "?").join(", ")}) AND sex = 'F'
        GROUP BY horse_name`,
      chunk,
    ).catch(() => []);
    for (const r of rows) if (r.sire_key) out.set(String(r.horse_name).toUpperCase(), r.sire_key);
  }
  return out;
}

/**
 * What the worldwide file says about this mating: the stallion's runners on
 * every continent, the same cross, the mare's produce and her own row, and
 * every runner out of a daughter of the damsire.
 */
async function worldwideOutlook({ sire, dam, damsire, damYear, damsireOf }) {
  const { describeWorldwide } = await loadHorses();
  const population = await worldwidePopulation().catch(() => null);
  if (!population?.complete) return null;
  const [sireHorses, damProduce, damRows] = await Promise.all([
    worldwideWhere("sire_key = ?", [sire]),
    worldwideWhere("dam_key = ?", [dam], 200),
    worldwideWhere("horse_name = ?", [dam], 5),
  ]);
  // No section at all while the table is filling: a partial file is not a
  // smaller sample of the world, it is the best horses of 2014.
  if (!population?.complete) return null;

  {
    const kept = (await herProduce(damProduce, { dam, year: damYear, sire: damsire, namesakes: femaleRows(damRows) })).kept;
    damProduce.splice(0, damProduce.length, ...kept);
  }
  const damOwn =
    damRows.find((r) => damYear && r.foalingYear === damYear) ??
    damRows.find((r) => damsire && r.sire === damsire) ??
    damRows.sort((a, b) => b.runs - a.runs)[0] ??
    null;

  // Damsires for the sire's foals: the results table's map first (older
  // dams), the file's own rows behind it (younger ones).
  const missing = sireHorses.filter((h) => h.dam && !damsireOf.has(h.dam)).map((h) => h.dam);
  const fromFile = missing.length ? await worldwideDamsiresOf(missing) : new Map();
  for (const h of sireHorses) {
    h.damsire = damsireOf.get(h.dam) ?? fromFile.get(h.dam) ?? null;
  }
  const nick = damsire ? sireHorses.filter((h) => h.damsire === damsire) : [];

  // Foals out of the damsire's daughters, wherever they ran.
  let damsireHorses = [];
  if (damsire) {
    const daughters = await runQuery(
      `SELECT ${BREEDING_HINT} DISTINCT horse_name FROM breeding_horses WHERE sire_key = ? AND sex = 'F' LIMIT 3000`,
      [damsire],
    ).catch(() => []);
    const ours = await runQuery(
      `SELECT ${BREEDING_HINT} DISTINCT horseName AS horse_name FROM APIData_Table2 WHERE sireName = ? AND horseGender IN ('f','m') LIMIT 3000`,
      [damsire],
    ).catch(() => []);
    const names = [...new Set([...daughters, ...ours].map((d) => String(d.horse_name).toUpperCase()))].slice(0, 4000);
    for (let i = 0; i < names.length; i += 400) {
      const chunk = names.slice(i, i + 400);
      const part = await worldwideWhere(`dam_key IN (${chunk.map(() => "?").join(", ")})`, chunk, 2000);
      for (const h of part) h.damsire = damsire;
      damsireHorses.push(...part);
    }
  }

  return {
    population,
    sire: describeWorldwide(sireHorses),
    sireHorses: sireHorses.slice(0, 40),
    nick: describeWorldwide(nick),
    nickHorses: nick.slice(0, 200),
    damProduce: describeWorldwide(damProduce),
    damProduceHorses: damProduce,
    damOwn,
    damsire: damsire ? describeWorldwide(damsireHorses) : null,
    damsireHorses: damsireHorses.slice(0, 20),
  };
}
const BREEDING_HINT = "/*+ MAX_EXECUTION_TIME(9000) */";

/**
 * At most a few of the heavy runner reads at once, across every request.
 *
 * Three pages of ratings asked together (a re-ranking asks for its new
 * leaders while the last page is still being read) were nine queries on
 * the results table at once, each slower for the others, and the slowest
 * ran out of its 25 s: 26-30 s a page on 23 October, a quarter of the
 * sires unanswered. The rest wait their turn here, where waiting costs
 * nothing, rather than in the database, where it costs everyone — and the
 * cap on a query's execution time counts only its execution, not its wait.
 */
const limiter = (max) => {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= max || !waiting.length) return;
    active += 1;
    const { fn, resolve, reject } = waiting.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  const run = (fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject });
      next();
    });
  run.state = () => ({ max, active, waiting: waiting.length });
  return run;
};
const runnerReads = limiter(4);

/** Horses by one condition, best first. A timeout is an empty group, flagged. */
async function horsesWhere(where, params, limit = 5000, hint = BREEDING_HINT) {
  const { HORSE_SUMMARY_SELECT, summariseHorse } = await loadMating();
  const sql = `${HORSE_SUMMARY_SELECT.replace("SELECT ", `SELECT ${hint} `)}
   WHERE ${where}
   GROUP BY horseName, foalYear
   ORDER BY GREATEST(COALESCE(bestMaster, 0), COALESCE(bestPerformance, 0)) DESC, runs DESC
   LIMIT ${Number(limit)}`;
  try {
    return { horses: (await runnerReads(() => runQuery(sql, params))).map(summariseHorse), truncated: false, timedOut: false };
  } catch (err) {
    // ER_QUERY_TIMEOUT: the cap above fired. A group we could not read in time
    // is reported as unread, never as empty — "no runners" and "did not finish
    // counting" must not look the same.
    if (err?.code === "ER_QUERY_TIMEOUT" || /max_execution_time|maximum statement execution/i.test(err?.message ?? "")) {
      return { horses: [], truncated: false, timedOut: true };
    }
    throw err;
  }
}

/**
 * Each dam's sire, from her own rows. Chunked, because a big sire's runners
 * are out of a couple of thousand different mares and one IN-list that long
 * is not a query MySQL enjoys.
 */
async function damsiresOf(damNames, hint = BREEDING_HINT) {
  const out = new Map();
  const names = [...new Set(damNames.filter(Boolean))];
  for (let i = 0; i < names.length; i += 400) {
    const chunk = names.slice(i, i + 400);
    const rows = await runQuery(
      `SELECT ${hint} horseName, MAX(sireName) AS sireName
         FROM APIData_Table2
        WHERE horseName IN (${chunk.map(() => "?").join(", ")})
        GROUP BY horseName`,
      chunk,
    ).catch(() => []);
    for (const r of rows) if (r.sireName) out.set(String(r.horseName).toUpperCase(), r.sireName);
  }
  return out;
}

/**
 * The population the groups are measured against: every horse that has run
 * in the last two seasons, by its best figure. Cached for a day — it moves by
 * a tenth of a point a week and the query is the dearest one here.
 */
const BREEDING_BASELINE_TTL_MS = 24 * 60 * 60 * 1000;
let breedingBaseline = null;
let breedingBaselineInFlight = null;
/** Why the last measurement came back with nothing, until one succeeds. */
let breedingBaselineFailure = null;
/** How the last walk went: the months read, the time, the slowest month. */
let breedingBaselineWalk = null;

/**
 * Measure the population, off the request path.
 *
 * The first version ran this inline under a 25-second cap and never once
 * finished: two seasons of runs grouped by horse is the dearest query on
 * this server, and every request got the fallback. Now the first caller
 * starts it, gets the fallback at once, and the measurement lands in the
 * cache for everyone after — two minutes' grace, because nobody is waiting.
 */
const isQueryTimeoutError = (err) => err?.code === "ER_QUERY_TIMEOUT" || /max_execution_time|maximum statement execution/i.test(err?.message ?? "");

function measureBaseline({ hint = null } = {}) {
  if (breedingBaselineInFlight) return breedingBaselineInFlight;
  const since = new Date();
  since.setUTCFullYear(since.getUTCFullYear() - 2);
  // Flat runs only, as every figure the outlook reads: a population that
  // counted hurdlers' and chasers' figures would sit above the horses the
  // sires are measured on. Read as a histogram, so the grade lines come out
  // of the same pass as the mean, and kept in a table so a redeploy does
  // not lose a measurement that takes minutes.
  // A month at a time (breeding/summaries.mjs, measureInSlices): one query
  // over two seasons ran past every cap it was given at night.
  breedingBaselineInFlight = Promise.all([loadMating(), loadSummaries()])
    .then(([{ FLAT_RUN }, { measureInSlices, BASELINE_SLICE_HINT, histogramStats, writeBaseline }]) =>
      measureInSlices(runQuery, {
        flatRun: FLAT_RUN,
        since: since.toISOString().slice(0, 10),
        hint: hint ?? BASELINE_SLICE_HINT,
        isTimeout: isQueryTimeoutError,
      }).then(({ rows, slices, tookMs, slowest }) => {
        breedingBaselineWalk = { slices, tookMs, slowest };
        const stats = histogramStats(rows);
        if (!stats) {
          console.warn("breeding baseline came back empty");
          breedingBaselineFailure = { at: new Date().toISOString(), error: "came back empty", timedOut: false };
          return null;
        }
        const value = { ...stats, since: since.toISOString().slice(0, 10), measured: true };
        breedingBaseline = { createdAt: Date.now(), value };
        breedingBaselineFailure = null;
        console.log(`breeding baseline measured: ${value.n} horses, mean ${value.mean}, sd ${value.sd}, grades ${JSON.stringify(value.grades)}`);
        writeBaseline(runQuery, value).catch((err) => console.warn("breeding baseline not kept:", err.message));
        return value;
      }),
    )
    .catch((err) => {
      console.warn("breeding baseline failed:", err.message);
      breedingBaselineFailure = {
        at: new Date().toISOString(),
        error: err.message,
        timedOut: isQueryTimeoutError(err),
        slice: err.slice ?? null,
      };
      return null;
    })
    .finally(() => {
      breedingBaselineInFlight = null;
    });
  return breedingBaselineInFlight;
}

// Never at a start either: the pass measured after a daytime redeploy
// starved every other read for a quarter of an hour — a mare's plan timed
// out, the held charts took a minute to list. The night has it.

let storedBaselineRead = false;
async function populationBaseline() {
  if (breedingBaseline && Date.now() - breedingBaseline.createdAt < BREEDING_BASELINE_TTL_MS) {
    return breedingBaseline.value;
  }
  // The last measurement, from the table, once after a start: it is the
  // answer until a fresher one lands, and it never was before — every
  // redeploy began again with a two-minute query that did not finish.
  if (!breedingBaseline && !storedBaselineRead) {
    storedBaselineRead = true;
    try {
      const { readBaseline } = await loadSummaries();
      const kept = await readBaseline(runQuery);
      if (kept?.n) {
        const { builtAt, ...value } = kept;
        breedingBaseline = { createdAt: builtAt ?? Date.now(), value: { ...value, measured: true } };
      }
    } catch (err) {
      console.warn("breeding baseline not read from the table:", err.message);
    }
  }
  // Never measured on a request: the pass is a walk of two seasons of the
  // results table, and firing it whenever a page asked kept the database
  // busy all day for a figure that moves a tenth of a point a week. The
  // night measures it; a server that finds nothing kept measures once,
  // a few minutes after it starts.
  if (breedingBaseline) return breedingBaseline.value;
  // A fallback that says it is one. `measured: false` tells the page to say
  // so, and the figures are the last measurement rather than a guess: on 23
  // October 2026 the flat-only pass counted 28,455 horses that had run in
  // the two seasons before, mean 80.0, standard deviation 21.9, median 80,
  // the top 3% from 117, the top 10% from 109, the top 20% from 101, the
  // top half from 81. (September's 85.3 was measured before ratings were
  // restricted to the flat, with jumps figures in it.)
  return {
    n: 0,
    mean: 80.0,
    sd: 21.9,
    median: 80,
    grades: { "A+": 117, A: 109, B: 101, C: 81 },
    since: null,
    measured: false,
    pending: true,
  };
}

/**
 * The outlook for one hypothetical mating, as data.
 *
 * Lifted out of the route so the report can ask for three stallions in one
 * request without three round trips through HTTP to our own server. The
 * route below is now a thin wrapper; everything either caller sees comes
 * from here, so they cannot drift.
 */
/**
 * Every runner out of a daughter of the damsire, by any sire — what the
 * damsire brings, independent of any stallion. His daughters that raced are
 * the only ones we can name, so this is the raced-dam subset.
 */
async function damsireProgeny(damsire, { hint = BREEDING_HINT, stored = true } = {}) {
  const none = { horses: [], timedOut: false };
  if (!damsire) return none;
  // Summarised overnight, where it was: the daughters of a big sire are
  // thousands, and their runners more, and a request cannot wait for them.
  if (stored) {
    const kept = await storedGroup("damsire", damsire);
    if (kept) return kept;
  }
  let daughtersShort = false;
  const daughters = await runQuery(
    `SELECT ${hint} DISTINCT horseName
       FROM APIData_Table2
      WHERE sireName = ? AND horseGender IN ('f', 'm')
      LIMIT 3000`,
    [damsire],
  ).catch((err) => {
    // A list that could not be read in time is not an empty list: Dubawi's
    // daughters were being reported as none, and cached as none.
    daughtersShort = true;
    console.warn(`damsire daughters for ${damsire} not read:`, err.message);
    return [];
  });
  const names = daughters.map((d) => d.horseName).filter(Boolean);
  if (!names.length) {
    const out = { horses: [], timedOut: daughtersShort };
    if (stored) {
      keepGroup("damsire", damsire, out);
      if (daughtersShort) buildInBackground("damsire", [damsire]);
    }
    return out;
  }
  const got = { horses: [], timedOut: false };
  for (let i = 0; i < names.length; i += 400) {
    const chunk = names.slice(i, i + 400);
    const part = await horsesWhere(`damName IN (${chunk.map(() => "?").join(", ")})`, chunk, 2000, hint);
    got.horses.push(...part.horses);
    got.timedOut = got.timedOut || part.timedOut;
  }
  for (const h of got.horses) if (!h.damsire) h.damsire = damsire;
  got.horses.sort((a, b) => (b.best ?? 0) - (a.best ?? 0));
  if (stored) {
    keepGroup("damsire", damsire, got);
    if (got.timedOut) buildInBackground("damsire", [damsire]);
  }
  return got;
}

/* ------------------------------------------------------------------ */
/* Summaries kept overnight (breeding/summaries.mjs)                    */
/* ------------------------------------------------------------------ */

const loadSummaries = () => import("./breeding/summaries.mjs");
loadSummaries()
  .then(({ CREATE_SUMMARY, CREATE_BASELINE }) => runQuery(CREATE_SUMMARY, []).then(() => runQuery(CREATE_BASELINE, [])))
  .catch((err) => console.warn("breeding summaries tables:", err.message));

/** A group (a sire's runners, a damsire's daughters' runners) as the night left it, or null. */
async function storedGroup(kind, key) {
  try {
    const { readSummaries, isFresh } = await loadSummaries();
    const row = (await readSummaries(runQuery, kind, [key])).get(key);
    if (isFresh(row)) return { horses: row.body.horses ?? [], timedOut: false, stored: true };
  } catch (err) {
    console.warn(`summaries: ${kind} ${key} not read:`, err.message);
  }
  return null;
}

/**
 * A group just read live, kept for the next caller: written when it came
 * back complete, remembered for the nightly pass when it did not. Off the
 * request path; a failure here costs nobody an answer.
 */
function keepGroup(kind, key, got) {
  if (!key) return;
  loadSummaries()
    .then(({ summaryOf, writeSummary, rememberAsked }) =>
      got?.timedOut ? rememberAsked(runQuery, kind, [key]) : writeSummary(runQuery, kind, key, summaryOf(got?.horses ?? []), { timedOut: false }),
    )
    .catch((err) => console.warn(`summaries: could not keep ${kind} ${key}:`, err.message));
}

/** The live read of a group with a cap of the caller's choosing: the night's, or a background minute's. */
async function readGroupLive(kind, key, hint) {
  if (kind === "damsire") return damsireProgeny(key, { hint, stored: false });
  const got = await horsesWhere("sireName = ?", [key], 5000, hint);
  if (!got.timedOut) {
    const damsireOf = await damsiresOf(got.horses.filter((h) => !h.damsire && h.dam).map((h) => h.dam), hint);
    for (const h of got.horses) if (!h.damsire && h.dam) h.damsire = damsireOf.get(h.dam.toUpperCase()) ?? null;
  }
  return got;
}

/**
 * Sires a request could not read in time, re-read one at a time with a
 * minute each, so a page refreshed a little later has them. One queue, so
 * two refreshes do not start two reads of Galileo.
 */
const backgroundBuilds = new Set();
let backgroundChain = Promise.resolve();
// A pool of a hundred and twenty sires asked for while the database is slow
// is a hundred and twenty timeouts, and a queue that re-read them all at
// once would keep it slow; so the queue is short (the night has the rest)
// and rests a minute after a read of its own runs out of time.
const BACKGROUND_QUEUE_MAX = 25;
const BACKGROUND_REST_MS = 60 * 1000;
function buildInBackground(kind, keys) {
  for (const key of keys) {
    const id = `${kind}|${key}`;
    if (!key || backgroundBuilds.has(id) || backgroundBuilds.size >= BACKGROUND_QUEUE_MAX) continue;
    backgroundBuilds.add(id);
    backgroundChain = backgroundChain
      .then(async () => {
        // Not on top of the population pass: one heavy read at a time.
        if (breedingBaselineInFlight) await breedingBaselineInFlight.catch(() => null);
        const { BACKGROUND_HINT } = await loadSummaries();
        const got = await readGroupLive(kind, key, BACKGROUND_HINT);
        keepGroup(kind, key, got);
        if (!got.timedOut && kind === "sire") sireRatingsCache.delete(key);
        if (got.timedOut) await new Promise((r) => setTimeout(r, BACKGROUND_REST_MS));
      })
      .catch((err) => console.warn(`summaries: background ${kind} ${key} failed:`, err.message))
      .finally(() => backgroundBuilds.delete(id));
  }
}

/**
 * The user's ratings for a mare's foals, by her name, from any list that
 * holds her: a figure the user recorded for a foal our feed holds none for
 * counts in her produce wherever her produce is read.
 */
async function deskRatingsFor(dam) {
  if (!dam) return [];
  try {
    const { ensureFoalRating } = await loadFoals();
    await ensureFoalRating(runQuery);
    return await runQuery(
      `SELECT f.name, f.foaled_date, f.season, f.rating
         FROM mare_foals f JOIN my_mares m ON m.id = f.mare_id
        WHERE f.rating IS NOT NULL AND UPPER(TRIM(m.horse_name)) = ?`,
      [String(dam).toUpperCase()],
    );
  } catch (err) {
    console.warn("desk ratings not read:", err.message);
    return [];
  }
}

/** The rows of mares of a name, from the results table (sex f or m) and the worldwide file (F). */
const femaleRows = (rows = []) =>
  rows.filter((r) => (r?.source === "worldwide" ? String(r?.sex ?? "").toLowerCase() === "f" : /^[fm]$/i.test(String(r?.sex ?? ""))));

/**
 * Arion's foals of every mare of a name, grouped by dam (breeding/damFoals.mjs),
 * kept a week per name: the Stallion x Mare match by her birth year. `wait`
 * is how long a page waits for Arion; past it the rules decide and the answer
 * is kept for the next read.
 */
const damFoalsCache = new Map(); // NAME -> { at, view } | { at, pending }
const DAM_FOALS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
async function arionDamView(dam, { wait = 0 } = {}) {
  const key = String(dam ?? "").toUpperCase();
  if (!key) return null;
  const hit = damFoalsCache.get(key);
  if (hit?.view && Date.now() - hit.at < DAM_FOALS_TTL_MS) return hit.view;
  if (!wait) return hit?.view ?? null;
  let pending = hit?.pending;
  if (!pending) {
    pending = (async () => {
      const { client } = await arion();
      if (typeof client.configured === "function" && !client.configured()) return null;
      const found = await client.search({ kind: "dam", dam: key });
      const { damGroups } = await import("./breeding/damFoals.mjs");
      const candidates = found?.candidates ?? [];
      return { groups: damGroups(candidates, key), capped: candidates.length >= 30 };
    })()
      .then((view) => {
        if (view) damFoalsCache.set(key, { at: Date.now(), view });
        else damFoalsCache.delete(key);
        return view;
      })
      .catch((err) => {
        damFoalsCache.delete(key);
        console.warn(`dam foals ${key}: ${err.message}`);
        return null;
      });
    damFoalsCache.set(key, { at: Date.now(), pending, view: hit?.view ?? null });
    if (damFoalsCache.size > 2000) damFoalsCache.delete(damFoalsCache.keys().next().value);
  }
  return Promise.race([pending, new Promise((r) => setTimeout(() => r(null), wait))]);
}

/**
 * Her produce among foals listed under her name: Arion's list where it
 * settles a foal, the age and sire rules where it does not (18 November
 * 2026: "They need to match by Stallion x Mare (using the mares birth
 * year)"). Returns { kept, left }.
 */
async function herProduce(foals, { dam, year = null, sire = null, country = null, namesakes = [], wait = 0 }) {
  const { hersOnly } = await loadMating();
  const view = await arionDamView(dam, { wait }).catch(() => null);
  if (!view) return hersOnly(foals, { year, sire }, namesakes);
  const { herGroup, judge, otherDams } = await import("./breeding/damFoals.mjs");
  const her = herGroup(view.groups, { year, country });
  const kept = [];
  const left = [];
  const unknown = [];
  for (const f of foals) {
    const j = judge(f, view.groups, her);
    if (j === "hers") kept.push(f);
    else if (j === "other") left.push({ name: f.name, year: f.foalingYear ?? null, why: "Arion lists it under another mare of the name" });
    else unknown.push(f);
  }
  // a full list (under thirty) names all her foals: one it does not list is not hers
  if (!view.capped && year) {
    for (const f of unknown) left.push({ name: f.name, year: f.foalingYear ?? null, why: her ? "not among her foals on Arion" : "Arion lists no foals of hers" });
  } else {
    const r = hersOnly(unknown, { year, sire }, [...namesakes, ...otherDams(view.groups, her)]);
    kept.push(...r.kept);
    left.push(...r.left);
  }
  return { kept, left, arion: { her: her ? `${her.name} (${her.country ?? "?"}) ${her.year ?? ""}`.trim() : null, capped: view.capped } };
}

async function matingOutlook({ sire, dam, damsire: askedDamsire = null, damYear = null }) {
  const { studBookName, describe, pickOwnRow } = await loadMating();
  let damsire = askedDamsire ? studBookName(askedDamsire) : null;

  const [bySire, outOfDam, damRows] = await Promise.all([
    // His runners as the night summarised them, where it has; live otherwise.
    storedGroup("sire", sire).then((kept) => kept ?? horsesWhere("sireName = ?", [sire])),
    horsesWhere("damName = ?", [dam], 200),
    horsesWhere("horseName = ?", [dam], 5),
  ]);
  {
    const { applyDeskRatings } = await loadFoals();
    applyDeskRatings(outOfDam.horses, await deskRatingsFor(dam), studBookName);
  }
  // Her own row, among any namesakes: by year, then by sire, then by career.
  const damOwn = { horses: [pickOwnRow(damRows.horses, { year: damYear, sire: damsire })].filter(Boolean) };

  // The mare's own sire, if the caller did not know it: her own rows say.
  if (!damsire && damOwn.horses[0]?.sire) damsire = studBookName(damOwn.horses[0].sire);
  // her produce only: by her year and her sire, not a namesake's (18 November 2026)
  outOfDam.horses = (await herProduce(outOfDam.horses, { dam, year: damYear ?? damOwn.horses[0]?.foalingYear ?? null, sire: damsire, namesakes: femaleRows(damRows.horses) })).kept;

  // Damsires for the sire's runners, so the same cross can be picked out —
  // only the ones not already known, which for a stored summary is none.
  const unresolved = bySire.horses.filter((h) => !h.damsire && h.dam);
  const damsireOf = unresolved.length ? await damsiresOf(unresolved.map((h) => h.dam)) : new Map();
  let resolved = 0;
  for (const h of unresolved) {
    h.damsire = damsireOf.get(h.dam.toUpperCase()) ?? null;
    if (h.damsire) resolved += 1;
  }
  // Kept for the next caller: a live read that came back complete, or a
  // stored one whose damsires have just been filled in.
  if (!bySire.timedOut && (!bySire.stored || resolved)) keepGroup("sire", sire, bySire);
  else if (bySire.timedOut) buildInBackground("sire", [sire]);
  const nick = damsire
    ? bySire.horses.filter((h) => h.damsire && studBookName(h.damsire) === damsire)
    : [];

  const byDamsire = await damsireProgeny(damsire);

  const population = await populationBaseline();
  const top = (list, n) => list.slice(0, n);
  const worldwide = await worldwideOutlook({ sire, dam, damsire, damYear, damsireOf }).catch((err) => {
    console.warn("breeding worldwide outlook failed:", err.message);
    return null;
  });

  return {
    asked: { sire, dam, damsire, year: damYear },
    population,
    dam: {
      own: damOwn.horses[0] ?? null,
      produce: { ...describe(outOfDam.horses), horses: outOfDam.horses, timedOut: outOfDam.timedOut },
    },
    sire: {
      progeny: { ...describe(bySire.horses), horses: top(bySire.horses, 40), timedOut: bySire.timedOut },
      damsKnown: bySire.horses.filter((h) => h.damsire).length,
    },
    damsire: damsire
      ? { progeny: { ...describe(byDamsire.horses), horses: top(byDamsire.horses, 40), timedOut: byDamsire.timedOut } }
      : null,
    nick: damsire ? { ...describe(nick), horses: nick } : null,
    worldwide,
  };
}

app.get("/api/breeding/mating", async (req, res) => {
  const { studBookName } = await loadMating();
  const sire = studBookName(req.query.sire);
  const dam = studBookName(req.query.dam);
  if (!sire || !dam) return res.status(400).json({ error: "sire and dam are required" });
  try {
    res.json(await matingOutlook({
      sire,
      dam,
      damsire: req.query.damsire ?? null,
      damYear: Number(req.query.year) || null,
    }));
  } catch (err) {
    console.error("breeding mating failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * The mare's half of any mating's outlook: her own record, her produce and
 * her sire's daughters' runners — everything in `/api/breeding/mating` that
 * does not depend on the stallion. A screen ranking every stallion for one
 * mare reads this once and each stallion's runners in bulk
 * (`/api/breeding/sire-ratings`), instead of one full outlook per stallion.
 * The shape is the mating route's with `sire` and `nick` empty, so the same
 * arithmetic reads both.
 */
const mareSideCache = new Map();
app.get("/api/breeding/mare-side", async (req, res) => {
  const { studBookName, describe, pickOwnRow } = await loadMating();
  const dam = studBookName(req.query.dam);
  if (!dam) return res.status(400).json({ error: "dam is required" });
  const yearRaw = Number(req.query.year);
  const damYear = Number.isFinite(yearRaw) && yearRaw > 1900 ? yearRaw : null;
  let damsire = req.query.damsire ? studBookName(req.query.damsire) : null;
  const cacheKey = [dam, damYear, damsire].join("|");
  const hit = mareSideCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return res.json({ ...hit.body, cached: true });
  try {
    const [outOfDam, damRows] = await Promise.all([
      horsesWhere("damName = ?", [dam], 200),
      horsesWhere("horseName = ?", [dam], 5),
    ]);
    {
      const { applyDeskRatings } = await loadFoals();
      applyDeskRatings(outOfDam.horses, await deskRatingsFor(dam), studBookName);
    }
    const own = pickOwnRow(damRows.horses, { year: damYear, sire: damsire });
    if (!damsire && own?.sire) damsire = studBookName(own.sire);
    outOfDam.horses = (await herProduce(outOfDam.horses, { dam, year: damYear ?? own?.foalingYear ?? null, sire: damsire, namesakes: femaleRows(damRows.horses) })).kept;
    const byDamsire = await damsireProgeny(damsire);
    const body = {
      asked: { sire: null, dam, damsire, year: damYear },
      population: await populationBaseline(),
      dam: {
        own: own ?? null,
        produce: { ...describe(outOfDam.horses), horses: outOfDam.horses, timedOut: outOfDam.timedOut },
      },
      sire: null,
      damsire: damsire
        ? { progeny: { ...describe(byDamsire.horses), horses: byDamsire.horses.slice(0, 40), timedOut: byDamsire.timedOut } }
        : null,
      nick: null,
    };
    // A read that ran out of time is not kept for six hours as if it were the answer.
    if (!byDamsire.timedOut && !outOfDam.timedOut) mareSideCache.set(cacheKey, { at: Date.now(), body });
    if (mareSideCache.size > 500) mareSideCache.delete(mareSideCache.keys().next().value);
    res.json(body);
  } catch (err) {
    console.error("breeding mare side failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});


/* ------------------------------------------------------------------------- */
/* One request that assembles a whole mating report                          */
/* ------------------------------------------------------------------------- */

/** A sire's rows from one of the Arion-derived report tables. */
const sireTable = (table, name) =>
  runQuery(
    `SELECT ${BREEDING_HINT} * FROM \`${table}\` WHERE LOWER(TRIM(Sire)) = LOWER(?) LIMIT 200`,
    [name],
  ).catch(() => []);

/** A pedigree we already hold, as a grid. Never goes upstream. */
async function heldGrid({ reference = null, name = null, year = null }) {
  const { gridFromPayload, heldIn } = await loadPedigreeGrid();
  const { findQuery, normaliseName } = await loadPedigreeStore();
  let row = null;
  if (reference) {
    row = await queryOne("SELECT * FROM pedigree_cache WHERE reference = ?", [String(reference)]).catch(() => null);
  }
  if (!row && name) {
    // findQuery answers null for a name that reduces to nothing, and wants a
    // real number for the year or none at all.
    //
    // The conversion has to reject blank before it reaches Number(), because
    // Number(null) is 0 and Number.isFinite(0) is true — so a stallion asked
    // for without a year was looked up as a horse foaled in the year nought,
    // which matches nothing and reported every chart we hold as missing.
    const asked = year === null || year === undefined || year === "" ? null : Number(year);
    const q = findQuery({ name, year: Number.isFinite(asked) ? asked : undefined });
    if (q) row = await queryOne(q.sql, q.args).catch(() => null);
  }
  if (!row) return null;
  let payload;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    return null;
  }
  const grid = gridFromPayload(payload);
  return {
    reference: String(row.reference),
    name: row.display,
    key: row.name_key ?? normaliseName(row.display),
    year: row.foaling_year ?? null,
    sex: row.sex ?? null,
    grid,
    ancestorsHeld: heldIn(grid),
    // The chart itself, for the callers that walk it rather than draw it.
    // Five generations of parentage for a horse who may never have raced is
    // a better pedigree than our parent map can build, so a caller that can
    // use it should have it rather than re-reading the row.
    payload,
  };
}

/**
 * Everything a mating report needs, in one request.
 *
 * The report is a two-page document about one mare and two or three
 * stallions, and it draws on eight sources: her row in the band, her career,
 * her produce, her siblings, her chart, each stallion's chart, each
 * stallion's record at four widths, and each stallion's fee. Fetching those
 * from the page would be a dozen round trips with no way to say which of them
 * failed.
 *
 * ## Nothing here goes upstream
 *
 * Pedigrees come from the cache and only from the cache. `/api/pedigree` on a
 * miss queues behind a deliberate 45-second gap and can take minutes; a
 * report that waits on it does not render, and a report that renders an empty
 * grid claims a mating is free of inbreeding when nobody checked. A chart we
 * do not hold is named in `missing` and the grid is null.
 *
 * ## Stallions are fetched one at a time
 *
 * Each stallion's outlook is four grouped reads of the results table plus the
 * worldwide file. Three of those in parallel is a dozen concurrent queries
 * against a pool of ten, which is how a request that should take thirty
 * seconds takes two minutes. Sequential, capped at three, measured at about
 * eleven seconds each.
 *
 * Every block carries its own failure. A stallion whose figures time out
 * still appears, with `timedOut` set, because "we could not count in time" and
 * "he has no runners" must never look the same.
 */
app.get("/api/breeding/report-data", async (req, res) => {
  const { studBookName } = await loadMating();
  const userId = (req.query.userId ?? "").toString().trim();
  const mareId = Number(req.query.mareId);
  const seasonRaw = Number(req.query.season);
  const season = Number.isFinite(seasonRaw) && seasonRaw > 1900 ? seasonRaw : null;
  const stallions = String(req.query.stallions ?? "")
    .split(",")
    .map((s) => studBookName(s))
    .filter(Boolean)
    .slice(0, 3);

  const missing = [];
  try {
    // The mare: from the band where the caller named one, from the query
    // otherwise, so a report can be drawn for a mare nobody has saved.
    let mare = null;
    if (userId && Number.isFinite(mareId)) {
      mare = await queryOne("SELECT * FROM my_mares WHERE user_id = ? AND id = ?", [userId, mareId]);
      if (!mare) return res.status(404).json({ error: "no such mare for this user" });
    }
    const name = studBookName(mare?.horse_name ?? req.query.mare);
    if (!name) return res.status(400).json({ error: "give a mare: userId and mareId, or mare" });
    const year = Number(mare?.foaling_year ?? req.query.year) || null;
    const sire = studBookName(mare?.sire_name ?? req.query.sire) || null;
    const dam = studBookName(mare?.dam_name ?? req.query.dam) || null;
    const damsire = studBookName(mare?.damsire_name ?? req.query.damsire) || sire || null;

    const [seasons, plan] = mare
      ? await Promise.all([
          runQuery("SELECT * FROM mare_seasons WHERE mare_id = ? ORDER BY season DESC", [mare.id]).catch(() => []),
          season
            ? queryOne(
                "SELECT * FROM mating_plans WHERE mare_id = ? AND season = ? ORDER BY version DESC LIMIT 1",
                [mare.id, season],
              ).catch(() => null)
            : Promise.resolve(null),
        ])
      : [[], null];

    // Her own career, her produce and her siblings. Her sire is the damsire of
    // her foals, which is what makes her side of every cross below.
    const [own, runs, produce, siblings] = await Promise.all([
      horsesWhere("horseName = ?", [name], 5).catch(() => ({ horses: [], timedOut: false })),
      runQuery(
        `SELECT ${BREEDING_HINT} meetingDate, courseName, countryCode, raceTitle, distance, going,
                positionOfficial, numberOfRunners, performanceRating, preRaceMasterRating, raceType
           FROM APIData_Table2 WHERE horseName = ?${year ? " AND YEAR(foalingDate) = ?" : ""}
          ORDER BY meetingDate ASC LIMIT 60`,
        year ? [name, year] : [name],
      ).catch(() => []),
      dam ? horsesWhere("damName = ?", [name], 60).catch(() => ({ horses: [], timedOut: false })) : Promise.resolve({ horses: [], timedOut: false }),
      dam ? horsesWhere("damName = ?", [dam], 60).catch(() => ({ horses: [], timedOut: false })) : Promise.resolve({ horses: [], timedOut: false }),
    ]);

    const { pickOwnRow, describe, hersOnly } = await loadMating();
    const herRow = pickOwnRow(own.horses, { year, sire });
    // her produce only, by her year and sire (18 November 2026)
    produce.horses = (await herProduce(produce.horses, { dam: name, year: year ?? herRow?.foalingYear ?? null, sire: sire ?? herRow?.sire ?? null, country: mare?.country_code ?? null, namesakes: femaleRows(own.horses), wait: 12000 })).kept;
    if (herRow?.damsire) siblings.horses = hersOnly(siblings.horses, { sire: herRow.damsire }).kept;

    const marePedigree = await heldGrid({
      reference: mare?.pedigree_reference ?? null,
      name,
      year,
    }).catch(() => null);
    if (!marePedigree) missing.push("pedigree.mare");

    const out = [];
    for (const stallion of stallions) {
      const block = { name: stallion, missing: [] };
      try {
        block.mating = await matingOutlook({ sire: stallion, dam: name, damsire: sire, damYear: year });
      } catch (err) {
        block.mating = null;
        block.missing.push("mating");
        missing.push(`mating:${stallion}`);
        console.warn(`report-data: mating outlook failed for ${stallion}:`, err.message);
      }
      const [fee, crop, byAge, bySex, byDistance, worldwide, grid] = await Promise.all([
        queryOne(
          "SELECT * FROM stallion_fee WHERE LOWER(TRIM(stallion)) = LOWER(?) LIMIT 1",
          [stallion],
        ).catch(() => null),
        sireTable("sire_crop_reports", stallion),
        sireTable("sire_age_reports", stallion),
        sireTable("sire_sex_reports", stallion),
        sireTable("sire_distance_reports", stallion),
        sireTable("sire_worldwide_reports", stallion),
        heldGrid({ name: stallion }).catch(() => null),
      ]);
      block.fee = fee;
      if (!fee) block.missing.push("fee");
      block.crop = crop;
      block.byAge = byAge;
      block.bySex = bySex;
      block.byDistance = byDistance;
      block.worldwide = worldwide;
      block.pedigree = grid;
      if (!grid) {
        block.missing.push("pedigree");
        missing.push(`pedigree:${stallion}`);
      }
      out.push(block);
    }

    // The user's own ratings for her foals, where our feed holds none.
    if (mare) {
      try {
        const { applyDeskRatings, ensureFoalRating } = await loadFoals();
        await ensureFoalRating(runQuery);
        const deskFoals = await runQuery(
          "SELECT name, foaled_date, season, rating FROM mare_foals WHERE mare_id = ? AND user_id = ? AND rating IS NOT NULL",
          [mare.id, userId],
        );
        applyDeskRatings(produce.horses, deskFoals, studBookName);
      } catch (err) {
        console.warn("report-data: desk ratings not read:", err.message);
      }
    }

    res.json({
      asked: { userId: userId || null, mareId: mare?.id ?? null, mare: name, year, sire, dam, damsire, season, stallions },
      generatedAt: new Date().toISOString(),
      missing,
      mare: {
        row: mare,
        own: herRow,
        runs,
        seasons,
        plan: plan ? { ...plan, preferences: parseJsonCol(plan.preferences), ruledOut: parseJsonCol(plan.ruled_out) } : null,
        timedOut: own.timedOut,
      },
      produce: { ...describe(produce.horses), horses: produce.horses, timedOut: produce.timedOut },
      family: { siblings: siblings.horses.filter((h) => h.name !== name), timedOut: siblings.timedOut },
      pedigree: marePedigree,
      stallions: out,
    });
  } catch (err) {
    console.error("report-data failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Which pedigrees a band still needs, in the order they are worth fetching.
 *
 * One mare's chart turns the inbreeding screen on for her whole shortlist;
 * one more stallion adds one row to it. So mares come first, and among them
 * the ones with a plan already written, because those are the reports someone
 * is waiting to print. The warming script reads this rather than deciding for
 * itself, so the queue follows the user's work.
 */
app.get("/api/breeding/warm-targets", async (req, res) => {
  const userId = (req.query.userId ?? "").toString().trim();
  try {
    // Every mare on the user's list, not only the ones filed under a band.
    // A mare with no client is still a mare whose report cannot be written,
    // and filtering her out here meant she was never once attempted — the
    // queue simply did not know she existed. Banded mares still come first,
    // and those with a plan against them first of all, because that is the
    // work somebody is waiting on.
    const mares = await runQuery(
      `SELECT m.id, m.horse_name, m.foaling_year, m.pedigree_reference, m.client_name, m.country_code,
              (SELECT COUNT(*) FROM mating_plans p WHERE p.mare_id = m.id) AS plans
         FROM my_mares m
        ${userId ? "WHERE m.user_id = ?" : ""}
        ORDER BY (m.client_name IS NULL), plans DESC, m.horse_name`,
      userId ? [userId] : [],
    ).catch(() => []);

    const wanted = await runQuery(
      `SELECT DISTINCT p.preferences, p.season FROM mating_plans p${userId ? " WHERE p.user_id = ?" : ""}`,
      userId ? [userId] : [],
    ).catch(() => []);
    const stallions = new Map();
    for (const row of wanted) {
      for (const pref of parseJsonCol(row.preferences) ?? []) {
        const n = String(pref?.stallion ?? "").trim();
        if (n) stallions.set(n.toUpperCase(), { name: n, season: row.season });
      }
    }
    const covering = await runQuery(
      `SELECT DISTINCT covering_sire FROM mare_seasons WHERE covering_sire IS NOT NULL${userId ? " AND user_id = ?" : ""}`,
      userId ? [userId] : [],
    ).catch(() => []);

    const held = new Set(
      (await runQuery("SELECT reference, name_key FROM pedigree_cache", []).catch(() => [])).map((r) => String(r.name_key)),
    );
    const { mareNameKey: key } = await loadMares();

    const targets = [];
    for (const m of mares) {
      if (held.has(key(m.horse_name))) continue;
      targets.push({
        name: m.horse_name,
        year: m.foaling_year || null,
        // Where she was foaled, because for a mare whose name is shared it is
        // the fact that settles which horse she is. The source lists every
        // Fallen Angel it holds and two of them are 2021 mares — one GB, one
        // DEN — so a year alone leaves the warmer with two candidates and no
        // way to choose. Without this the caller could only give up.
        country: m.country_code || null,
        ref: m.pedigree_reference || null,
        what: "mare",
        mareId: m.id,
        client: m.client_name || null,
        plans: Number(m.plans ?? 0),
      });
    }
    for (const [, s] of stallions) {
      if (held.has(key(s.name))) continue;
      targets.push({ name: s.name, year: null, ref: null, what: "stallion", season: s.season });
    }
    for (const c of covering) {
      const n = String(c.covering_sire);
      if (held.has(key(n)) || stallions.has(n.toUpperCase())) continue;
      targets.push({ name: n, year: null, ref: null, what: "covering" });
    }

    res.json({ count: targets.length, held: held.size, targets });
  } catch (err) {
    console.error("warm targets failed:", err.message);
    res.status(500).json({ error: "database error" });
  }
});

/**
 * A first draft of the four paragraphs, from the figures already on the page.
 *
 * The user writes these, and will go on writing them: what this does is turn
 * a stats payload and a handful of the agent's own notes into prose in the
 * house idiom so there is something to edit rather than a blank box. It never
 * persists — the page saves the result through the plan routes, so an
 * unreviewed draft cannot become the record by accident.
 *
 * The one rule that matters is that it may not invent a number. Every figure
 * it writes is checked back against the payload it was given and anything
 * unaccounted for comes back in `warnings`, where the editor can see it.
 */
app.post("/api/breeding/report-draft", express.json({ limit: "4mb" }), async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(501).json({
      error: "report drafting is not configured on this server; ANTHROPIC_API_KEY is not set",
    });
  }
  try {
    const { draftReport } = await import("./ai/reportDraft.mjs");
    const { anthropicClient } = await import("./ai/agent.mjs");
    const out = await draftReport({
      anthropic: anthropicClient(),
      ...(req.body ?? {}),
    });
    res.json(out);
  } catch (err) {
    console.error("report draft failed:", err.message);
    res.status(err?.status === 400 ? 400 : 502).json({
      error: "report draft failed",
      detail: String(err.message ?? "").slice(0, 400),
    });
  }
});

/* ------------------------------------------------------------------------- */
/* Nicks: this stallion over mares by that one, at three widths               */
/* ------------------------------------------------------------------------- */

const loadNicks = () => import("./breeding/nicks.mjs");

/** Sons of a horse who stand as sires themselves — one generation, not a line. */
async function sonsOf(key) {
  const rows = await runQuery(
    `SELECT ${BREEDING_HINT} DISTINCT p.horse_key
       FROM horse_parents p
      WHERE p.sire_key = ?
        AND EXISTS (SELECT 1 FROM nick_stats n WHERE n.sire_key = p.horse_key)
      LIMIT 400`,
    [key],
  ).catch(() => []);
  return rows.map((r) => String(r.horse_key));
}

/**
 * What our data says about a cross.
 *
 * Three widths, because the user's own reports quote three:
 *
 *   direct        Frankel over Kingman mares
 *   sireLine      Frankel over mares from Kingman's sire line
 *   grandsireLine Galileo's sons over mares from Kingman's line
 *
 * Plus the damsire's own record — which stallions his daughters have worked
 * with, ranked — because "there isn't one particular stallion or line which
 * works" is a finding a breeder needs the table to show, not a sentence to
 * take on trust.
 */
app.get("/api/breeding/nicks", async (req, res) => {
  const { studKey, describeCross, thinnessNotes } = await loadNicks();
  const sire = studKey(req.query.sire);
  const damsire = studKey(req.query.damsire);
  if (!sire || !damsire) return res.status(400).json({ error: "sire and damsire are required" });

  try {
    const built = await queryOne(
      `SELECT MAX(crop_to) AS cropTo, COUNT(*) AS crosses FROM nick_stats`,
      [],
    ).catch(() => null);
    if (!built || !Number(built.crosses)) {
      return res.json({
        asked: { sire, damsire },
        missing: true,
        reason: "nick statistics have not been built on this server yet",
      });
    }

    const rowsFor = (sires, damsires) =>
      runQuery(
        `SELECT * FROM nick_stats
          WHERE sire_key IN (${sires.map(() => "?").join(", ")})
            AND damsire_key IN (${damsires.map(() => "?").join(", ")})`,
        [...sires, ...damsires],
      ).catch(() => []);

    // The damsire's sire line needs his own sire, which is the parent map's
    // job; a damsire we have no parent for gives a line of one.
    const damsireSire = await queryOne("SELECT sire_key FROM horse_parents WHERE horse_key = ?", [damsire]).catch(() => null);
    const sireSire = await queryOne("SELECT sire_key FROM horse_parents WHERE horse_key = ?", [sire]).catch(() => null);

    const [damsireLine, sireLineKeys, grandsireLineKeys] = await Promise.all([
      damsireSire?.sire_key
        ? sonsOf(String(damsireSire.sire_key)).then((sons) => [...new Set([damsire, ...sons])])
        : Promise.resolve([damsire]),
      sonsOf(sire).then((sons) => [...new Set([sire, ...sons])]),
      sireSire?.sire_key
        ? sonsOf(String(sireSire.sire_key)).then((sons) => [...new Set([String(sireSire.sire_key), ...sons])])
        : Promise.resolve([]),
    ]);

    const [directRows, sireLineRows, grandsireRows, damsireRows, leading, cover] = await Promise.all([
      rowsFor([sire], [damsire]),
      rowsFor([sire], damsireLine),
      grandsireLineKeys.length ? rowsFor(grandsireLineKeys, damsireLine) : Promise.resolve([]),
      runQuery(
        `SELECT sire_key, runners, stakes_winners, group_winners, g1_winners, sw_pct
           FROM nick_stats WHERE damsire_key = ? AND runners >= 3
          ORDER BY stakes_winners DESC, runners DESC LIMIT 25`,
        [damsire],
      ).catch(() => []),
      // The best of the cross, named — a figure without a horse beside it is
      // not something a breeder can check.
      runQuery(
        `SELECT ${BREEDING_HINT} h.horse_name, h.foaling_year, h.foaling_country, h.sex,
                h.g1_wins, h.g_wins, h.s_wins, h.dam,
                COALESCE(h.turf_prize_usd, 0) + COALESCE(h.aw_prize_usd, 0) AS prize
           FROM breeding_horses h
           JOIN horse_parents p ON p.horse_key = h.dam_key
          WHERE h.sire_key = ? AND p.sire_key = ?
          ORDER BY h.g1_wins DESC, h.g_wins DESC, h.s_wins DESC, prize DESC
          LIMIT 8`,
        [sire, damsire],
      ).catch(() => []),
      runQuery(
        `SELECT ${BREEDING_HINT} COUNT(*) AS total, SUM(p.horse_key IS NOT NULL) AS known
           FROM breeding_horses h LEFT JOIN horse_parents p ON p.horse_key = h.dam_key
          WHERE h.sire_key = ?`,
        [sire],
      ).catch(() => []),
    ]);

    const total = Number(cover?.[0]?.total ?? 0);
    const known = Number(cover?.[0]?.known ?? 0);
    const coverage = total ? known / total : null;
    const direct = describeCross(directRows, { sire, damsire });

    res.json({
      asked: { sire, damsire },
      direct,
      sireLine: {
        ...describeCross(sireLineRows, { sire, damsire }),
        over: damsireLine,
      },
      grandsireLine: grandsireLineKeys.length
        ? { ...describeCross(grandsireRows, { sire: sireSire?.sire_key ?? null, damsire }), by: grandsireLineKeys, over: damsireLine }
        : null,
      damsireRecord: damsireRows.map((r) => ({
        sire: String(r.sire_key),
        runners: Number(r.runners),
        stakesWinners: Number(r.stakes_winners),
        groupWinners: Number(r.group_winners),
        g1Winners: Number(r.g1_winners),
        swPct: r.sw_pct === null ? null : Number(r.sw_pct),
      })),
      leading: leading.map((h) => ({
        name: String(h.horse_name),
        year: h.foaling_year ?? null,
        country: h.foaling_country ?? null,
        sex: h.sex ?? null,
        dam: h.dam ?? null,
        g1Wins: Number(h.g1_wins ?? 0),
        groupWins: Number(h.g_wins ?? 0),
        stakesWins: Number(h.s_wins ?? 0),
        prizeUsd: Number(h.prize ?? 0),
      })),
      coverage,
      notes: thinnessNotes({ coverage, cropFrom: direct.cropFrom, cropTo: direct.cropTo }),
      builtTo: built.cropTo ?? null,
    });
  } catch (err) {
    console.error("breeding nicks failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Every damsire a stallion has been crossed with, best first.
 *
 * `/api/breeding/nicks` answers one pairing; a stallion's page asks the
 * reverse — over mares by whom has he done best? — and so does screening a
 * list of mares for him, where each mare's sire is the damsire of her foal.
 * `nick_stats` is keyed (sire_key, damsire_key), so every row for one sire is
 * a read of the primary key's prefix: instant, however many crosses he has.
 *
 * `overall` is the sum of his rows, which is his record over the runners
 * whose dams we can name — the right denominator for an index, since a
 * cross's strike rate is only comparable to his own measured the same way.
 * Crosses below `min` runners are left out of the list (they are in
 * `overall`): three runners is the floor below which a strike rate is noise.
 */
app.get("/api/breeding/nicks/by-sire", async (req, res) => {
  const { studKey, describeCross } = await loadNicks();
  const sire = studKey(req.query.sire);
  if (!sire) return res.status(400).json({ error: "sire is required" });
  const min = Math.min(50, Math.max(1, Number(req.query.min) || 3));
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));

  try {
    const built = await queryOne(
      `SELECT MAX(crop_to) AS cropTo, COUNT(*) AS crosses FROM nick_stats`,
      [],
    ).catch(() => null);
    if (!built || !Number(built.crosses)) {
      return res.json({
        asked: { sire },
        missing: true,
        reason: "nick statistics have not been built on this server yet",
      });
    }
    const rows = await runQuery(
      `SELECT * FROM nick_stats WHERE sire_key = ? ORDER BY stakes_winners DESC, runners DESC`,
      [sire],
    );
    const overall = describeCross(rows, { sire, damsire: null });
    const crosses = rows
      .filter((r) => Number(r.runners) >= min)
      .slice(0, limit)
      .map((r) => ({
        damsire: String(r.damsire_key),
        runners: Number(r.runners) || 0,
        winners: Number(r.winners) || 0,
        stakesWinners: Number(r.stakes_winners) || 0,
        groupWinners: Number(r.group_winners) || 0,
        g1Winners: Number(r.g1_winners) || 0,
        blackType: Number(r.black_type) || 0,
        cropFrom: r.crop_from ?? null,
        cropTo: r.crop_to ?? null,
      }));
    res.json({ asked: { sire, min, limit }, overall, crosses, total: rows.length, builtTo: built.cropTo ?? null });
  } catch (err) {
    console.error("nicks by sire failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Every stallion crossed with one damsire, best first: the reverse of
 * `by-sire`.
 *
 * Ranking the roster's stallions for one mare asks how each has done over
 * mares by her sire — her sire is her foal's damsire — and `/api/breeding/
 * nicks` answers only the twenty-five best of those. `nick_stats` is indexed
 * on damsire_key, so the whole list is one indexed read.
 */
// Indexed, and still 11 s cold on 23 October for Dansili's six hundred
// crosses, 1 s warm: the table only changes in the night, so a damsire's
// list is kept for the day and the cache is emptied when the nicks rebuild.
const damsireCrossCache = new Map();
const DAMSIRE_CROSS_TTL_MS = 12 * 60 * 60 * 1000;

app.get("/api/breeding/nicks/by-damsire", async (req, res) => {
  const { studKey } = await loadNicks();
  const damsire = studKey(req.query.damsire);
  if (!damsire) return res.status(400).json({ error: "damsire is required" });
  const min = Math.min(50, Math.max(1, Number(req.query.min) || 1));
  const limit = Math.min(5000, Math.max(1, Number(req.query.limit) || 3000));
  const cacheKey = `${damsire}|${min}|${limit}`;
  const hit = damsireCrossCache.get(cacheKey);
  if (hit && Date.now() - hit.at < DAMSIRE_CROSS_TTL_MS) return res.json({ ...hit.body, cached: true });

  try {
    const built = await queryOne(
      `SELECT MAX(crop_to) AS cropTo, COUNT(*) AS crosses FROM nick_stats`,
      [],
    ).catch(() => null);
    if (!built || !Number(built.crosses)) {
      return res.json({
        asked: { damsire },
        missing: true,
        reason: "nick statistics have not been built on this server yet",
      });
    }
    const rows = await runQuery(
      `SELECT * FROM nick_stats WHERE damsire_key = ? AND runners >= ?
        ORDER BY stakes_winners DESC, runners DESC LIMIT ${limit}`,
      [damsire, min],
    );
    const sires = rows.map((r) => ({
      sire: String(r.sire_key),
      runners: Number(r.runners) || 0,
      winners: Number(r.winners) || 0,
      stakesWinners: Number(r.stakes_winners) || 0,
      groupWinners: Number(r.group_winners) || 0,
      g1Winners: Number(r.g1_winners) || 0,
      blackType: Number(r.black_type) || 0,
      cropFrom: r.crop_from ?? null,
      cropTo: r.crop_to ?? null,
    }));
    const body = { asked: { damsire, min, limit }, sires, total: sires.length, builtTo: built.cropTo ?? null };
    damsireCrossCache.set(cacheKey, { at: Date.now(), body });
    if (damsireCrossCache.size > 300) damsireCrossCache.delete(damsireCrossCache.keys().next().value);
    res.json(body);
  } catch (err) {
    console.error("nicks by damsire failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Many sires' runners, summarised on their best figures.
 *
 * The mating route reads one sire's runners to place a foal against the
 * population; a screen ranking the roster for one mare needs the same
 * summary for every stallion on it. `sires` is a list ("Dubawi|Frankel"),
 * read six sires to a query and three queries at a time, each under a longer
 * cap than the site's usual nine seconds, because a big sire's runners are
 * twenty thousand runs. A group of sires that runs out of time is named in
 * `timedOut` rather than answered as none. Answers are kept for twelve hours:
 * a stallion's record moves with a season, not an afternoon.
 */
const loadSires = () => import("./breeding/sires.mjs");
const sireRatingsCache = new Map();
const SIRE_RATINGS_TTL_MS = 12 * 60 * 60 * 1000;
const SIRE_RATINGS_HINT = "/*+ MAX_EXECUTION_TIME(25000) */";
const isQueryTimeout = (err) =>
  err?.code === "ER_QUERY_TIMEOUT" || /max_execution_time|maximum statement execution/i.test(err?.message ?? "");

app.get("/api/breeding/sire-ratings", async (req, res) => {
  const { parseSireList, sireRunnersSql, summariseSires, SIRES_PER_QUERY } = await loadSires();
  const { ratingsView, readSummaries, isFresh } = await loadSummaries();
  const sires = parseSireList(req.query.sires);
  if (!sires.length) return res.status(400).json({ error: "give sires, separated by |" });

  const out = {};
  let wanted = [];
  // Where each answer came from, for the page and for anyone checking.
  const served = { cached: [], stored: [], live: [], short: [] };
  for (const s of sires) {
    const hit = sireRatingsCache.get(s);
    if (hit && Date.now() - hit.at < SIRE_RATINGS_TTL_MS) {
      out[s] = hit.body;
      served.cached.push(s);
    } else wanted.push(s);
  }
  // The night's summaries next: the biggest sires are exactly the ones a
  // request cannot read in time, and they were read overnight.
  if (wanted.length) {
    try {
      const kept = await readSummaries(runQuery, "sire", wanted);
      wanted = wanted.filter((s) => {
        const row = kept.get(s);
        if (!isFresh(row)) return true;
        out[s] = ratingsView(row.body);
        sireRatingsCache.set(s, { at: Date.now(), body: out[s] });
        served.stored.push(s);
        return false;
      });
    } catch (err) {
      console.warn("sire ratings: summaries not read:", err.message);
    }
  }
  const chunks = [];
  for (let i = 0; i < wanted.length; i += SIRES_PER_QUERY) chunks.push(wanted.slice(i, i + SIRES_PER_QUERY));

  try {
    const timedOut = [];
    for (let i = 0; i < chunks.length; i += 3) {
      const wave = chunks.slice(i, i + 3);
      const done = await Promise.all(
        wave.map((chunk) =>
          runnerReads(() => runQuery(sireRunnersSql(chunk.length, SIRE_RATINGS_HINT), chunk))
            .then((rows) => ({ chunk, summary: summariseSires(rows, chunk, { keepHorses: true }) }))
            .catch((err) => {
              if (isQueryTimeout(err)) return { chunk, timedOut: true };
              throw err;
            }),
        ),
      );
      for (const d of done) {
        if (d.timedOut) {
          timedOut.push(...d.chunk);
          continue;
        }
        for (const s of d.chunk) {
          const full = d.summary[s];
          out[s] = ratingsView(full);
          sireRatingsCache.set(s, { at: Date.now(), body: out[s] });
          served.live.push(s);
          keepGroup("sire", s, { horses: full?.horses ?? [], timedOut: false });
        }
      }
    }
    // The ones that ran out of time: remembered for the night, and re-read
    // one at a time in the background, so a refresh in a minute has them.
    if (timedOut.length) {
      loadSummaries()
        .then(({ rememberAsked }) => rememberAsked(runQuery, "sire", timedOut))
        .catch((err) => console.warn("sire ratings: not remembered:", err.message));
      buildInBackground("sire", timedOut);
    }
    if (sireRatingsCache.size > 4000) {
      for (const k of [...sireRatingsCache.keys()].slice(0, 1000)) sireRatingsCache.delete(k);
    }
    served.short = timedOut;
    res.json({
      asked: sires,
      sires: out,
      served,
      timedOut,
      population: await populationBaseline(),
      basis: "Each runner's best Timeform figure on the flat on our results table (the better of master and performance), 1 to 140; figures earned over jumps are not counted.",
    });
  } catch (err) {
    console.error("sire ratings failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * The season's two-year-olds, by sire: which stallions have the highest
 * rated juveniles.
 *
 * One pass over a season's runs, grouped by horse, is too dear to sit on a
 * request, so the first caller starts it and is told it is being measured
 * (202, with how long to wait); the answer is kept for six hours and every
 * caller after gets it at once. The same arrangement as the population
 * baseline, and for the same reason.
 */
const juvenileCache = new Map();
const juvenileInFlight = new Map();
const JUVENILE_TTL_MS = 6 * 60 * 60 * 1000;

function measureJuveniles(season) {
  if (juvenileInFlight.has(season)) return juvenileInFlight.get(season);
  const job = (async () => {
    const { juvenileSql, juvenileArgs, juvenileSires } = await loadSires();
    const rows = await runQuery(juvenileSql("/*+ MAX_EXECUTION_TIME(150000) */"), juvenileArgs(season));
    const sires = juvenileSires(rows, { limit: 400 });
    const body = {
      season,
      sires,
      horses: rows.length,
      basis:
        `Two-year-olds of ${season} (foaled in ${season - 2}) on our results table, on their best Timeform figure ` +
        `from ${season}'s runs. Ranked on each sire's best, then the average of his best three.`,
      generatedAt: new Date().toISOString(),
    };
    juvenileCache.set(season, { at: Date.now(), body });
    return body;
  })()
    .catch((err) => {
      console.error(`juvenile sires ${season} failed:`, err.message);
      return null;
    })
    .finally(() => juvenileInFlight.delete(season));
  juvenileInFlight.set(season, job);
  return job;
}

app.get("/api/breeding/juvenile-sires", async (req, res) => {
  const now = new Date();
  const asked = Number(req.query.season);
  const season = Number.isInteger(asked) && asked > 2000 && asked <= now.getUTCFullYear() ? asked : now.getUTCFullYear();
  const hit = juvenileCache.get(season);
  if (hit && Date.now() - hit.at < JUVENILE_TTL_MS) return res.json({ ...hit.body, cached: true });

  const job = measureJuveniles(season);
  const first = await Promise.race([job, new Promise((r) => setTimeout(() => r("waiting"), 20000))]);
  if (first && first !== "waiting") return res.json(first);
  if (first === null) return res.status(500).json({ error: "the season could not be read" });
  res.status(202).json({ season, status: "measuring", retryAfter: 20 });
});

/**
 * A mare's family on the racecourse: her own record, her produce, her dam's
 * produce and her granddam's.
 *
 * A mating report's sibling table — the foal's half-brothers and sisters, the
 * mare's own brothers and sisters, her dam's — is four grouped reads keyed on
 * the dam's name, each cheap on its own and each capped like the rest of this
 * family of routes. The second and third dams come from the rows of the mare
 * and her dam where the caller does not name them: a mare who raced carries
 * her dam on every run.
 *
 * Dams are counted from the foal, as a catalogue page counts them: `dam` is
 * the mare asked about, `secondDam` her dam, `thirdDam` her granddam. So
 * `siblings` is the second dam's produce and `thirdDamProduce` the third's.
 */
const loadAges = () => import("./breeding/ages.mjs");
const loadUplift = () => import("./breeding/uplift.mjs");

/**
 * Stakes rates by the sire's age at the cover and the mare's age at foaling,
 * over every runner in the database whose dam raced here (and whose sire did,
 * for his age). One grouped read of the whole table, so the first caller
 * starts it and is told it is being measured, as the juvenile list is; the
 * answer is kept for six hours. With `sire`, his runners alone, read on the
 * request. Asked for by the Prudenzia write-up (23 October 2026: "What is the
 * optimal combination of sire age x mare age").
 */
const AGE_SINCE = "2008-01-01";
const AGE_TTL_MS = 6 * 60 * 60 * 1000;
let ageGridCache = null;
let ageGridInFlight = null;
const ageGridSireCache = new Map();

function measureAgeGrid() {
  if (ageGridInFlight) return ageGridInFlight;
  ageGridInFlight = (async () => {
    const { ageGridSql, ageGridArgs, ageGrid } = await loadAges();
    const rows = await runQuery(ageGridSql({ hint: "/*+ MAX_EXECUTION_TIME(170000) */" }), ageGridArgs({ since: AGE_SINCE }));
    const body = {
      ...ageGrid(rows),
      since: AGE_SINCE,
      basis:
        "Every runner on the flat in our database foaled since 2008. The grid holds those whose dam raced here, so her age at foaling is known, " +
        "with the sire's age at the cover where he raced here too, else under unknownSire; population counts every runner, ages known or not. " +
        "stakesIndex is a cell's stakes winners against the sum of its runners' sires' own stakes rates (100 = par). " +
        "Stakes is Listed and above; rates are per runner, not per foal.",
      generatedAt: new Date().toISOString(),
    };
    ageGridCache = { at: Date.now(), body };
    return body;
  })()
    .catch((err) => {
      console.error("age grid failed:", err.message);
      return null;
    })
    .finally(() => {
      ageGridInFlight = null;
    });
  return ageGridInFlight;
}

/**
 * The age grid and the uplift reads scan the whole results table, and on 28
 * October 2026 three calls to them held up every other lookup on the database
 * for about ten minutes. They stay off unless BREEDING_HEAVY_READS=1 is set,
 * until their figures are precomputed off the request path.
 */
const heavyReadsOn = () => process.env.BREEDING_HEAVY_READS === "1";
const heavyReadsOff = (res) =>
  res.status(503).json({
    error: "this read is switched off: it scans the whole results table and slows the database for everyone",
    enable: "set BREEDING_HEAVY_READS=1 on the service",
  });

app.get("/api/breeding/age-effects", async (req, res) => {
  if (!heavyReadsOn()) return heavyReadsOff(res);
  const { studBookName } = await loadMating();
  const sire = req.query.sire ? studBookName(req.query.sire) : null;
  try {
    if (sire) {
      const hit = ageGridSireCache.get(sire);
      if (hit && Date.now() - hit.at < AGE_TTL_MS) return res.json({ ...hit.body, cached: true });
      const { ageGridSql, ageGridArgs, ageGrid } = await loadAges();
      const rows = await runQuery(ageGridSql({ sire, hint: "/*+ MAX_EXECUTION_TIME(60000) */" }), ageGridArgs({ since: AGE_SINCE, sire }));
      const body = { sire, ...ageGrid(rows), since: AGE_SINCE, generatedAt: new Date().toISOString() };
      ageGridSireCache.set(sire, { at: Date.now(), body });
      return res.json(body);
    }
    if (ageGridCache && Date.now() - ageGridCache.at < AGE_TTL_MS) return res.json({ ...ageGridCache.body, cached: true });
    const job = measureAgeGrid();
    const first = await Promise.race([job, new Promise((r) => setTimeout(() => r("waiting"), 20000))]);
    if (first && first !== "waiting") return res.json(first);
    if (first === null) return res.status(500).json({ error: "the grid could not be read" });
    res.status(202).json({ status: "measuring", retryAfter: 30 });
  } catch (err) {
    if (isQueryTimeout(err)) return res.status(504).json({ error: "timed out", sire });
    console.error("age effects failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * A stallion's uplift: his runners against the same mares' other foals by
 * other sires, and with `damsire` the same over that sire's daughters, which
 * is the cross's uplift. Kept for six hours per question.
 */
const upliftCache = new Map();
app.get("/api/breeding/sire-uplift", async (req, res) => {
  if (!heavyReadsOn()) return heavyReadsOff(res);
  const { studBookName } = await loadMating();
  const sire = studBookName(req.query.sire);
  const damsire = req.query.damsire ? studBookName(req.query.damsire) : null;
  if (!sire) return res.status(400).json({ error: "sire is required" });
  const key = `${sire}|${damsire ?? ""}`;
  const hit = upliftCache.get(key);
  if (hit && Date.now() - hit.at < AGE_TTL_MS) return res.json({ ...hit.body, cached: true });
  try {
    const { upliftSql, upliftArgs, upliftSummary } = await loadUplift();
    const rows = await runQuery(upliftSql({ damsire, hint: "/*+ MAX_EXECUTION_TIME(90000) */" }), upliftArgs({ since: AGE_SINCE, sire, damsire }));
    const body = {
      asked: { sire, damsire },
      ...upliftSummary(rows),
      since: AGE_SINCE,
      basis:
        "Each of his rated runners in our database against the mean best rating of the dam's other foals by other sires that raced here; " +
        "uplift is the mean of those differences. With a damsire, his runners out of that sire's daughters only.",
      generatedAt: new Date().toISOString(),
    };
    if (upliftCache.size > 2000) upliftCache.clear();
    upliftCache.set(key, { at: Date.now(), body });
    res.json(body);
  } catch (err) {
    if (isQueryTimeout(err)) return res.status(504).json({ error: "timed out", sire, damsire });
    console.error("sire uplift failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Career-high Timeform figures for a list of horses, for the stallions on
 * Matings and their own pages (17 November 2026: "On the stallion page could
 * you add in their career high TF rating"). The best flat figure on either of
 * Timeform's scales, as every other read of a horse's best, from the results
 * we hold (Britain, Ireland and France). Asked in one go for the roster; each
 * answer kept for a day, as a retired horse's figure does not move.
 *
 * POST { horses: [{ name, year }] } -> { horses: { "KINGMAN|2011": { best, runs, lastRun, or, orRuns } } }
 * `or` is his highest official rating on the runs timeform_symbols holds.
 */
const careerHighs = new Map(); // "NAME|year" -> { at, value }
const CAREER_HIGH_TTL_MS = 24 * 60 * 60 * 1000;
app.post("/api/breeding/career-highs", express.json({ limit: "512kb" }), async (req, res) => {
  const { studBookName } = await loadMating();
  const asked = Array.isArray(req.body?.horses) ? req.body.horses.slice(0, 5000) : [];
  const want = new Map(); // name -> Set(year|null)
  for (const h of asked) {
    const name = studBookName(h?.name);
    if (!name) continue;
    const y = Number(h?.year);
    if (!want.has(name)) want.set(name, new Set());
    want.get(name).add(Number.isFinite(y) && y > 1900 ? y : null);
  }
  const key = (name, year) => `${name}|${year ?? ""}`;
  const out = {};
  const fresh = (k) => {
    const c = careerHighs.get(k);
    return c && Date.now() - c.at < CAREER_HIGH_TTL_MS ? c : null;
  };
  const toRead = [...want.keys()].filter((n) => [...want.get(n)].some((y) => !fresh(key(n, y))));
  let timedOut = false;
  for (let i = 0; i < toRead.length; i += 300) {
    const chunk = toRead.slice(i, i + 300);
    const got = await horsesWhere(`horseName IN (${chunk.map(() => "?").join(", ")})`, chunk, 20000).catch(() => ({ horses: [], timedOut: true }));
    timedOut = timedOut || got.timedOut;
    const byName = new Map();
    for (const h of got.horses) {
      const n = String(h.name).toUpperCase();
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push(h);
    }
    // his highest official rating, from the runs timeform_symbols keeps
    // (17 November 2026: "We should hold OR in our timeform db"); none where
    // the column is not there yet
    const ors = new Map();
    const orRows = await runQuery(
      `SELECT UPPER(horseName) AS n, YEAR(foalingDate) AS y, MAX(officialRating) AS orHigh, COUNT(officialRating) AS orRuns
         FROM timeform_symbols
        WHERE horseName IN (${chunk.map(() => "?").join(", ")}) AND officialRating IS NOT NULL
        GROUP BY UPPER(horseName), YEAR(foalingDate)`,
      chunk,
    ).catch(() => []);
    for (const r of orRows) ors.set(`${r.n}|${r.y ?? ""}`, { or: Number(r.orHigh) || null, orRuns: Number(r.orRuns) || 0 });
    for (const n of chunk) {
      const rows = byName.get(n) ?? [];
      for (const y of want.get(n)) {
        // a namesake of another year is not him; with no year asked, the best-run one
        const h = y ? rows.find((r) => r.foalingYear === y) : rows.slice().sort((a, b) => (b.runs ?? 0) - (a.runs ?? 0))[0];
        const o = ors.get(`${n}|${y ?? h?.foalingYear ?? ""}`) ?? (y ? null : [...ors.entries()].find(([k]) => k.startsWith(`${n}|`))?.[1]) ?? null;
        const value = h || o ? { best: h?.best ?? null, bestJumps: h?.bestJumps ?? null, runs: h?.runs ?? 0, lastRun: h?.lastRun ?? null, or: o?.or ?? null, orRuns: o?.orRuns ?? 0 } : null;
        if (!got.timedOut) careerHighs.set(key(n, y), { at: Date.now(), value });
      }
    }
  }
  for (const [n, years] of want) {
    for (const y of years) {
      const c = careerHighs.get(key(n, y));
      if (c?.value) out[key(n, y)] = c.value;
    }
  }
  return res.json({ horses: out, asked: asked.length, timedOut });
});

app.get("/api/breeding/family", async (req, res) => {
  const { studBookName, pickOwnRow } = await loadMating();
  const dam = studBookName(req.query.dam);
  if (!dam) return res.status(400).json({ error: "dam is required" });
  const yearRaw = Number(req.query.year);
  const year = Number.isFinite(yearRaw) && yearRaw > 1900 ? yearRaw : null;
  const sire = req.query.sire ? studBookName(req.query.sire) : null;
  const empty = { horses: [], timedOut: false };

  try {
    const own = await horsesWhere("horseName = ?", [dam], 5).catch(() => empty);
    const her = pickOwnRow(own.horses, { year, sire });
    const secondDam = studBookName(req.query.secondDam) || (her?.dam ? studBookName(her.dam) : null);

    const [produce, siblings, secondDamRows] = await Promise.all([
      horsesWhere("damName = ?", [dam], 80).catch(() => empty),
      secondDam ? horsesWhere("damName = ?", [secondDam], 80).catch(() => empty) : Promise.resolve(empty),
      secondDam ? horsesWhere("horseName = ?", [secondDam], 5).catch(() => empty) : Promise.resolve(empty),
    ]);
    // The user's own ratings over her produce, as every other read of it:
    // the report's family panel showed Sumaco unrated beside a mare reading
    // that counted his 96.
    try {
      const { applyDeskRatings } = await loadFoals();
      applyDeskRatings(produce.horses, await deskRatingsFor(dam), studBookName);
    } catch (err) {
      console.warn("family: desk ratings not read:", err.message);
    }
    const secondDamRow = pickOwnRow(secondDamRows.horses, {});
    const thirdDam = secondDamRow?.dam ? studBookName(secondDamRow.dam) : null;
    const [auntsUncles, thirdDamRows] = await Promise.all([
      thirdDam ? horsesWhere("damName = ?", [thirdDam], 80).catch(() => empty) : Promise.resolve(empty),
      thirdDam ? horsesWhere("horseName = ?", [thirdDam], 5).catch(() => empty) : Promise.resolve(empty),
    ]);

    // The same three dams in the worldwide file: produce that raced anywhere,
    // with its black type, from the 2014 crop on. Our results table rates
    // what ran in Britain, Ireland and France; this is what a catalogue page
    // also prints — the half-sister who won a Group race in Germany, the
    // brother who won three in Japan. An indexed read each, and an empty
    // list where the file has not been filled.
    const [wwProduceAll, wwSiblings, wwThird, wwNamesakes] = await Promise.all([
      worldwideWhere("dam_key = ?", [dam], 120),
      secondDam ? worldwideWhere("dam_key = ?", [secondDam], 120) : Promise.resolve([]),
      thirdDam ? worldwideWhere("dam_key = ?", [thirdDam], 120) : Promise.resolve([]),
      worldwideWhere("horse_name = ?", [dam], 20),
    ]);

    // Her produce and her siblings, as Stallion x Mare: a foal is hers only
    // by her year and her sire, never by her name alone (18 November 2026:
    // "They need to match by Stallion x Mare (using the mares birth year)")
    const { hersOnly } = await loadMating();
    const herYear = year ?? her?.foalingYear ?? null;
    const herSire = sire ?? (her?.sire ? studBookName(her.sire) : null);
    const namesakes = [...femaleRows(own.horses), ...femaleRows(wwNamesakes)];
    const country = req.query.country ? String(req.query.country).trim().toUpperCase().slice(0, 4) : null;
    const asHers = { dam, year: herYear, sire: herSire, country, namesakes, wait: 12000 };
    const [mine, wwMine] = await Promise.all([herProduce(produce.horses, asHers), herProduce(wwProduceAll, asHers)]);
    produce.horses = mine.kept;
    const wwProduce = wwMine.kept;
    // her dam's other foals: their dam's sire is her own damsire
    const herDamsire = her?.damsire ? studBookName(her.damsire) : null;
    if (herDamsire) siblings.horses = hersOnly(siblings.horses, { sire: herDamsire }).kept;
    const leftOut = [...mine.left, ...wwMine.left];

    // The mare is her own dam's produce too; she is shown above, not among her siblings.
    const notHer = (list) => list.filter((h) => !(studBookName(h.name) === dam && (!year || h.foalingYear === year)));
    res.json({
      asked: { dam, year, sire },
      mare: her,
      secondDam,
      thirdDam,
      // The two older dams' own records, for the catalogue's "2nd Dam" and
      // "3rd Dam" headings: each one's row where she raced here, else null.
      secondDamOwn: secondDamRow ?? null,
      thirdDamOwn: pickOwnRow(thirdDamRows.horses, {}) ?? null,
      produce: { horses: produce.horses, timedOut: produce.timedOut, leftOut, arion: mine.arion ?? null },
      siblings: { horses: notHer(siblings.horses), timedOut: siblings.timedOut },
      thirdDamProduce: {
        horses: auntsUncles.horses.filter((h) => studBookName(h.name) !== secondDam),
        timedOut: auntsUncles.timedOut,
      },
      worldwide: {
        basis: "horses that raced anywhere, 2014 crops on; black type from the worldwide file",
        produce: wwProduce,
        siblings: notHer(wwSiblings),
        thirdDamProduce: wwThird.filter((h) => studBookName(h.name) !== secondDam),
      },
    });
  } catch (err) {
    console.error("breeding family failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * The family's record by trip, age and sex, and its horses' ratings.
 *
 * Five groups, each optional: the stallion's own runs and his runners', the
 * mare's own and her produce's, and the damsire's runners'. Each is two
 * grouped reads (see `breeding/aptitude.mjs` for every rule about what counts
 * — flat only, 5 to 16 furlongs, ages 2, 3 and 4+, Timeform's 999 excluded).
 *
 * Groups are read three at a time, not all ten queries at once: the pool is
 * ten connections and the rest of the site is using it. A group that runs out
 * of time comes back flagged, never as an empty record. Answers are kept for
 * six hours — a family's record moves with each weekend's racing, not by the
 * minute — which also means a report opened twice costs the database once.
 */
const loadAptitude = () => import("./breeding/aptitude.mjs");
const aptitudeCache = new Map();
const APTITUDE_TTL_MS = 6 * 60 * 60 * 1000;

app.get("/api/breeding/aptitude", async (req, res) => {
  const { studBookName } = await loadMating();
  const { groupQueries, describeGroup } = await loadAptitude();
  const sire = studBookName(req.query.sire) || null;
  const dam = studBookName(req.query.dam) || null;
  const damsire = studBookName(req.query.damsire) || null;
  const yearRaw = Number(req.query.year);
  const year = Number.isFinite(yearRaw) && yearRaw > 1900 ? yearRaw : null;
  if (!sire && !dam && !damsire) {
    return res.status(400).json({ error: "give a sire, a dam or a damsire" });
  }

  const cacheKey = [sire, dam, damsire, year].join("|");
  const hit = aptitudeCache.get(cacheKey);
  if (hit && Date.now() - hit.at < APTITUDE_TTL_MS) return res.json({ ...hit.body, cached: true });

  const plan = [
    sire && ["sireProgeny", "sireName = ?", [sire]],
    sire && ["sireSelf", "horseName = ?", [sire]],
    dam && ["damSelf", `horseName = ?${year ? " AND YEAR(foalingDate) = ?" : ""}`, year ? [dam, year] : [dam]],
    dam && ["damProduce", "damName = ?", [dam]],
    damsire && ["damsireProgeny", "sireName = ?", [damsire]],
  ].filter(Boolean);

  const isTimeout = (err) =>
    err?.code === "ER_QUERY_TIMEOUT" || /max_execution_time|maximum statement execution/i.test(err?.message ?? "");

  const readGroup = async ([, where, params]) => {
    const q = groupQueries(where, BREEDING_HINT);
    let timedOut = false;
    const safe = (sql) =>
      runQuery(sql, params).catch((err) => {
        if (isTimeout(err)) {
          timedOut = true;
          return [];
        }
        throw err;
      });
    const [cellRows, ratingRows] = await Promise.all([safe(q.cells), safe(q.ratings)]);
    return describeGroup({ cellRows, ratingRows, timedOut });
  };

  try {
    const groups = {};
    for (let i = 0; i < plan.length; i += 3) {
      const wave = plan.slice(i, i + 3);
      const done = await Promise.all(wave.map(readGroup));
      wave.forEach(([name], j) => {
        groups[name] = done[j];
      });
    }
    const body = {
      asked: { sire, dam, damsire, year },
      basis:
        "Flat runs in our results table. Trips in whole furlongs, 5f and under counted at 5, 16f and over at 16; " +
        "ages 2, 3 and 4 and up; ratings are each horse's best Timeform figure on the flat.",
      groups,
      generatedAt: new Date().toISOString(),
    };
    aptitudeCache.set(cacheKey, { at: Date.now(), body });
    if (aptitudeCache.size > 300) aptitudeCache.delete(aptitudeCache.keys().next().value);
    res.json(body);
  } catch (err) {
    console.error("breeding aptitude failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});


/* ------------------------------------------------------- pedigrees we walk */

/**
 * A horse's ancestors, walked out of the parent map.
 *
 * Breadth-first and in SQL rather than by loading the map: `horse_parents`
 * holds several hundred thousand rows and pulling it into the process to
 * answer one request would cost more memory than the whole server has. Five
 * levels, each an indexed lookup on at most sixteen keys.
 *
 * A hole stops that branch. Nothing is promoted into the gap — see the note
 * at the top of `breeding/lineage.mjs` for why that matters.
 */
async function walkParents(rootKey, { prefix = "", maxPath = 5 } = {}) {
  const out = new Map();
  const root = String(rootKey ?? "").trim().toUpperCase();
  if (!root) return out;
  if (prefix) out.set(prefix, root);
  let frontier = [[prefix, root]];
  while (frontier.length && frontier[0][0].length < maxPath) {
    const keys = [...new Set(frontier.map(([, k]) => k))];
    const rows = await runQuery(
      `SELECT horse_key, sire_key, dam_key FROM horse_parents
        WHERE horse_key IN (${keys.map(() => "?").join(", ")})`,
      keys,
    ).catch(() => []);
    const by = new Map(rows.map((r) => [String(r.horse_key), r]));
    const next = [];
    for (const [path, key] of frontier) {
      const rec = by.get(key);
      if (!rec) continue;
      for (const [step, parent] of [["S", rec.sire_key], ["D", rec.dam_key]]) {
        const p = parent ? String(parent).trim().toUpperCase() : "";
        if (!p) continue;
        const child = `${path}${step}`;
        if (child.length > maxPath || out.has(child)) continue;
        out.set(child, p);
        next.push([child, p]);
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * The theoretical foal's pedigree, from a chart where we hold one and from
 * our own records where we do not.
 *
 * Which of the two answered is recorded per side and travels with every
 * figure drawn from it. A chart is five generations of a horse who may never
 * have raced; the parent map is as deep as the results and the worldwide file
 * happen to reach, which for a well-bred European horse is usually three or
 * four and for a mare from a small jurisdiction may be one.
 */
async function foalPedigree({ sire, sireYear = null, dam, damYear = null }) {
  const { studKey } = await loadNicks();
  const { ancestorsFromPayload } = await loadLineage();
  const ancestors = new Map();
  const sides = {};
  for (const [prefix, name, year] of [["S", sire, sireYear], ["D", dam, damYear]]) {
    const key = studKey(name);
    if (!key) {
      sides[prefix] = { name: null, source: "none", held: 0 };
      continue;
    }
    const held = await heldGrid({ name, year }).catch(() => null);
    let map;
    let source;
    if (held?.payload) {
      map = ancestorsFromPayload(held.payload, prefix);
      source = "chart";
    } else {
      map = await walkParents(key, { prefix });
      source = map.size > 1 ? "records" : "none";
    }
    for (const [path, k] of map) if (!ancestors.has(path)) ancestors.set(path, k);
    sides[prefix] = { name: held?.name ?? key, source, held: map.size, reference: held?.reference ?? null };
  }
  return { ancestors, sides };
}

/**
 * Stakes winners whose pedigree repeats the theoretical foal's.
 *
 * The idea is the trade's — a mating whose pedigree pattern several stakes
 * winners already share is a pattern that has worked — and the arithmetic is
 * ours, written down in `breeding/lineage.mjs` so a figure can be argued
 * with. It is not anybody's published index and does not reproduce one.
 *
 * ## Four generations, and why
 *
 * `sw_ancestors` is built four deep. A fifth generation would double the
 * table for ancestors that are in half the stud book and score one point
 * each; the names that separate one pedigree from another are nearer than
 * that. So the match is on the foal's first four generations, and the answer
 * says so rather than implying five.
 */
app.get("/api/breeding/similar-winners", async (req, res) => {
  const { studKey } = await loadNicks();
  const { GEN_WEIGHT, weightOf } = await loadLineage();
  const sire = studKey(req.query.sire);
  const dam = studKey(req.query.dam);
  if (!sire || !dam) return res.status(400).json({ error: "sire and dam are required" });
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);

  try {
    // How deep the index actually goes, which is not a detail. Our parent map
    // is built from horses that raced, and a stakes winner's own sire was
    // usually foaled before the crops it covers — so a pedigree that should
    // be four deep is often two. A list of twenty matches drawn from
    // two-generation pedigrees is a list of relations, not of pattern
    // matches, and the reader has to be told which one they are holding.
    const built = await queryOne(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT sw_key) AS winners, MAX(gen) AS deepest
         FROM sw_ancestors`,
      [],
    ).catch(() => null);
    if (!built || !Number(built.n)) {
      return res.json({
        asked: { sire, dam },
        missing: true,
        reason: "stakes-winner pedigrees have not been built on this server yet",
      });
    }

    const { ancestors, sides } = await foalPedigree({
      sire, dam,
      sireYear: req.query.sireYear ?? null,
      damYear: req.query.damYear ?? null,
    });

    // Only the generations the index reaches. A foal ancestor in the fifth
    // could at best meet a fourth-generation one and score a single point,
    // for thirty-two more keys in the join.
    const near = [...ancestors].filter(([path]) => path.length <= 4);
    if (near.length < 4) {
      return res.json({
        asked: { sire, dam },
        sides,
        matches: [],
        missing: true,
        reason: "too little of this foal's pedigree is on file to match against",
        held: near.length,
      });
    }

    const nearest = new Map();
    for (const [path, key] of near) {
      const gen = path.length;
      if (!nearest.has(key) || gen < nearest.get(key)) nearest.set(key, gen);
    }
    const keys = [...nearest.keys()];
    const weights = keys.map((k) => weightOf(nearest.get(k)));

    const genWeight = `CASE a.gen ${GEN_WEIGHT.map((w, i) => `WHEN ${i + 1} THEN ${w}`).join(" ")} ELSE 0 END`;
    const foalSet = keys.map(() => "SELECT ? AS k, ? AS w").join(" UNION ALL ");
    const args = keys.flatMap((k, i) => [k, weights[i]]);

    const scored = await runQuery(
      `SELECT ${BREEDING_HINT} a.sw_key AS sw_key,
              SUM(LEAST(f.w, ${genWeight})) AS score,
              COUNT(*) AS shared
         FROM sw_ancestors a
         JOIN (${foalSet}) f ON f.k = a.ancestor_key
        GROUP BY a.sw_key
        ORDER BY score DESC, shared DESC
        LIMIT ?`,
      [...args, limit],
    );

    // What a horse with the foal's own pedigree would score, so the figure
    // reads as a share and does not move when a pedigree is only three deep.
    const self = weights.reduce((a, b) => a + b, 0);

    const names = scored.map((r) => String(r.sw_key));
    const [records, sharedRows] = names.length
      ? await Promise.all([
          runQuery(
            `SELECT ${BREEDING_HINT} horse_name, foaling_year, foaling_country, sex, sire, dam,
                    g1_wins, g_wins, s_wins,
                    COALESCE(turf_prize_usd, 0) + COALESCE(aw_prize_usd, 0) AS prize
               FROM breeding_horses
              WHERE horse_name IN (${names.map(() => "?").join(", ")})`,
            names,
          ).catch(() => []),
          runQuery(
            `SELECT sw_key, ancestor_key, gen FROM sw_ancestors
              WHERE sw_key IN (${names.map(() => "?").join(", ")})
                AND ancestor_key IN (${keys.map(() => "?").join(", ")})`,
            [...names, ...keys],
          ).catch(() => []),
        ])
      : [[], []];

    // Two horses share a name often enough that it matters which row is
    // shown. The index is keyed on the name, so the row to print is the one
    // that earned the entry: pick on black type before prize money, or a
    // handicapper who happened to win more money is printed beside a stakes
    // record that is not his.
    const rank = (r) => [
      Number(r?.g1_wins ?? 0), Number(r?.g_wins ?? 0), Number(r?.s_wins ?? 0), Number(r?.prize ?? 0),
    ];
    const best = new Map();
    for (const r of records) {
      const k = String(r.horse_name);
      const cur = best.get(k);
      if (!cur) { best.set(k, r); continue; }
      const a = rank(r);
      const b = rank(cur);
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] === b[i]) continue;
        if (a[i] > b[i]) best.set(k, r);
        break;
      }
    }

    // Which of the foal's four quarters each shared ancestor sits in. A name
    // in all four is the duplication pedigree people set most store by, and
    // it is worth naming rather than folding into a total.
    const quarterOf = new Map();
    for (const [path, key] of near) {
      if (path.length < 2) continue;
      if (!quarterOf.has(key)) quarterOf.set(key, new Set());
      quarterOf.get(key).add(path.slice(0, 2));
    }

    const byWinner = new Map();
    for (const r of sharedRows) {
      const k = String(r.sw_key);
      if (!byWinner.has(k)) byWinner.set(k, []);
      byWinner.get(k).push({ name: String(r.ancestor_key), gen: Number(r.gen) });
    }

    const matches = scored.map((r) => {
      const name = String(r.sw_key);
      const rec = best.get(name) ?? null;
      const shared = (byWinner.get(name) ?? [])
        .map((s) => ({
          ...s,
          foalGen: nearest.get(s.name) ?? null,
          weight: Math.min(weightOf(nearest.get(s.name) ?? 5), weightOf(s.gen)),
        }))
        .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
      const quarters = new Set();
      for (const s of shared) for (const q of quarterOf.get(s.name) ?? []) quarters.add(q);
      return {
        name,
        score: Number(r.score ?? 0),
        similarity: self > 0 ? Math.round((1000 * Number(r.score ?? 0)) / self) / 10 : null,
        sharedCount: Number(r.shared ?? 0),
        shared: shared.slice(0, 10),
        quarters: [...quarters].sort(),
        everyQuarter: quarters.size === 4,
        year: rec?.foaling_year ?? null,
        country: rec?.foaling_country ?? null,
        sex: rec?.sex ?? null,
        sire: rec?.sire ?? null,
        dam: rec?.dam ?? null,
        g1Wins: Number(rec?.g1_wins ?? 0),
        groupWins: Number(rec?.g_wins ?? 0),
        stakesWins: Number(rec?.s_wins ?? 0),
      };
    });

    // Their level, where our results table knows them: the worldwide file
    // holds black type and prize money but no ratings, and a list of similar
    // horses is read for how good they were. One grouped read for all of them,
    // matched on name and foaling year — a name alone is not a horse — and
    // skipped silently if it runs out of time, since the list stands without it.
    if (matches.length) {
      const { studBookName } = await loadMating();
      const names = [...new Set(matches.map((m) => studBookName(m.name)).filter(Boolean))].slice(0, 80);
      const rated = await horsesWhere(
        `horseName IN (${names.map(() => "?").join(", ")})`,
        names,
        400,
      ).catch(() => ({ horses: [] }));
      const byName = new Map();
      for (const h of rated.horses ?? []) {
        const k = studBookName(h.name);
        if (!byName.has(k)) byName.set(k, []);
        byName.get(k).push(h);
      }
      for (const m of matches) {
        const rows = byName.get(studBookName(m.name)) ?? [];
        const row = rows.find((h) => m.year && h.foalingYear === Number(m.year)) ?? (rows.length === 1 && !m.year ? rows[0] : null);
        if (!row) continue;
        m.best = row.best ?? null;
        m.runs = row.runs ?? null;
        m.wins = row.wins ?? null;
      }
    }

    const indexed = Number(built.winners ?? 0);
    const perWinner = indexed ? Number(built.n ?? 0) / indexed : 0;
    res.json({
      asked: { sire, dam },
      sides,
      generations: 4,
      self,
      weights: GEN_WEIGHT,
      matches,
      index: {
        winners: indexed,
        links: Number(built.n ?? 0),
        ancestorsPerWinner: Math.round(perWinner * 10) / 10,
        deepest: Number(built.deepest ?? 0),
      },
      basis:
        "Stakes winners in our worldwide file, 2014–2024 crops, matched on the first four generations. " +
        "Similarity is a weighted share of the foal's own pedigree; the weights halve each generation out.",
      depthNote:
        perWinner < 6
          ? `Their pedigrees average ${Math.round(perWinner * 10) / 10} ancestors each, which is barely past ` +
            `sire and dam: our parent map is built from horses that have run, and most of a stakes winner's ` +
            `own ancestors were foaled before the crops it covers. Read these as close relations rather than ` +
            `as matched pedigree patterns.`
          : null,
    });
  } catch (err) {
    console.error("similar winners failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * How the twenty crosses behind a theoretical foal have actually gone.
 *
 * Four male ancestors from the stallion's side and five from the mare's; for
 * each pairing, what the two lines have produced together against what they
 * would be expected to produce apart. Expectation is the breed's own stakes
 * rate adjusted by each line's record — a line twice as good as the breed
 * scores two, and a cross of two such lines is expected to be four times the
 * breed rate before anything is claimed for the cross itself. An index of 100
 * is exactly that expectation; above it is the cross adding something.
 *
 * ## What "the line" means here
 *
 * A stallion plus the sons of his who stand as sires and appear in our cross
 * table — one generation, not a whole male line. That is the width our parent
 * map can answer for reliably, and stretching it further would quietly fold
 * in horses whose connection to the name at the top of the cell nobody has
 * checked. Every cell says how many runners it is drawn from, and a cell
 * under twenty runners is marked thin rather than given a colour.
 */
app.get("/api/breeding/impact-profile", async (req, res) => {
  const { studKey } = await loadNicks();
  const { impactCells, crossIndex, bandOf, rateOf } = await loadLineage();
  const sire = studKey(req.query.sire);
  const dam = studKey(req.query.dam);
  if (!sire || !dam) return res.status(400).json({ error: "sire and dam are required" });

  try {
    const par = await queryOne(
      "SELECT SUM(runners) AS runners, SUM(stakes_winners) AS sw FROM nick_stats",
      [],
    ).catch(() => null);
    const parRate = rateOf(par?.sw, par?.runners);
    if (!parRate) {
      return res.json({
        asked: { sire, dam },
        missing: true,
        reason: "nick statistics have not been built on this server yet",
      });
    }

    const { ancestors, sides } = await foalPedigree({
      sire, dam,
      sireYear: req.query.sireYear ?? null,
      damYear: req.query.damYear ?? null,
    });
    const cells = impactCells(ancestors);

    const sireRoots = [...new Set(cells.map((c) => c.sire).filter(Boolean))];
    const damRoots = [...new Set(cells.map((c) => c.damsire).filter(Boolean))];
    if (!sireRoots.length || !damRoots.length) {
      return res.json({
        asked: { sire, dam },
        sides,
        cells,
        missing: true,
        reason: "too little of this foal's pedigree is on file to name the crosses",
      });
    }

    // One query for every line at once, rather than nine. A "son" only counts
    // when he appears in the cross table himself; a son with no runners adds
    // nothing but widens the IN list.
    const roots = [...new Set([...sireRoots, ...damRoots])];
    const sons = await runQuery(
      `SELECT ${BREEDING_HINT} p.sire_key AS root, p.horse_key AS son
         FROM horse_parents p
        WHERE p.sire_key IN (${roots.map(() => "?").join(", ")})
          AND EXISTS (SELECT 1 FROM nick_stats n WHERE n.sire_key = p.horse_key)
        LIMIT 4000`,
      roots,
    ).catch(() => []);

    const lineOf = new Map(roots.map((r) => [r, new Set([r])]));
    for (const row of sons) lineOf.get(String(row.root))?.add(String(row.son));

    const sireMembers = [...new Set(sireRoots.flatMap((r) => [...lineOf.get(r)]))];
    const damMembers = [...new Set(damRoots.flatMap((r) => [...lineOf.get(r)]))];

    const [crossRows, sireTotals, damTotals] = await Promise.all([
      runQuery(
        `SELECT sire_key, damsire_key, runners, stakes_winners, group_winners, g1_winners
           FROM nick_stats
          WHERE sire_key IN (${sireMembers.map(() => "?").join(", ")})
            AND damsire_key IN (${damMembers.map(() => "?").join(", ")})`,
        [...sireMembers, ...damMembers],
      ).catch(() => []),
      runQuery(
        `SELECT sire_key, SUM(runners) AS runners, SUM(stakes_winners) AS sw
           FROM nick_stats WHERE sire_key IN (${sireMembers.map(() => "?").join(", ")})
          GROUP BY sire_key`,
        sireMembers,
      ).catch(() => []),
      runQuery(
        `SELECT damsire_key, SUM(runners) AS runners, SUM(stakes_winners) AS sw
           FROM nick_stats WHERE damsire_key IN (${damMembers.map(() => "?").join(", ")})
          GROUP BY damsire_key`,
        damMembers,
      ).catch(() => []),
    ]);

    const sireBy = new Map(sireTotals.map((r) => [String(r.sire_key), r]));
    const damBy = new Map(damTotals.map((r) => [String(r.damsire_key), r]));
    const crossBy = new Map();
    for (const r of crossRows) crossBy.set(`${r.sire_key}|${r.damsire_key}`, r);

    const lineRate = (members, by, field) => {
      let runners = 0;
      let sw = 0;
      for (const m of members) {
        const r = by.get(m);
        if (!r) continue;
        runners += Number(r.runners ?? 0);
        sw += Number(r.sw ?? 0);
      }
      return { runners, sw, rate: rateOf(sw, runners) };
    };

    /** One nick_stats row, or a sum of them, in the shape a cell reads. */
    const tally = (rows) => {
      let runners = 0;
      let sw = 0;
      let gw = 0;
      let g1 = 0;
      for (const r of rows) {
        if (!r) continue;
        runners += Number(r.runners ?? 0);
        sw += Number(r.stakes_winners ?? 0);
        gw += Number(r.group_winners ?? 0);
        g1 += Number(r.g1_winners ?? 0);
      }
      return {
        runners,
        stakesWinners: sw,
        groupWinners: gw,
        g1Winners: g1,
        swPct: runners ? Math.round((1000 * sw) / runners) / 10 : null,
      };
    };

    const out = cells.map((cell) => {
      if (!cell.sire || !cell.damsire) {
        return { ...cell, direct: null, line: null, expected: null, index: null, band: "unknown" };
      }
      const sireLine = [...lineOf.get(cell.sire)];
      const damLine = [...lineOf.get(cell.damsire)];

      // Two different facts, and a report that prints one of them under the
      // other's name is wrong. `direct` is those two horses exactly — Frankel
      // over Kingman's daughters — and is usually a handful of runners.
      // `line` widens both sides to the sons who stand as sires, which is the
      // "more generally" figure the user's own reports quote and the only one
      // of the two with a sample worth an index.
      const direct = tally([crossBy.get(`${cell.sire}|${cell.damsire}`)]);
      const line = tally(sireLine.flatMap((a) => damLine.map((b) => crossBy.get(`${a}|${b}`))));

      const sireSide = lineRate(sireLine, sireBy);
      const damSide = lineRate(damLine, damBy);
      const { expected, index } = crossIndex({
        runners: line.runners,
        stakesWinners: line.stakesWinners,
        sireRate: sireSide.rate,
        damsireRate: damSide.rate,
        par: parRate,
      });
      return {
        ...cell,
        direct,
        line: { ...line, sireLineSize: sireLine.length, damLineSize: damLine.length },
        sii: sireSide.rate === null ? null : Math.round((100 * sireSide.rate) / parRate) / 100,
        bsii: damSide.rate === null ? null : Math.round((100 * damSide.rate) / parRate) / 100,
        expected,
        index,
        band: bandOf(index, line.runners),
      };
    });

    res.json({
      asked: { sire, dam },
      sides,
      par: Math.round(parRate * 10000) / 100,
      parRunners: Number(par?.runners ?? 0),
      cells: out,
      basis:
        "Our own worldwide file, 2014–2024 crops, counting runners rather than foals. " +
        "`direct` is those two horses exactly; `line` widens each side to the sons who stand as sires, " +
        "and the index is drawn from the line because the direct cross is rarely a sample. " +
        "Index 100 means the cross did what the two lines would do apart.",
    });
  } catch (err) {
    console.error("impact profile failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * A pedigree typed in by hand.
 *
 * The upstream is the bottleneck and a mare it does not know is a mare no
 * report can be written for. The user usually has her chart on paper; this
 * takes it.
 *
 * Nothing is written until the caller has seen what was read — `dryRun`
 * returns the grid and saves nothing. That is not politeness: a pasted block
 * of names has an order that has to be assumed, and an order assumed wrongly
 * puts an ancestor in the wrong generation, which is how a clean cross
 * becomes a 3x4 on paper or a real one disappears.
 */
app.post("/api/pedigree/upload", express.json({ limit: "1mb" }), async (req, res) => {
  const upload = await loadUpload();
  const { gridFromPayload, heldIn } = await loadPedigreeGrid();
  const body = req.body ?? {};
  const userId = String(body.userId ?? "").trim();
  const name = String(body.name ?? "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });

  let ancestors = Array.isArray(body.ancestors) ? body.ancestors : [];
  let format = "given";
  let warnings = [];
  if (!ancestors.length && body.text) {
    const parsed = upload.parsePastedPedigree(body.text);
    ancestors = parsed.ancestors;
    format = parsed.format;
    warnings = parsed.warnings;
  }
  if (!ancestors.length) {
    return res.status(400).json({ error: "no ancestors could be read", format, warnings });
  }

  const payload = upload.payloadFrom({
    name,
    year: body.year ?? null,
    sex: body.sex ?? null,
    ancestors,
    enteredBy: userId || null,
  });
  if (!payload) return res.status(400).json({ error: "nothing usable in that pedigree" });

  const grid = gridFromPayload(payload);
  const orphans = upload.orphanPaths(payload.ancestors);
  const preview = {
    reference: payload.horse.reference_number,
    name: payload.horse.name,
    year: body.year ?? null,
    grid,
    ancestorsHeld: heldIn(grid),
    format,
    warnings: [
      ...warnings,
      ...(orphans.length
        ? [
            `${orphans.length} name${orphans.length === 1 ? " sits" : "s sit"} below a gap ` +
              `(${orphans.slice(0, 6).join(", ")}${orphans.length > 6 ? "…" : ""}). ` +
              `They are kept, but check the generations.`,
          ]
        : []),
    ],
  };

  // What is already on file for this horse, because a save replaces it. The
  // reference is a digest of her name and year, so typing her in again is a
  // correction by design — which is right when somebody is fixing a mistake
  // and wrong when they have typed three names into a form that was meant to
  // be prefilled with thirty. A save that would *lose* ancestors therefore
  // has to say so out loud.
  const existingRow = await queryOne(
    "SELECT reference, payload, source FROM pedigree_cache WHERE reference = ?",
    [payload.horse.reference_number],
  ).catch(() => null);
  let existing = null;
  if (existingRow) {
    try {
      const held = heldIn(gridFromPayload(JSON.parse(existingRow.payload)));
      existing = { reference: String(existingRow.reference), ancestorsHeld: held, source: existingRow.source ?? "upstream" };
    } catch {
      existing = { reference: String(existingRow.reference), ancestorsHeld: 0, source: existingRow.source ?? "upstream" };
    }
  }

  if (body.dryRun) return res.json({ ok: true, dryRun: true, existing, ...preview });
  if (!userId) return res.status(400).json({ error: "userId is required to save a pedigree" });

  if (existing && preview.ancestorsHeld < existing.ancestorsHeld && !body.replace) {
    return res.status(409).json({
      error: "this would replace a fuller chart",
      detail:
        `We already hold ${existing.ancestorsHeld} ancestors for her and this one has ` +
        `${preview.ancestorsHeld}. Saving replaces rather than merges, so the difference would be lost. ` +
        `Send replace: true if that is what you mean.`,
      existing,
      ...preview,
    });
  }

  try {
    await upload.ensureUploadSchema(runQuery).catch(() => null);
    const row = upload.rowFrom(payload, { source: "manual", enteredBy: userId });
    await runQuery(upload.UPSERT, upload.upsertArgs(row));
    forgetGrids();

    // A chart typed against a mare is her chart from now on, so the report
    // and the inbreeding screen find it without being told where to look.
    let linked = null;
    const mareId = Number(body.mareId);
    if (Number.isFinite(mareId) && mareId > 0) {
      const done = await runQuery(
        "UPDATE my_mares SET pedigree_reference = ? WHERE id = ? AND user_id = ?",
        [row.reference, mareId, userId],
      ).catch(() => null);
      linked = done?.affectedRows ? mareId : null;
    }

    res.status(201).json({ ok: true, saved: true, linked, replaced: existing, ...preview });
  } catch (err) {
    console.error("pedigree upload failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/* ------------------------------------------------------ the foal on the ground */

/**
 * What turned up.
 *
 * A mating plan ends at a covering; this is the other end of it. The record
 * is made standing in a paddock, so every field is optional and a PATCH that
 * mentions one field leaves the other eight alone.
 *
 * Photographs and video are links, not files. There is no object store behind
 * this server, and a four-megabyte image in a MySQL column is a table nobody
 * can back up. The media stays where the pack already keeps it and is named
 * from here.
 */
app.get("/api/mares/:userId/:id/foals", async (req, res) => {
  const { CREATE_FOALS, ensureFoalRating, foalOut } = await loadFoals();
  try {
    await runQuery(CREATE_FOALS, []);
    await ensureFoalRating(runQuery);
    const rows = await runQuery(
      "SELECT * FROM mare_foals WHERE user_id = ? AND mare_id = ? ORDER BY season DESC, foaled_date DESC",
      [req.params.userId, Number(req.params.id)],
    );
    res.json({ foals: rows.map(foalOut) });
  } catch (err) {
    console.error("foals list failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

app.post("/api/mares/:userId/:id/foals", express.json({ limit: "512kb" }), async (req, res) => {
  const { CREATE_FOALS, ensureFoalRating, foalColumns, foalOut } = await loadFoals();
  const userId = String(req.params.userId ?? "").trim();
  const mareId = Number(req.params.id);
  if (!userId || !Number.isFinite(mareId)) return res.status(400).json({ error: "userId and mare id are required" });

  try {
    await runQuery(CREATE_FOALS, []);
    await ensureFoalRating(runQuery);
    const owns = await queryOne("SELECT id FROM my_mares WHERE id = ? AND user_id = ?", [mareId, userId]);
    if (!owns) return res.status(404).json({ error: "no such mare on your list" });

    const cols = foalColumns({ recordedBy: userId, ...(req.body ?? {}) });
    if (cols.season === null || cols.season === undefined) {
      return res.status(400).json({ error: "a season or a foaling date is required" });
    }
    const names = Object.keys(cols);
    const done = await runQuery(
      `INSERT INTO mare_foals (mare_id, user_id, ${names.map((n) => `\`${n}\``).join(", ")})
       VALUES (?, ?, ${names.map(() => "?").join(", ")})`,
      [mareId, userId, ...names.map((n) => cols[n])],
    );
    const row = await queryOne("SELECT * FROM mare_foals WHERE id = ?", [done.insertId]);
    res.status(201).json({ ok: true, foal: foalOut(row) });
  } catch (err) {
    console.error("foal save failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

app.patch("/api/mares/:userId/:id/foals/:foalId", express.json({ limit: "512kb" }), async (req, res) => {
  const { CREATE_FOALS, ensureFoalRating, foalColumns, foalOut } = await loadFoals();
  try {
    await runQuery(CREATE_FOALS, []);
    await ensureFoalRating(runQuery);
    const cols = foalColumns(req.body ?? {});
    const names = Object.keys(cols);
    if (!names.length) return res.status(400).json({ error: "nothing to change" });
    const done = await runQuery(
      `UPDATE mare_foals SET ${names.map((n) => `\`${n}\` = ?`).join(", ")}
        WHERE id = ? AND mare_id = ? AND user_id = ?`,
      [...names.map((n) => cols[n]), Number(req.params.foalId), Number(req.params.id), req.params.userId],
    );
    if (!done.affectedRows) return res.status(404).json({ error: "no such foal on your list" });
    const row = await queryOne("SELECT * FROM mare_foals WHERE id = ?", [Number(req.params.foalId)]);
    res.json({ ok: true, foal: foalOut(row) });
  } catch (err) {
    console.error("foal update failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

app.delete("/api/mares/:userId/:id/foals/:foalId", async (req, res) => {
  const { CREATE_FOALS, ensureFoalRating } = await loadFoals();
  try {
    await runQuery(CREATE_FOALS, []);
    await ensureFoalRating(runQuery);
    const done = await runQuery(
      "DELETE FROM mare_foals WHERE id = ? AND mare_id = ? AND user_id = ?",
      [Number(req.params.foalId), Number(req.params.id), req.params.userId],
    );
    if (!done.affectedRows) return res.status(404).json({ error: "no such foal on your list" });
    res.json({ ok: true });
  } catch (err) {
    console.error("foal delete failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

// ---------------------------------------------------------------------------
// Bookings: the season's book. Nominations, breeding rights and every mare's
// booking for a season, with the money and the paperwork, kept in the two
// tables breeding/bookings.mjs defines. The workbook is read in through the
// import route; the page writes the rest.
// ---------------------------------------------------------------------------

/** The user's mares by name, so a booking can open her profile. */
async function bookingMareLinks(userId) {
  const rows = await runQuery("SELECT id, horse_name FROM my_mares WHERE user_id = ?", [userId]).catch(() => []);
  const byKey = new Map();
  for (const r of rows) byKey.set(mareNameKey(r.horse_name), { id: r.id, horse_name: r.horse_name });
  return byKey;
}

const bookingSeason = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 1900 && n < 2200 ? n : null;
};

const insertRow = async (table, userId, cols) => {
  const keys = Object.keys(cols);
  const done = await runQuery(
    `INSERT INTO ${table} (user_id, ${keys.join(", ")}) VALUES (?${", ?".repeat(keys.length)})`,
    [userId, ...keys.map((k) => cols[k])],
  );
  return done.insertId;
};

const bookingsError = (res, what, err) => {
  console.error(`${what} failed:`, err.message);
  res.status(500).json({ error: "database error", detail: err.message });
};

app.get("/api/bookings/:userId", async (req, res) => {
  const userId = String(req.params.userId);
  const asked = bookingSeason(req.query.season);
  try {
    const { ensureBookingsSchema, rowOut, summarise, BOOKINGS_TABLE, RIGHTS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const seasons = (
      await runQuery(`SELECT season, COUNT(*) AS n FROM ${BOOKINGS_TABLE} WHERE user_id = ? GROUP BY season ORDER BY season DESC`, [userId])
    ).map((r) => ({ season: Number(r.season), count: Number(r.n) }));
    const season = asked ?? seasons[0]?.season ?? new Date().getFullYear() + 1;
    const [bookings, rights, links] = await Promise.all([
      runQuery(`SELECT * FROM ${BOOKINGS_TABLE} WHERE user_id = ? AND season = ? ORDER BY id ASC`, [userId, season]),
      runQuery(
        `SELECT * FROM ${RIGHTS_TABLE} WHERE user_id = ? AND (season = ? OR season IS NULL) ORDER BY stallion ASC, number ASC, id ASC`,
        [userId, season],
      ),
      bookingMareLinks(userId),
    ]);
    const out = bookings.map(rowOut).map((b) => {
      const link = links.get(mareNameKey(b.mare_name)) ?? null;
      return { ...b, mare_id: b.mare_id ?? link?.id ?? null };
    });
    const rightsOut = rights.map(rowOut);
    res.json({ season, seasons, bookings: out, rights: rightsOut, summary: summarise(out, rightsOut) });
  } catch (err) {
    bookingsError(res, "bookings read", err);
  }
});

app.post("/api/bookings/:userId", express.json({ limit: "1mb" }), async (req, res) => {
  const userId = String(req.params.userId);
  const body = req.body ?? {};
  try {
    const { ensureBookingsSchema, bookingColumns, readTyped, stageFromRow, rowOut, BOOKINGS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const cols = bookingColumns({ ...body, ...readTyped(body, { season: bookingSeason(body.season) }) });
    if (!cols.season || !cols.mare_name) return res.status(400).json({ error: "season and mare_name are required" });
    if (!cols.source) cols.source = "page";
    if (!cols.stage) cols.stage = stageFromRow(cols);
    const id = await insertRow(BOOKINGS_TABLE, userId, cols);
    const row = await queryOne(`SELECT * FROM ${BOOKINGS_TABLE} WHERE id = ?`, [id]);
    res.status(201).json({ booking: rowOut(row) });
  } catch (err) {
    bookingsError(res, "booking add", err);
  }
});

app.patch("/api/bookings/:userId/:id", express.json({ limit: "1mb" }), async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  const body = req.body ?? {};
  try {
    const { ensureBookingsSchema, bookingColumns, readTyped, stageFromRow, DERIVED_STAGES, rowOut, BOOKINGS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const current = await queryOne(`SELECT * FROM ${BOOKINGS_TABLE} WHERE id = ? AND user_id = ?`, [id, userId]);
    if (!current) return res.status(404).json({ error: "no such booking on your book" });
    const cols = bookingColumns({ ...body, ...readTyped(body, { season: bookingSeason(body.season) ?? Number(current.season) }) });
    delete cols.source;
    const keys = Object.keys(cols);
    if (!keys.length) return res.status(400).json({ error: "nothing to change" });
    await runQuery(
      `UPDATE ${BOOKINGS_TABLE} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND user_id = ?`,
      [...keys.map((k) => cols[k]), id, userId],
    );
    let row = await queryOne(`SELECT * FROM ${BOOKINGS_TABLE} WHERE id = ?`, [id]);
    // The stage follows the paperwork unless it was set by hand.
    if (!("stage" in body) && DERIVED_STAGES.has(row.stage)) {
      const stage = stageFromRow(row);
      if (stage !== row.stage) {
        await runQuery(`UPDATE ${BOOKINGS_TABLE} SET stage = ? WHERE id = ?`, [stage, id]);
        row = { ...row, stage };
      }
    }
    res.json({ booking: rowOut(row) });
  } catch (err) {
    bookingsError(res, "booking change", err);
  }
});

app.delete("/api/bookings/:userId/:id", async (req, res) => {
  try {
    const { ensureBookingsSchema, BOOKINGS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const done = await runQuery(`DELETE FROM ${BOOKINGS_TABLE} WHERE id = ? AND user_id = ?`, [Number(req.params.id), req.params.userId]);
    if (!done.affectedRows) return res.status(404).json({ error: "no such booking on your book" });
    res.json({ ok: true });
  } catch (err) {
    bookingsError(res, "booking delete", err);
  }
});

app.get("/api/bookings/:userId/rights", async (req, res) => {
  const userId = String(req.params.userId);
  const season = bookingSeason(req.query.season);
  try {
    const { ensureBookingsSchema, rowOut, RIGHTS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const rows = season
      ? await runQuery(`SELECT * FROM ${RIGHTS_TABLE} WHERE user_id = ? AND (season = ? OR season IS NULL) ORDER BY stallion, number, id`, [userId, season])
      : await runQuery(`SELECT * FROM ${RIGHTS_TABLE} WHERE user_id = ? ORDER BY season DESC, stallion, number, id`, [userId]);
    res.json({ rights: rows.map(rowOut) });
  } catch (err) {
    bookingsError(res, "rights read", err);
  }
});

/**
 * A right, typed as the sheet writes it (`line`: "Zarak (20% Thurso 20%
 * Whatton 60% H Bozo)") or as its fields.
 */
app.post("/api/bookings/:userId/rights", express.json(), async (req, res) => {
  const userId = String(req.params.userId);
  const body = req.body ?? {};
  try {
    const { ensureBookingsSchema, parseRightLine, rightColumns, rowOut, RIGHTS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const parsed = body.line ? parseRightLine(body.line, { holder: body.holder ?? null }) : null;
    const cols = rightColumns({
      ...(parsed ? { stallion: parsed.stallion, number: parsed.number, partners: parsed.partners, bonus: parsed.bonus, free_return: parsed.freeReturn, return_pct: parsed.returnPct, own_share: parsed.ownShare, notes: parsed.note, label: parsed.raw } : {}),
      ...body,
    });
    if (!cols.stallion) return res.status(400).json({ error: "a stallion is required" });
    if (!cols.label) cols.label = cols.stallion;
    if (!cols.source) cols.source = "page";
    const id = await insertRow(RIGHTS_TABLE, userId, cols);
    const row = await queryOne(`SELECT * FROM ${RIGHTS_TABLE} WHERE id = ?`, [id]);
    res.status(201).json({ right: rowOut(row) });
  } catch (err) {
    bookingsError(res, "right add", err);
  }
});

app.patch("/api/bookings/:userId/rights/:id", express.json(), async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  try {
    const { ensureBookingsSchema, rightColumns, rowOut, RIGHTS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const cols = rightColumns(req.body ?? {});
    delete cols.source;
    const keys = Object.keys(cols);
    if (!keys.length) return res.status(400).json({ error: "nothing to change" });
    const done = await runQuery(
      `UPDATE ${RIGHTS_TABLE} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND user_id = ?`,
      [...keys.map((k) => cols[k]), id, userId],
    );
    if (!done.affectedRows) return res.status(404).json({ error: "no such right on your ledger" });
    const row = await queryOne(`SELECT * FROM ${RIGHTS_TABLE} WHERE id = ?`, [id]);
    res.json({ right: rowOut(row) });
  } catch (err) {
    bookingsError(res, "right change", err);
  }
});

app.delete("/api/bookings/:userId/rights/:id", async (req, res) => {
  const userId = String(req.params.userId);
  const id = Number(req.params.id);
  try {
    const { ensureBookingsSchema, RIGHTS_TABLE, BOOKINGS_TABLE } = await loadBookings();
    await ensureBookingsSchema(runQuery);
    const done = await runQuery(`DELETE FROM ${RIGHTS_TABLE} WHERE id = ? AND user_id = ?`, [id, userId]);
    if (!done.affectedRows) return res.status(404).json({ error: "no such right on your ledger" });
    await runQuery(`UPDATE ${BOOKINGS_TABLE} SET right_id = NULL WHERE right_id = ? AND user_id = ?`, [id, userId]);
    res.json({ ok: true });
  } catch (err) {
    bookingsError(res, "right delete", err);
  }
});

/**
 * The workbook, read in. `rows` is the Bookings Sheet as a matrix of cells
 * in the sheet's column order; `rightsRows` the Breeding Rights sheet, whose
 * stallions tell a nomination line from a client's. Rows that came from a
 * sheet before are replaced; rows typed on the page are kept.
 */
app.post("/api/bookings/:userId/import", express.json({ limit: "8mb" }), async (req, res) => {
  const userId = String(req.params.userId);
  const body = req.body ?? {};
  const season = bookingSeason(body.season);
  const rows = Array.isArray(body.rows) ? body.rows : null;
  if (!season || !rows) return res.status(400).json({ error: "season and rows are required" });
  const rightsRows = Array.isArray(body.rightsRows) ? body.rightsRows : [];
  const replace = body.replace !== false;
  try {
    const mod = await loadBookings();
    await mod.ensureBookingsSchema(runQuery);
    const sheet = mod.parseRightsSheet(rightsRows, { season, holder: body.holder ?? null });
    const stallions = new Set(sheet.rights.map((r) => mod.nameKey(r.stallion)).filter(Boolean));
    const book = mod.parseBook(rows, { season, stallions: stallions.size ? stallions : null, holder: body.holder ?? sheet.holder ?? null });
    const have = new Set(book.rights.map((r) => `${mod.nameKey(r.stallion)}#${r.number ?? ""}`));
    const extra = sheet.rights.filter((r) => !have.has(`${mod.nameKey(r.stallion)}#${r.number ?? ""}`));
    const rights = [...book.rights, ...extra];
    if (body.preview) {
      return res.json({ season, holder: book.holder ?? sheet.holder ?? null, preview: true, rights, bookings: book.bookings, skipped: book.skipped, notes: book.notes, summary: mod.summarise(book.bookings, rights) });
    }
    if (replace) {
      await runQuery(`DELETE FROM ${mod.BOOKINGS_TABLE} WHERE user_id = ? AND season = ? AND source = 'workbook'`, [userId, season]);
      await runQuery(`DELETE FROM ${mod.RIGHTS_TABLE} WHERE user_id = ? AND season = ? AND source = 'workbook'`, [userId, season]);
    }
    const links = await bookingMareLinks(userId);
    const rightIds = new Map();
    for (const r of rights) {
      const cols = mod.rightColumns({ ...r, free_return: r.freeReturn, return_pct: r.returnPct, own_share: r.ownShare, source: "workbook", season });
      rightIds.set(r.label, await insertRow(mod.RIGHTS_TABLE, userId, cols));
    }
    let n = 0;
    for (const bk of book.bookings) {
      const cols = mod.bookingColumns({
        ...bk,
        right_id: rightIds.get(bk.right_label) ?? null,
        mare_id: links.get(mareNameKey(bk.mare_name))?.id ?? null,
      });
      await insertRow(mod.BOOKINGS_TABLE, userId, cols);
      n += 1;
    }
    res.json({ season, holder: book.holder ?? sheet.holder ?? null, imported: { rights: rights.length, bookings: n }, skipped: book.skipped, notes: book.notes, summary: mod.summarise(book.bookings, rights) });
  } catch (err) {
    bookingsError(res, "bookings import", err);
  }
});

/**
 * Next season's book, started from this one: every mare carried over with
 * this season's stallion as her last cover and nothing else filled, except
 * a mare who already has a row there.
 */
app.post("/api/bookings/:userId/roll", express.json(), async (req, res) => {
  const userId = String(req.params.userId);
  const body = req.body ?? {};
  const from = bookingSeason(body.from);
  const to = bookingSeason(body.to);
  if (!from || !to || to <= from) return res.status(400).json({ error: "from and to seasons are required, to after from" });
  try {
    const mod = await loadBookings();
    await mod.ensureBookingsSchema(runQuery);
    const prev = await runQuery(`SELECT * FROM ${mod.BOOKINGS_TABLE} WHERE user_id = ? AND season = ? ORDER BY id`, [userId, from]);
    const have = new Set((await runQuery(`SELECT mare_key FROM ${mod.BOOKINGS_TABLE} WHERE user_id = ? AND season = ?`, [userId, to])).map((r) => r.mare_key));
    let n = 0;
    for (const p of prev) {
      if (have.has(p.mare_key)) continue;
      have.add(p.mare_key);
      const cols = mod.bookingColumns({
        season: to,
        mare_id: p.mare_id,
        mare_name: p.mare_name,
        owner: p.owner,
        ownership: p.ownership,
        section: p.right_label ? null : p.section,
        last_cover: p.stallion ?? p.last_cover,
        stage: "planned",
        source: "rolled",
        added_to_description: Number(p.added_to_description) ? 1 : 0,
      });
      await insertRow(mod.BOOKINGS_TABLE, userId, cols);
      n += 1;
    }
    res.json({ from, to, rolled: n });
  } catch (err) {
    bookingsError(res, "bookings roll", err);
  }
});

// ---------------------------------------------------------------------------
// Sales: every lot of every sale held (sales/), and the market read from
// them. Foals, yearlings, two-year-olds and horses in training; the sale
// houses' own results keep it current (Tattersalls, Arqana, Tattersalls
// Ireland, BBAG, Keeneland, Fasig-Tipton, OBS, Magic Millions and Inglis),
// Goffs and Goffs UK are sent in from the results notebook (the import route
// below), and the workbooks seed the years before and the houses that cannot
// be read (New Zealand Bloodstock; the seed route below).
// ---------------------------------------------------------------------------

let salesService = null;
async function sales() {
  if (!salesService) {
    const { createSalesService } = await import("./sales/service.mjs");
    salesService = createSalesService({ runQuery, log: { log: (m) => console.log(m), warn: (m) => console.warn(m) } });
    await salesService.ensure();
  }
  return salesService;
}
const salesError = (res, what, err) => {
  if (err.code === "SALES_BUILDING") return res.status(503).set("Retry-After", "60").json({ error: "building", detail: err.message });
  console.error(`[sales] ${what} failed:`, err.message);
  res.status(500).json({ error: `${what} failed`, detail: err.message });
};
const salesKind = (v) => (["foal", "yearling", "2yo", "hit"].includes(String(v)) ? String(v) : null);
const salesRegion = (v) => (["EU", "US", "AUS", "NZ"].includes(String(v ?? "").toUpperCase()) ? String(v).toUpperCase() : null);

app.get("/api/sales/status", async (req, res) => {
  try {
    res.json(await (await sales()).status({ quick: req.query.quick === "1" }));
  } catch (err) {
    salesError(res, "sales status", err);
  }
});

// Vendors, buyers, lots and sales off the sale lots (sales/people.mjs; for Mill Ridge, 2 December 2026: "load our full
// sales database and vendor database ... US focus"). Read-only.
const salesPeopleArgs = (req) => {
  const int = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  return {
    region: salesRegion(req.query.region),
    from: int(req.query.from),
    to: int(req.query.to),
    type: ["foal", "yearling", "2yo", "hit", "breeding"].includes(String(req.query.type)) ? String(req.query.type) : null,
    sale: req.query.sale ? String(req.query.sale).slice(0, 24) : null,
    q: req.query.q ? String(req.query.q).slice(0, 80) : null,
    sire: req.query.sire ? String(req.query.sire).slice(0, 80) : null,
    vendor: req.query.vendor ? String(req.query.vendor).slice(0, 191) : null,
    buyer: req.query.buyer ? String(req.query.buyer).slice(0, 191) : null,
    page: int(req.query.page) ?? 1,
    limit: Math.min(int(req.query.limit) ?? 500, 5000),
    sort: req.query.sort === "lots" ? "lots" : "gross",
  };
};
for (const view of ["vendors", "buyers", "lots", "sales"]) {
  app.get(`/api/sales/${view === "sales" ? "list" : view}`, async (req, res) => {
    try {
      res.json(await (await sales()).people({ view, ...salesPeopleArgs(req) }));
    } catch (err) {
      res.status(/being built/.test(err.message) ? 503 : 500).json({ error: err.message });
    }
  });
}
for (const view of ["vendor", "buyer"]) {
  app.get(`/api/sales/${view}/:key`, async (req, res) => {
    try {
      const r = await (await sales()).people({ view, key: String(req.params.key).slice(0, 191), ...salesPeopleArgs(req) });
      if (!r) return res.status(404).json({ error: `No ${view} of that name.` });
      res.json(r);
    } catch (err) {
      res.status(/being built/.test(err.message) ? 503 : 500).json({ error: err.message });
    }
  });
}

app.get("/api/sales/market", async (req, res) => {
  try {
    res.json(await (await sales()).market({ type: salesKind(req.query.type), region: salesRegion(req.query.region) }));
  } catch (err) {
    salesError(res, "sales market", err);
  }
});

app.get("/api/sales/sires", async (req, res) => {
  try {
    res.json(await (await sales()).sires({ type: salesKind(req.query.type) ?? "yearling", region: salesRegion(req.query.region), limit: Math.min(5000, Number(req.query.limit) || 2000) }));
  } catch (err) {
    salesError(res, "sales sires", err);
  }
});

app.get("/api/sales/sire/:key", async (req, res) => {
  try {
    // every lot of his, all history (2 December 2026: "no 300 lot cap. We need all history"); ?lots=N trims to the newest N
    const lots = Number(req.query.lots) > 0 ? Number(req.query.lots) : Infinity;
    res.json(await (await sales()).sire(req.params.key, { limit: lots }));
  } catch (err) {
    salesError(res, "sales sire", err);
  }
});

app.get("/api/sales/sire/:key/lots", async (req, res) => {
  try {
    // every lot of his with the horse, the dam and the sale month (the Mill Ridge sales results)
    const region = /^(US|EU|AUS|NZ)$/.test(String(req.query.region ?? "")) ? req.query.region : null;
    const from = /^\d{4}$/.test(String(req.query.from ?? "")) ? Number(req.query.from) : null;
    res.json(await (await sales()).sireLots(req.params.key, { region, from, raw: req.query.raw === "1" }));
  } catch (err) {
    salesError(res, "sales sire lots", err);
  }
});

/**
 * A dam's produce in the sale ring, lot by lot, newest first, each with its
 * catalogue page at the house where we can build one: the pedigree references
 * on a horse's page (sales/links.mjs).
 */
app.get("/api/sales/relations/:dam", async (req, res) => {
  try {
    const out = await (await sales()).relations(req.params.dam);
    // With the horse named, each lot is checked against Arion's foals of its dam (sales/damMatch.mjs): her mare is the
    // one with this horse among her foals (16 December 2026: "you need to match the dam very accurately").
    const horse = String(req.query.horse ?? "").trim().slice(0, 96) || null;
    const sire = String(req.query.sire ?? "").trim().slice(0, 96) || null;
    const foaled = /^\d{4}/.test(String(req.query.foaled ?? "")) ? String(req.query.foaled).slice(0, 4) : null;
    // the dam's country of origin (16 December 2026: "should match on Dam (Country of Origin)")
    const damCountry = /^[A-Za-z]{2,4}$/.test(String(req.query.damCountry ?? "")) ? String(req.query.damCountry).toUpperCase() : null;
    if (!horse && !(sire && foaled) && !damCountry) return res.json(out);
    const dam = String(req.params.dam).replace(/\s*\([A-Za-z]{2,4}\)\s*$/, "").trim();
    const view = await arionDamView(dam, { wait: 25000 }).catch(() => null);
    const { matchLots } = await import("./sales/damMatch.mjs");
    const m = matchLots(out.lots, view, { horse, sire, foaled, damCountry });
    res.json({ ...out, mare: m.mare, matchReason: m.reason, arionCapped: m.capped ?? null, lots: m.lots });
  } catch (err) {
    salesError(res, "sales relations", err);
  }
});

app.get("/api/sales/dam/:key", async (req, res) => {
  try {
    res.json(await (await sales()).dam(req.params.key));
  } catch (err) {
    salesError(res, "sales dam", err);
  }
});

/**
 * Each runner of a race in the sale ring: `runners` is a list of
 * { key, dam, sire, foaled } (foaled: the foaling date or year), at most
 * 60; the answer gives each key its lots, oldest first (sales/runners.mjs).
 */
app.post("/api/sales/runners", async (req, res) => {
  const list = Array.isArray(req.body?.runners) ? req.body.runners.slice(0, 60) : [];
  try {
    res.json(await (await sales()).runners(list.map((r) => ({ key: String(r?.key ?? ""), dam: r?.dam, sire: r?.sire, foaled: r?.foaled }))));
  } catch (err) {
    salesError(res, "sales runners", err);
  }
});

/**
 * Fillies and mares in the ring, lot by lot: breeding stock, and fillies sold
 * at the in-training sales (sales/breeding.mjs). For the valuation pages'
 * leaderboard and comparables. region=EU|US|AUS|NZ, from/to (sale years),
 * maxAge (age at sale), minPrice (sterling), hit=0 for breeding stock only.
 */
app.get("/api/sales/breeding", async (req, res) => {
  const int = (v) => (v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  try {
    res.json(await (await sales()).breeding({
      region: salesRegion(req.query.region), from: int(req.query.from), to: int(req.query.to),
      maxAge: int(req.query.maxAge), minPrice: int(req.query.minPrice) ?? 0, hit: req.query.hit !== "0",
    }));
  } catch (err) {
    salesError(res, "sales breeding", err);
  }
});

/**
 * Pinhooking (sales/pinhook.mjs): foals bought at a foal sale and sold
 * again as yearlings (`to=yearling`) or at a breeze-up (`to=2yo`), gross,
 * grouped `by` year, sire, sale, band, sex, pinhooker or resale sale.
 * `/cohort` is one row per foal offered, a page at a time; `/sire/:key`
 * one sire's foals.
 */
const pinhookTo = (v) => (String(v) === "2yo" ? "2yo" : "yearling");
// where the cohort starts: a foal sale (the default) or a yearling sale, followed to the two-year-old sales
const pinhookStart = (v) => (String(v) === "yearling" ? "yearling" : "foal");
app.get("/api/sales/pinhook", async (req, res) => {
  try {
    res.json(await (await sales()).pinhook({ region: salesRegion(req.query.region) ?? "EU", to: pinhookTo(req.query.to), by: String(req.query.by ?? "year"), minBought: Math.max(1, Number(req.query.minBought) || 1), start: pinhookStart(req.query.start) }));
  } catch (err) {
    salesError(res, "sales pinhook", err);
  }
});

app.get("/api/sales/pinhook/cohort", async (req, res) => {
  try {
    res.json(
      await (await sales()).pinhookCohortPage({
        region: salesRegion(req.query.region) ?? "EU",
        from: Number(req.query.from) || 2015,
        to: Number(req.query.to) || 9999,
        page: Math.max(1, Number(req.query.page) || 1),
        limit: Math.min(10000, Math.max(1, Number(req.query.limit) || 5000)),
        start: pinhookStart(req.query.start),
      }),
    );
  } catch (err) {
    salesError(res, "sales pinhook cohort", err);
  }
});

app.get("/api/sales/pinhook/sire/:key", async (req, res) => {
  try {
    res.json(await (await sales()).pinhookSire(req.params.key, { region: salesRegion(req.query.region) ?? "EU", start: pinhookStart(req.query.start) }));
  } catch (err) {
    salesError(res, "sales pinhook sire", err);
  }
});

app.get("/api/sales/hit", async (req, res) => {
  try {
    res.json(await (await sales()).hit({ region: salesRegion(req.query.region) }));
  } catch (err) {
    salesError(res, "sales hit", err);
  }
});

/**
 * A house's results read again. Tattersalls: one sale (`code=OC125`), or
 * every sale of a span of years (`from=2015&to=2026`). Arqana
 * (`house=arqana`): one sale by its number (`venid=386`), or a run of
 * numbers (`from=181&to=420`). Keeneland, Fasig-Tipton, Magic Millions,
 * Inglis, Tattersalls Ireland, BBAG and OBS (`house=keeneland` and so on,
 * sales/service.mjs FEEDS): one sale by the house's own id (`id=202602`),
 * or every sale of a span of years. Spans run in the background; `skipHeld=1`
 * leaves out the sales of past years already read in full. The pages are
 * the houses' public results; reading them again only refreshes rows.
 */
app.post("/api/sales/fetch", async (req, res) => {
  try {
    const svc = await sales();
    const house = String(req.query.house ?? "").toLowerCase();
    const { FEEDS } = await import("./sales/service.mjs");
    if (FEEDS[house]) {
      if (req.query.id) return res.json(await svc.importHouse(house, String(req.query.id)));
      const from = Number(req.query.from) || new Date().getFullYear();
      const to = Number(req.query.to) || from;
      if (from < 2010 || to > new Date().getFullYear() + 1 || to < from) return res.status(400).json({ error: "from and to are years, from 2010" });
      return res.status(202).json(svc.runHouse(house, { from, to, skipHeld: req.query.skipHeld === "1" }));
    }
    if (house === "arqana") {
      if (req.query.venid) return res.json(await svc.importArqana(Number(req.query.venid)));
      const from = Number(req.query.from);
      const to = Number(req.query.to) || from;
      if (!(from >= 150 && to >= from && to - from <= 400)) return res.status(400).json({ error: "from and to are Arqana sale numbers (186 is August 2014)" });
      return res.status(202).json(svc.runArqana({ from, to, skipHeld: req.query.skipHeld === "1" }));
    }
    if (req.query.code) return res.json(await svc.importTattersalls(String(req.query.code).toUpperCase()));
    const from = Number(req.query.from) || new Date().getFullYear();
    const to = Number(req.query.to) || from;
    if (from < 2010 || to > new Date().getFullYear() + 1 || to < from) return res.status(400).json({ error: "from and to are years, from 2010" });
    res.status(202).json(svc.runTattersalls({ from, to, skipHeld: req.query.skipHeld === "1" }));
  } catch (err) {
    salesError(res, "sales fetch", err);
  }
});

/**
 * A house's results read elsewhere and sent in. Goffs and Goffs UK
 * (`house=goffs`): the CSV the results notebook writes (goffs_sale_results.ipynb,
 * read by sales/goffs.mjs); goffs.com turns this server away, so its results
 * are read wherever the site answers. `year` is the year for a sale whose
 * year the file does not give; `dryRun=1` reads the file and says what it
 * would write without writing it. Off unless SALES_IMPORT_TOKEN is set, and
 * then only with that token in x-sales-token: the rows are read as the market.
 */
app.post("/api/sales/import", express.text({ type: () => true, limit: "40mb" }), async (req, res) => {
  const expected = process.env.SALES_IMPORT_TOKEN;
  if (!expected) return res.status(503).json({ error: "imports are off: SALES_IMPORT_TOKEN is not set" });
  const given = Buffer.from(String(req.get("x-sales-token") ?? ""));
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: "x-sales-token required" });
  const house = String(req.query.house ?? "").toLowerCase();
  if (house !== "goffs") return res.status(400).json({ error: "house=goffs is the only import so far" });
  try {
    const { fromNotebookCsv } = await import("./sales/goffs.mjs");
    const read = fromNotebookCsv(typeof req.body === "string" ? req.body : "", { year: Number(req.query.year) || null });
    const bySale = read.sales.map(({ title, key, year, lots, sold, leftOut }) => ({ title, key, year, lots, sold, leftOut }));
    const summary = { rows: read.rows, lots: read.lots.length, sales: bySale, problems: read.problems };
    if (!read.lots.length) return res.status(422).json({ error: "no lots read", ...summary });
    if (req.query.dryRun === "1") return res.json({ dryRun: true, ...summary });
    const written = await (await sales()).importLots("goffs", read.lots, read.sales);
    res.json({ ...summary, ...written });
  } catch (err) {
    salesError(res, "sales import", err);
  }
});

/**
 * A part of the workbook seed, accepted only if its fingerprint is in
 * sales/seed-manifest.json, and loaded in the background (a part takes
 * longer than a request may stay open); the status shows how each went.
 */
app.post("/api/sales/seed", express.raw({ type: "*/*", limit: "40mb" }), async (req, res) => {
  try {
    const svc = await sales();
    const out = svc.queueSeed(Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? ""), { rebuild: req.query.rebuild === "1" });
    if (!out.accepted) return res.status(403).json({ error: "not a part of the seed", sha256: out.sha256 });
    res.status(202).json(out);
  } catch (err) {
    salesError(res, "sales seed", err);
  }
});

app.post("/api/sales/rebuild", async (req, res) => {
  try {
    const ix = await (await sales()).build();
    res.json({ builtAt: ix.builtAt, lots: ix.lots.length, tookMs: ix.tookMs, fees: ix.fees });
  } catch (err) {
    salesError(res, "sales rebuild", err);
  }
});

// ---------------------------------------------------------------------------
// Return of Mares: every stallion's book in Britain and Ireland year by year,
// what was in it and what came of it (rom/). The user's files are sent in as
// seed parts, each accepted only if its fingerprint is in
// rom/seed-manifest.json; nothing is read without them.
// ---------------------------------------------------------------------------

let romService = null;
async function rom() {
  if (!romService) {
    const { createRomService } = await import("./rom/service.mjs");
    romService = createRomService({
      runQuery,
      log: { log: (m) => console.log(m), warn: (m) => console.warn(m) },
      // his runners on our results table, for his foals' Timeform figures in
      // the mare list: the night's summary, else a short live read, and a
      // read that runs out of time is left to the background for next time
      sireRunners: async (sire) => {
        const kept = await storedGroup("sire", sire);
        if (kept) return kept.horses;
        const got = await horsesWhere("sireName = ?", [sire]);
        if (got.timedOut) buildInBackground("sire", [sire]);
        else keepGroup("sire", sire, got);
        return got.horses ?? [];
      },
    });
  }
  return romService;
}
const romError = (res, what, err) => {
  if (err.code === "ROM_EMPTY") return res.status(503).set("Retry-After", "60").json({ error: "empty", detail: err.message });
  console.error(`[rom] ${what} failed:`, err.message);
  res.status(500).json({ error: `${what} failed`, detail: err.message });
};

app.get("/api/rom/status", async (req, res) => {
  try {
    res.json(await (await rom()).status());
  } catch (err) {
    romError(res, "status", err);
  }
});

app.get("/api/rom/books", async (req, res) => {
  try {
    res.json(await (await rom()).books());
  } catch (err) {
    romError(res, "books", err);
  }
});

app.get("/api/rom/stallion", async (req, res) => {
  const name = String(req.query.name ?? "").slice(0, 80);
  if (!name.trim()) return res.status(400).json({ error: "name required" });
  try {
    const out = await (await rom()).stallion(name);
    if (!out) return res.status(404).json({ error: "not in the Return of Mares", name });
    res.json(out);
  } catch (err) {
    romError(res, "stallion", err);
  }
});

// His mares, covering by covering: the full record on his stallion page
// (25 November 2026: "a tab where you could see the full return of mares
// history and record").
app.get("/api/rom/stallion/mares", async (req, res) => {
  const name = String(req.query.name ?? "").slice(0, 80);
  if (!name.trim()) return res.status(400).json({ error: "name required" });
  try {
    const out = await (await rom()).stallionMares(name);
    if (!out) return res.status(404).json({ error: "not in the Return of Mares", name });
    res.json(out);
  } catch (err) {
    romError(res, "stallion mares", err);
  }
});

// Several stallions at once, as a mating plan reads them: `names` split by
// "|", and `msire` her sire, for each stallion's record with mares by him.
app.get("/api/rom/stallions", async (req, res) => {
  const names = String(req.query.names ?? "").split("|").map((n) => n.trim().slice(0, 80)).filter(Boolean).slice(0, 40);
  if (!names.length) return res.status(400).json({ error: "names required" });
  try {
    res.json(await (await rom()).stallions(names, { msire: req.query.msire ? String(req.query.msire).slice(0, 80) : null }));
  } catch (err) {
    romError(res, "stallions", err);
  }
});

app.get("/api/rom/mare", async (req, res) => {
  const name = String(req.query.name ?? "").slice(0, 80);
  if (!name.trim()) return res.status(400).json({ error: "name required" });
  try {
    res.json(await (await rom()).mare(name, Number(req.query.yob) || null));
  } catch (err) {
    romError(res, "mare", err);
  }
});

/** A part of the seed, accepted only if its fingerprint is in rom/seed-manifest.json. */
app.post("/api/rom/seed", express.raw({ type: "*/*", limit: "12mb" }), async (req, res) => {
  try {
    const out = await (await rom()).acceptSeed(Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? ""));
    if (!out.accepted) return res.status(403).json({ error: "not a part of the seed", ...out });
    res.status(202).json(out);
  } catch (err) {
    romError(res, "seed", err);
  }
});

setTimeout(() => {
  rom()
    .then((svc) => svc.build())
    .catch((err) => console.warn("[rom] warm-up failed:", err.message));
}, 100_000);

// The index built a couple of minutes after a start, so the first page to
// ask does not wait for three hundred thousand lots to be read.
setTimeout(() => {
  sales()
    .then((svc) => svc.build())
    .catch((err) => console.warn("[sales] warm-up failed:", err.message));
}, 120_000);

// The companies no house feed reads (Goffs, Osarus and the rest), back to
// 2015, from Racing Post through parse.bot (sales/parsebot.mjs), started on
// its own after every start. A sale of a past year already read is skipped,
// so a backfill a restart cut short carries on where it stopped, and once
// it is complete a start costs one listing a year. SALES_PARSEBOT_BACKFILL=0
// turns it off; the daily refresh below keeps the current sales either way.
//
// BloodHorse's sales (sales/bloodhorse.mjs) follow the same way once that
// one is done, one long job at a time: SALES_BLOODHORSE_BACKFILL=0 turns
// that backfill off.
const salesBackfills = [
  { house: "parsebot", off: "SALES_PARSEBOT_BACKFILL", label: "parse.bot" },
  { house: "bloodhorse", off: "SALES_BLOODHORSE_BACKFILL", label: "BloodHorse" },
];
setTimeout(async () => {
  if (!process.env.PARSE_API_KEY) return;
  try {
    const svc = await sales();
    for (const { house, off, label } of salesBackfills) {
      if (process.env[off] === "0") continue;
      // Wait for whatever long job is running (the one before, a manual run) to finish, up to a day.
      for (let waited = 0; svc.busy() && waited < 24 * 60; waited += 2) await new Promise((r) => setTimeout(r, 2 * 60_000));
      if (svc.busy()) return console.log(`[sales] ${label} backfill: a long job is still running; left to the next start`);
      if (house === "bloodhorse") {
        // Jumps sales read before the feed left them out (30 October 2026) go before it resumes.
        const { pruneJumps } = await import("./sales/bloodhorse.mjs");
        const gone = await pruneJumps(runQuery).catch((err) => (console.warn("[sales] BloodHorse jumps rows not removed:", err.message), 0));
        if (gone) console.log(`[sales] BloodHorse: ${gone} rows of jumps sales removed`);
      }
      const out = svc.runHouse(house, { from: 2015, to: new Date().getFullYear(), skipHeld: true, pauseMs: 1500 });
      console.log(`[sales] ${label} backfill:`, out.started ? "started" : "a job is already running");
      await new Promise((r) => setTimeout(r, 60_000));
    }
  } catch (err) {
    console.warn("[sales] backfill not started:", err.message);
  }
}, 10 * 60_000);

// parse.bot credits the sales feeds have spent since the server started, and the balance last seen.
async function logParseCredits(run) {
  const [{ credits: rp }, { credits: bh }] = await Promise.all([import("./sales/parsebot.mjs"), import("./sales/bloodhorse.mjs")]);
  console.log(`[sales] ${run} parse.bot credits since start: Racing Post ${rp.spent} in ${rp.calls} calls, BloodHorse ${bh.spent} in ${bh.calls} calls; balance ${rp.remaining ?? bh.remaining ?? "not reported"}`);
}

// The house's results kept current: every sale of the year read again at
// 04:20, and every two hours through the day the sales still being sold.
{
  const cron = require("node-cron");
  const london = { timezone: "Europe/London" };
  cron.schedule("20 4 * * *", async () => {
    try {
      const now = new Date();
      const years = now.getMonth() <= 1 ? [now.getFullYear() - 1, now.getFullYear()] : [now.getFullYear()];
      const svc = await sales();
      if (svc.busy()) return console.log("[sales] daily: a long job is running; left to the next run");
      const { FEEDS } = await import("./sales/service.mjs");
      const out = [...(await svc.refreshTattersalls({ years })), ...(await svc.refreshArqana({ years }))];
      for (const house of Object.keys(FEEDS)) {
        out.push(...(await svc.refreshHouse(house, { years }).catch((err) => [{ house, error: err.message }])));
      }
      console.log("[sales] daily:", JSON.stringify(out.filter((r) => r.lots || r.error)));
      await logParseCredits("daily");
    } catch (err) {
      console.error("[sales] daily refresh failed:", err.message);
    }
  }, london);
  cron.schedule("10 10-22/2 * * *", async () => {
    try {
      const svc = await sales();
      if (svc.busy()) return;
      const years = [new Date().getFullYear()];
      const { FEEDS } = await import("./sales/service.mjs");
      const out = [...(await svc.refreshTattersalls({ years, live: true })), ...(await svc.refreshArqana({ years, live: true }))];
      for (const house of Object.keys(FEEDS)) {
        out.push(...(await svc.refreshHouse(house, { years, live: true }).catch((err) => [{ house, error: err.message }])));
      }
      if (out.length) console.log("[sales] live:", JSON.stringify(out));
      await logParseCredits("live");
    } catch (err) {
      console.error("[sales] live refresh failed:", err.message);
    }
  }, london);
}

// The review-rules API registers its own GET routes further down this file.
// Express tries routes in the order they are registered, so this catch-all
// answered all three first with "Invalid table name." and they never ran: a
// rule mode a user saved (Default only / Default + defined / Defined only)
// could be written but never read back, so the Review List page and the daily
// mail both fell back to "Default + defined" for everyone.
// The same held for five more. The Review List's saved preferences
// (user-preps-reviewlist) answered "Invalid table name." on every load, so
// none were ever applied; and the home page asked for the user's own
// reviewed results and got the first ten rows of everyone's, so its
// "reviewed" marks were someone else's. The tracked-horse and notification
// reads lost their user filter the same way, and potential stallions their
// own query.
const ROUTED_FURTHER_DOWN = new Set([
  "review_conditions",
  "review_rule_preferences",
  "review_rules_health",
  "user-preps-reviewlist",
  "reviewed_results",
  "selected_horses",
  "notify_horses",
  "potential_stallion",
]);

app.get('/api/:tableName', (req, res, next) => {
  const { tableName } = req.params;
  if (ROUTED_FURTHER_DOWN.has(tableName)) return next();
  const {
    page = 1,
    limit = 10,
    runnersMin,
    runnersMax,
    runsMin,
    runsMax,
    winners,
    win,
    stakesWins,
    groupWins,
    group1Wins,
    wtr,
    swtr,
    gwtr,
    g1wtr,
    wiv,
    woe,
    wax,
    sire,
    country,
    RaceTypeDetail,
    sortBy,
    order = 'asc'
  } = req.query;

  const offset = (page - 1) * limit;

  // Validate tableName
  if (!validTables.includes(tableName)) {
    return res.status(400).json({ error: "Invalid table name." });
  }

  // Define valid columns for sorting
  const validSortColumns = [
    "Sire", "Country", "Runners", "Runs", "Winners", "Wins", "WinPercent_", 
    "Stakes_Winners", "Stakes_Wins", "Group_Winners", "Group_Wins", 
    "Group_1_Winners", "Group_1_Wins", "WTR", "SWTR", "GWTR", "G1WTR", 
    "WIV", "WOE", "WAX", "Percent_RB2"
  ];

  // Validate sorting column
  const safeSortBy = sortBy && validSortColumns.includes(sortBy) ? sortBy : null;
  const safeOrder = order.toLowerCase() === "desc" ? "DESC" : "ASC";

  // Construct query dynamically
  let query = `SELECT * FROM ??`;
  let params = [tableName];
  const conditions = [];

  if (sire) {
    const keyField = tableFieldMap[tableName];
    conditions.push(`${keyField} LIKE ?`);
    params.push(`%${sire}%`);
  }

  if (country) {
    conditions.push("Country = ?");
    params.push(country);
  }

  if (RaceTypeDetail) { 
    conditions.push("RaceTypeDetail = ?");
    params.push(RaceTypeDetail);
  }

  const numericFilters = {
    "Runners": { min: runnersMin, max: runnersMax },
    "Runs": { min: runsMin, max: runsMax },
    "Winners": { max: winners },
    "Wins": { max: win },
    "Stakes_Wins": { exact: stakesWins },
    "Group_Wins": { exact: groupWins },
    "Group_1_Wins": { exact: group1Wins },
    "WTR": { max: wtr },
    "SWTR": { max: swtr },
    "GWTR": { max: gwtr },
    "G1WTR": { max: g1wtr },
    "WIV": { max: wiv },
    "WOE": { max: woe },
    "WAX": { max: wax }
  };

  Object.entries(numericFilters).forEach(([key, filter]) => {
    if (filter.min) {
      conditions.push(`${key} >= ?`);
      params.push(Number(filter.min));
    }
    if (filter.max) {
      conditions.push(`${key} <= ?`);
      params.push(Number(filter.max));
    }
    if (filter.exact) {
      conditions.push(`${key} = ?`);
      params.push(Number(filter.exact));
    }
  });

  if (conditions.length > 0) {
    query += ` WHERE ${conditions.join(" AND ")}`;
  }

  // **Adding sorting**
  if (safeSortBy) {
    query += ` ORDER BY \`${safeSortBy}\` ${safeOrder}`;
  }

  // **Adding pagination**
  query += ` LIMIT ? OFFSET ?`;
  params.push(Number(limit), Number(offset));

  console.log("Final Query:", query);
  console.log("Query Params:", params);

  db.query(query, params, (err, rows) => {
    if (err) {
      console.error("Error retrieving data:", err);
      return res.status(500).json({ error: "Database error" });
    }

    // Count query for pagination
    let countQuery = `SELECT COUNT(*) AS count FROM ??`;
    let countParams = [tableName];

    if (conditions.length > 0) {
      countQuery += ` WHERE ${conditions.join(" AND ")}`;
      countParams.push(...params.slice(1, -2)); // Remove LIMIT and OFFSET
    }

    db.query(countQuery, countParams, (countErr, countResult) => {
      if (countErr) {
        console.error("Error retrieving row count:", countErr);
        return res.status(500).json({ error: "Database error" });
      }

      res.json({
        data: rows,
        totalPages: Math.ceil(countResult[0].count / limit)
      });
    });
  });
});






// app.post('/api/selected_horses', (req, res) => {
//   console.log("POST request received at /api/selected_horses");

//   // Log the headers and raw body
//   console.log("Request headers:", req.headers);
//   console.log("Raw request body:", req.body);

//   const horse = req.body;

//   // Validation: Ensure required fields are present
//   if (!horse || !horse.Sire || !horse.Country || !horse.user_id) {
//     console.error("Validation failed: Missing required fields");
//     console.error("Received data (validation failed):", horse);
//     return res.status(400).json({ error: "Invalid horse data or missing user_id" });
//   }

//   // Prepare the query and parameters
//   const query = `
//     INSERT INTO selected_horses (
//       Sire, Country, Runners, Runs, Winners, Wins, WinPercent_, Stakes_Winners,
//       Stakes_Wins, Group_Winners, Group_Wins, Group_1_Winners, Group_1_Wins,
//       WTR, SWTR, GWTR, G1WTR, WIV, WOE, WAX, Percent_RB2, user_id, notes
//     )
//     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
//   `;
//   const params = [
//     String(horse.Sire),
//     String(horse.Country),
//     horse.Runners !== null && horse.Runners !== undefined ? String(horse.Runners) : null,
//     horse.Runs !== null && horse.Runs !== undefined ? String(horse.Runs) : null,
//     horse.Winners !== null && horse.Winners !== undefined ? String(horse.Winners) : null,
//     horse.Wins !== null && horse.Wins !== undefined ? String(horse.Wins) : null,
//     horse.WinPercent_ !== null && horse.WinPercent_ !== undefined ? String(horse.WinPercent_) : null,
//     horse.Stakes_Winners !== null && horse.Stakes_Winners !== undefined ? String(horse.Stakes_Winners) : null,
//     horse.Stakes_Wins !== null && horse.Stakes_Wins !== undefined ? String(horse.Stakes_Wins) : null,
//     horse.Group_Winners !== null && horse.Group_Winners !== undefined ? String(horse.Group_Winners) : null,
//     horse.Group_Wins !== null && horse.Group_Wins !== undefined ? String(horse.Group_Wins) : null,
//     horse.Group_1_Winners !== null && horse.Group_1_Winners !== undefined ? String(horse.Group_1_Winners) : null,
//     horse.Group_1_Wins !== null && horse.Group_1_Wins !== undefined ? String(horse.Group_1_Wins) : null,
//     horse.WTR !== null && horse.WTR !== undefined ? String(horse.WTR) : null,
//     horse.SWTR !== null && horse.SWTR !== undefined ? String(horse.SWTR) : null,
//     horse.GWTR !== null && horse.GWTR !== undefined ? String(horse.GWTR) : null,
//     horse.G1WTR !== null && horse.G1WTR !== undefined ? String(horse.G1WTR) : null,
//     horse.WIV !== null && horse.WIV !== undefined ? String(horse.WIV) : null,
//     horse.WOE !== null && horse.WOE !== undefined ? String(horse.WOE) : null,
//     horse.WAX !== null && horse.WAX !== undefined ? String(horse.WAX) : null,
//     horse.Percent_RB2 !== null && horse.Percent_RB2 !== undefined ? String(horse.Percent_RB2) : null,
//     horse.user_id || null,
//     horse.notes ? String(horse.notes) : null,
//   ];

//   // Log the query and parameters
//   console.log("SQL Query:", query);
//   console.log("Query Parameters:", params);

//   // Execute the query
//   db.query(query, params, (err, result) => {
//     if (err) {
//       console.error("Database query error:", err);
//       return res.status(500).json({ error: "Database error", details: err.message });
//     }

//     console.log("Horse saved successfully with ID:", result.insertId);
//     res.status(200).json({ message: "Horse saved successfully", horse_id: result.insertId });
//   });
// });



// // Delete a specific horse from the database
// app.delete('/api/selected_horses/:id', (req, res) => {
//   console.log("DELETE request received at /api/selected_horses");

//   const horseId = req.params.id; // Extract the horse ID from the route parameter

//   // Validate the ID
//   if (!horseId) {
//     return res.status(400).json({ error: "Horse ID is required" });
//   }

//   // Prepare the SQL query
//   const query = `DELETE FROM selected_horses WHERE id = ?`;

//   // Execute the query
//   db.query(query, [horseId], (err, result) => {
//     if (err) {
//       console.error("Error deleting horse from the database:", err);
//       return res.status(500).json({ error: "Database error" });
//     }

//     if (result.affectedRows === 0) {
//       return res.status(404).json({ error: "Horse not found" });
//     }

//     console.log(`Horse with ID ${horseId} deleted successfully`);
//     res.status(200).json({ message: `Horse with ID ${horseId} deleted successfully` });
//   });
// });

// // Update the notes for a specific horse
// app.put('/api/selected_horses/:id', (req, res) => {
//   console.log("PUT request received at /api/selected_horses/:id");

//   const horseId = req.params.id; // Extract horse ID from the URL
//   const { notes } = req.body; // Extract notes from the request body

//   if (!horseId || notes === undefined) {
//     return res.status(400).json({ error: "Horse ID and notes are required" });
//   }

//   const query = `UPDATE selected_horses SET notes = ? WHERE id = ?`;
//   const params = [notes, horseId];

//   db.query(query, params, (err, result) => {
//     if (err) {
//       console.error("Error updating notes in the database:", err);
//       return res.status(500).json({ error: "Database error" });
//     }

//     if (result.affectedRows === 0) {
//       return res.status(404).json({ error: "Horse not found" });
//     }

//     console.log(`Notes updated for horse ID ${horseId}`);
//     res.status(200).json({ message: `Notes updated successfully for horse ID ${horseId}` });
//   });
// });


// --- POST: Track a new horse ---
app.post("/api/selected_horses", (req, res) => {
  const { horse_name, user_id, notes } = req.body;

  if (!horse_name || !user_id) {
    return res.status(400).json({ error: "Missing horse_name or user_id" });
  }

  const unique_key = `${horse_name}_${user_id}`;

  const query = `
    INSERT INTO selected_horses (horse_name, user_id, unique_key, notes)
    VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE notes = VALUES(notes), note_date = CURRENT_TIMESTAMP
  `;

  db.query(query, [horse_name, user_id, unique_key, notes || null], (err, result) => {
    if (err) {
      console.error("Insert error:", err);
      return res.status(500).json({ error: "Database error" });
    }
    return res.status(200).json({ message: "Horse tracked successfully" });
  });
});

// --- PUT: Update notes for a tracked horse by unique_key ---
app.put("/api/selected_horses/:unique_key", (req, res) => {
  const { unique_key } = req.params;
  const { notes } = req.body;

  if (!notes || !unique_key) {
    return res.status(400).json({ error: "Missing notes or unique_key" });
  }

  const query = `UPDATE selected_horses SET notes = ?, note_date = CURRENT_TIMESTAMP WHERE unique_key = ?`;
  db.query(query, [notes, unique_key], (err, result) => {
    if (err) {
      console.error("Update error:", err);
      return res.status(500).json({ error: "Database error" });
    }
    return res.status(200).json({ message: "Notes updated successfully" });
  });
});

// --- GET: Fetch all tracked horses by user_id ---
app.get("/api/selected_horses", (req, res) => {
  const { user_id } = req.query;

  if (!user_id) {
    return res.status(400).json({ error: "Missing user_id" });
  }

  const query = `SELECT * FROM selected_horses WHERE user_id = ? ORDER BY tracked_on DESC`;
  db.query(query, [user_id], (err, results) => {
    if (err) {
      console.error("Fetch error:", err);
      return res.status(500).json({ error: "Database error" });
    }
    return res.status(200).json(results);
  });
});

// --- DELETE: Remove a tracked horse ---
app.delete("/api/selected_horses/:unique_key", (req, res) => {
  const { unique_key } = req.params;
  if (!unique_key) return res.status(400).json({ error: "Missing unique_key" });

  const query = `DELETE FROM selected_horses WHERE unique_key = ?`;
  db.query(query, [unique_key], (err, result) => {
    if (err) {
      console.error("Delete error:", err);
      return res.status(500).json({ error: "Database error" });
    }
    return res.status(200).json({ message: "Horse untracked successfully" });
  });
});



// API Endpoint to Save Race
app.post("/api/save-race", (req, res) => {
  const {
    meetingDate,
    raceTitle,
    countryCode,
    courseName,
    courseId,
    raceNumber,
    raceSurfaceName,
    numberOfRunners,
    prizeFund,
    allHorses,
    user
  } = req.body;

  // Validate required fields
  if (
    !meetingDate ||
    !raceTitle ||
    !countryCode ||
    !courseName ||
    !courseId ||
    !raceNumber ||
    !raceSurfaceName ||
    !numberOfRunners ||
    !prizeFund ||
    !allHorses
  ) {
    return res.status(400).json({ error: "Missing required fields." });
  }

  // SQL query to insert the data
  const query = `
    INSERT INTO race_selection_log (
      meetingDate,
      raceTitle,
      countryCode,
      courseName,
      courseId,
      raceNumber,
      raceSurfaceName,
      numberOfRunners,
      prizeFund,
      allHorses,
      user
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `;

  // Execute the query
  db.query(
    query,
    [
      meetingDate,
      raceTitle,
      countryCode,
      courseName,
      courseId,
      raceNumber,
      raceSurfaceName,
      numberOfRunners,
      prizeFund,
      JSON.stringify(allHorses), // Convert allHorses to JSON string
      user || "Tom" // Default to "Tom" if user is not provided
    ],
    (err, results) => {
      if (err) {
        console.error("Error saving race selection:", err);
        return res.status(500).json({ error: "Database error." });
      }
      res.status(200).json({ message: "Race selection saved successfully!" });
    }
  );
});



// Delete a specific race from the database
app.delete('/api/race_selection_log/:id', (req, res) => {
  console.log("DELETE request received at /api/race_selection_log");

  const raceId = req.params.id; // Extract the race ID from the route parameter

  // Validate the ID
  if (!raceId) {
    return res.status(400).json({ error: "Race ID is required" });
  }

  // Prepare the SQL query
  const query = `DELETE FROM race_selection_log WHERE id = ?`;

  // Execute the query
  db.query(query, [raceId], (err, result) => {
    if (err) {
      console.error("Error deleting race from the database:", err);
      return res.status(500).json({ error: "Database error" });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Race not found" });
    }

    console.log(`Race with ID ${raceId} deleted successfully`);
    res.status(200).json({ message: `Race with ID ${raceId} deleted successfully` });
  });
});


app.get("/api/going/:table", (req, res) => {
  const { table } = req.params;
  const { page = 1, limit = 10, sire = "" } = req.query;

  if (!validTables.includes(table)) {
    return res.status(400).json({ error: "Invalid table requested." });
  }

  const offset = (parseInt(page) - 1) * parseInt(limit);
  const searchTerm = `%${sire}%`;

  const countQuery = `
    SELECT COUNT(*) AS total FROM \`${table}\`
    WHERE Sire LIKE ?
  `;

  const dataQuery = `
    SELECT * FROM \`${table}\`
    WHERE Sire LIKE ?
    LIMIT ? OFFSET ?
  `;

  db.query(countQuery, [searchTerm], (countErr, countResults) => {
    if (countErr) {
      console.error("Count Query Error:", countErr);
      return res.status(500).json({ error: "Database count error" });
    }

    const total = countResults[0].total;
    const totalPages = Math.ceil(total / limit);

    db.query(dataQuery, [searchTerm, parseInt(limit), offset], (dataErr, results) => {
      if (dataErr) {
        console.error("Data Query Error:", dataErr);
        return res.status(500).json({ error: "Database data error" });
      }

      return res.status(200).json({
        data: results,
        totalPages,
      });
    });
  });
});


app.post('/api/register', (req, res) => {
  const { name, userID, email, mobile, password } = req.body;

  if (!name || !userID || !email || !password) {
    return res.status(400).json({ message: 'Missing required fields.' });
  }

  const checkQuery = 'SELECT * FROM UserAccounts WHERE email = ? OR user_id = ?';

  db.query(checkQuery, [email, userID], (err, results) => {
    if (err) {
      console.error('Database error:', err);
      return res.status(500).json({ message: 'Internal server error.' });
    }

    if (results.length > 0) {
      return res.status(409).json({ message: 'Email or User ID already registered.' });
    }

    bcrypt.hash(password, 10, (hashErr, hashedPassword) => {
      if (hashErr) {
        console.error('Hashing error:', hashErr);
        return res.status(500).json({ message: 'Error encrypting password.' });
      }

      const insertQuery = `
        INSERT INTO UserAccounts (name, user_id, email, password_hash, mobile_number)
        VALUES (?, ?, ?, ?, ?)
      `;

      db.query(
        insertQuery,
        [name, userID, email, hashedPassword, mobile || null],
        (insertErr) => {
          if (insertErr) {
            console.error('Insert error:', insertErr);
            return res.status(500).json({ message: 'Internal server error.' });
          }

          return res.status(201).json({ message: 'User registered successfully.' });
        }
      );
    });
  });
});


app.post('/api/login', (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ message: 'Missing email or password.' });
  }

  const query = 'SELECT * FROM UserAccounts WHERE email = ? LIMIT 1';

  db.query(query, [email], async (err, results) => {
    if (err) {
      console.error('Login error:', err);
      return res.status(500).json({ message: 'Database error.' });
    }

    if (results.length === 0) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const user = results[0];
    const match = await bcrypt.compare(password, user.password_hash);

    if (!match) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    return res.status(200).json({ message: 'Login successful', userId: user.user_id });
  });
});


app.post('/api/change-password', async (req, res) => {
  const { email, oldPassword, newPassword } = req.body;

  if (!email || !oldPassword || !newPassword) {
    return res.status(400).json({ message: 'Missing required fields.' });
  }

  try {
    const selectQuery = 'SELECT password_hash FROM UserAccounts WHERE email = ? LIMIT 1';
    db.query(selectQuery, [email], async (err, results) => {
      if (err) {
        console.error('Error fetching user:', err);
        return res.status(500).json({ message: 'Internal server error.' });
      }

      if (results.length === 0) {
        return res.status(404).json({ message: 'User not found.' });
      }

      const existingHash = results[0].password_hash;
      const isMatch = await bcrypt.compare(oldPassword, existingHash);

      if (!isMatch) {
        return res.status(401).json({ message: 'Old password is incorrect.' });
      }

      try {
        const newHashedPassword = await bcrypt.hash(newPassword, 10);
        const updateQuery = 'UPDATE UserAccounts SET password_hash = ? WHERE email = ?';

        db.query(updateQuery, [newHashedPassword, email], (updateErr) => {
          if (updateErr) {
            console.error('Error updating password:', updateErr);
            return res.status(500).json({ message: 'Failed to update password.' });
          }

          return res.status(200).json({ message: 'Password changed successfully.' });
        });
      } catch (hashErr) {
        console.error('Error hashing new password:', hashErr);
        return res.status(500).json({ message: 'Error processing password.' });
      }
    });
  } catch (error) {
    console.error('Unexpected error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
});

app.post('/api/update-mobile', (req, res) => {
  const { email, user_id, mobile_number } = req.body;

  if (!mobile_number || (!email && !user_id)) {
    return res.status(400).json({ message: 'Missing required fields.' });
  }

  // Normalize and validate
  const normalized = normalizeToE164(mobile_number);
  const E164_REGEX = /^\+[1-9]\d{7,14}$/;
  if (!E164_REGEX.test(normalized)) {
    return res.status(400).json({
      message: 'Invalid mobile number format. Use +447900123456 format.',
    });
  }

  const whereClause = email ? 'email = ?' : 'user_id = ?';
  const whereValue = email || user_id;

  // Check if user exists
  const selectQuery = `SELECT * FROM UserAccounts WHERE ${whereClause} LIMIT 1`;
  db.query(selectQuery, [whereValue], (err, results) => {
    if (err) {
      console.error('Error fetching user:', err);
      return res.status(500).json({ message: 'Internal server error.' });
    }

    if (results.length === 0) {
      return res.status(404).json({ message: 'User not found.' });
    }

    // Update mobile number
    const updateQuery = `UPDATE UserAccounts SET mobile_number = ? WHERE ${whereClause}`;
    db.query(updateQuery, [normalized, whereValue], (updateErr) => {
      if (updateErr) {
        console.error('Error updating mobile number:', updateErr);
        return res.status(500).json({ message: 'Failed to update mobile number.' });
      }

      return res.status(200).json({
        message: 'Mobile number updated successfully.',
        mobile_number: normalized
      });
    });
  });
});

// Helper function
function normalizeToE164(input) {
  let cleaned = String(input).trim().replace(/[()\s.-]/g, '');
  if (cleaned.startsWith('+')) {
    cleaned = '+' + cleaned.slice(1).replace(/\D/g, '');
  } else if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2).replace(/\D/g, '');
  } else {
    cleaned = '+' + cleaned.replace(/\D/g, '');
  }
  return cleaned;
}



app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;

  if (!email) return res.status(400).json({ message: 'Email is required.' });

  // Step 1: Check if user exists
  const selectQuery = 'SELECT * FROM UserAccounts WHERE email = ? LIMIT 1';
  db.query(selectQuery, [email], async (err, results) => {
    if (err) {
      console.error('DB error:', err);
      return res.status(500).json({ message: 'Server error.' });
    }

    if (results.length === 0) {
      return res.status(404).json({ message: 'No account found with this email.' });
    }

    // Step 2: Generate random 8-character password
    const tempPassword = crypto.randomBytes(4).toString('hex'); // e.g., 'f4a1b2c3'

    // Step 3: Hash it
    const hashedPassword = await bcrypt.hash(tempPassword, 10);

    // Step 4: Update password in DB
    const updateQuery = 'UPDATE UserAccounts SET password_hash = ? WHERE email = ?';
    db.query(updateQuery, [hashedPassword, email], async (updateErr) => {
      if (updateErr) {
        console.error('Update error:', updateErr);
        return res.status(500).json({ message: 'Failed to update password.' });
      }

      // Step 5: Send email using nodemailer
      try {
        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: {
            user: GMAIL_USER,
            pass: GMAIL_PASS,
          },
        });

        await transporter.sendMail({
          from: '"Blandford Bloodstock" <your_email@gmail.com>',
          to: email,
          subject: 'Your Temporary Password',
          text: `Your temporary password is: ${tempPassword}\n\nPlease log in and change it immediately.`,
        });

        return res.status(200).json({ message: 'Temporary password sent to your email.' });
      } catch (mailErr) {
        console.error('Email error:', mailErr);
        return res.status(500).json({ message: 'Password updated, but failed to send email.' });
      }
    });
  });
});


app.get('/api/reviewed_results', (req, res) => {
  const user_id = req.query.user_id;

  if (!user_id) {
    return res.status(400).json({ error: "Missing user_id parameter" });
  }

  const query = `
    SELECT horse_name, race_title, race_date
    FROM reviewed_results
    WHERE user_id = ?
  `;

  db.query(query, [user_id], (err, results) => {
    if (err) {
      console.error("Error fetching reviewed results:", err);
      return res.status(500).json({ error: "Database error" });
    }

    // ✅ Format race_date as plain YYYY-MM-DD string (no timezones)
    const formattedResults = results.map(r => ({
      ...r,
      race_date: new Date(r.race_date).toISOString().split("T")[0],
    }));

    res.status(200).json({ data: formattedResults });
  });
});

app.post('/api/reviewed_results', (req, res) => {
  const { user_id, horse_name, race_title, race_date } = req.body;

  if (!user_id || !horse_name || !race_title || !race_date) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  // ✅ Trust frontend to send YYYY-MM-DD
  const cleanDate = race_date;

  const query = `
    INSERT IGNORE INTO reviewed_results (user_id, horse_name, race_title, race_date)
    VALUES (?, ?, ?, ?)
  `;

  db.query(query, [user_id, horse_name, race_title, cleanDate], (err, result) => {
    if (err) {
      console.error("Error inserting reviewed result:", err);
      return res.status(500).json({ error: "Database error" });
    }

    res.status(201).json({ message: "Result marked as reviewed." });
  });
});


// ============================================================
// REVIEW CONDITIONS + REVIEW RULE PREFERENCES BACKEND
//
// Drop this into the backend AFTER `app` and `db` are created.
//
// Assumptions:
//   - `app` is your Express app
//   - `db` is your existing MySQL connection/pool
//   - express.json() is already enabled in the main backend
//
// Endpoints:
//
// GET    /api/review_conditions?user_id=Tom
// POST   /api/review_conditions
// GET    /api/review_conditions/:id?user_id=Tom
// PUT    /api/review_conditions/:id
// DELETE /api/review_conditions/:id?user_id=Tom
//
// GET    /api/review_rule_preferences?user_id=Tom
// PUT    /api/review_rule_preferences
//
// ============================================================


// ============================================================
// REVIEW RULE RESPONSE CACHE CONTROL
//
// Do this on the RESPONSE side only.
// Frontend does not need to send Cache-Control/Pragma request headers,
// so this does not create a CORS preflight-header problem.
// ============================================================

app.use("/api/review_conditions", (req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

app.use("/api/review_rule_preferences", (req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});


// ============================================================
// CONSTANTS
// ============================================================

const VALID_REVIEW_RULE_MODES = new Set([
  "default_only",
  "default_plus_defined",
  "defined_only",
]);


// ============================================================
// HELPERS
// ============================================================

const cleanReviewUserId = (value) =>
  String(value ?? "").trim();


const cleanConditionName = (value) =>
  String(value ?? "").trim();


const normalizeActiveValue = (value, defaultValue = 1) => {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  if (
    value === true ||
    value === 1 ||
    value === "1" ||
    String(value).toLowerCase() === "true"
  ) {
    return 1;
  }

  return 0;
};


const parseReviewRuleJson = (value) => {
  if (Buffer.isBuffer(value)) {
    value = value.toString("utf8");
  }

  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    return value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();

    if (!trimmed) {
      return {};
    }

    try {
      const parsed = JSON.parse(trimmed);

      return parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }

  return {};
};


const normalizeReviewConditionRow = (row = {}) => ({
  ...row,

  id: Number(row.id),

  userId: String(
    row.userId ??
    row.user_id ??
    ""
  ).trim(),

  is_default: Number(
    row.is_default ??
    row.isDefault ??
    0
  ),

  active: Number(
    row.active ??
    1
  ),

  rule_json: parseReviewRuleJson(
    row.rule_json ??
    row.ruleJson
  ),
});


const validateRuleJson = (ruleJson) => {
  if (
    !ruleJson ||
    typeof ruleJson !== "object" ||
    Array.isArray(ruleJson)
  ) {
    return "rule_json must be a JSON object";
  }

  const hasAll = Array.isArray(ruleJson.all);
  const hasAny = Array.isArray(ruleJson.any);
  const hasNot =
    ruleJson.not &&
    typeof ruleJson.not === "object";

  if (!hasAll && !hasAny && !hasNot) {
    return "rule_json must contain all, any, or not";
  }

  if (hasAll && ruleJson.all.length === 0) {
    return "rule_json.all cannot be empty";
  }

  if (hasAny && ruleJson.any.length === 0) {
    return "rule_json.any cannot be empty";
  }

  return null;
};


const getRuleJsonFromBody = (body = {}) => {
  let ruleJson =
    body.rule_json ??
    body.ruleJson;

  if (typeof ruleJson === "string") {
    try {
      ruleJson = JSON.parse(ruleJson);
    } catch {
      return {
        error: "rule_json must be valid JSON",
        value: null,
      };
    }
  }

  const validationError =
    validateRuleJson(ruleJson);

  if (validationError) {
    return {
      error: validationError,
      value: null,
    };
  }

  return {
    error: null,
    value: ruleJson,
  };
};


// ============================================================
// ENSURE REQUIRED TABLE EXISTS
// ============================================================

const ensureReviewRulePreferencesTable = () => {
  const sql = `
    CREATE TABLE IF NOT EXISTS review_rule_preferences (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,

      userId VARCHAR(255) NOT NULL,

      mode ENUM(
        'default_only',
        'default_plus_defined',
        'defined_only'
      ) NOT NULL DEFAULT 'default_plus_defined',

      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                 ON UPDATE CURRENT_TIMESTAMP,

      UNIQUE KEY uq_review_rule_preferences_user (userId),

      INDEX idx_review_rule_preferences_user (userId)
    )
  `;

  db.query(sql, (err) => {
    if (err) {
      console.error(
        "❌ Failed to ensure review_rule_preferences table:",
        err
      );
      return;
    }

    console.log(
      "✅ review_rule_preferences table ready"
    );
  });
};


// Run once when backend starts.
ensureReviewRulePreferencesTable();



// Prevent browser / proxy caching of dynamic review rules
app.use("/api/review_conditions", (req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

app.use("/api/review_rule_preferences", (req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

// ============================================================
// GET REVIEW CONDITIONS
//
// Returns:
// - all default rules
// - all rules belonging to current user
//
// Inactive personal rules are included so they can still be
// managed from the frontend.
// ============================================================

app.get(
  "/api/review_conditions",
  (req, res) => {

    // These rule definitions are user-specific and can change at any time.
    // Never allow the browser / proxy to serve a stale copy.
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate"
    );
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    const userId =
      cleanReviewUserId(
        req.query.user_id ??
        req.query.userId
      );

    if (!userId) {
      return res.status(400).json({
        error: "Missing user_id parameter",
      });
    }

    /*
      IMPORTANT:

      This endpoint is the authoritative source for the Manage Rules UI.

      It must return:
        1) all shared default rules
        2) every personal rule owned by the requesting user

      Example for Tom:
        Condition1 / default
        Condition2 / default
        Condition3 / default
        Tom's own custom rules

      Rules owned by other users must NOT be returned.
    */

    const sql = `
      SELECT
        id,
        condition_name,
        userId,
        is_default,
        active,
        description,
        rule_json,
        created_at,
        updated_at

      FROM review_conditions

      WHERE
        is_default = 1
        OR TRIM(LOWER(CAST(userId AS CHAR))) =
           TRIM(LOWER(CAST(? AS CHAR)))

      ORDER BY
        is_default DESC,
        id ASC
    `;

    db.query(
      sql,
      [userId],
      (err, rows) => {

        if (err) {
          console.error(
            "❌ GET /api/review_conditions failed:",
            {
              requestedUser: userId,
              error: err,
            }
          );

          return res.status(500).json({
            error: "Failed to fetch review conditions",
            details: err.message,
          });
        }

        const data =
          (rows || []).map(
            normalizeReviewConditionRow
          );

        const debugRows = data.map((row) => ({
          id: row.id,
          name: row.condition_name,
          userId: row.userId,
          is_default: row.is_default,
          active: row.active,
        }));

        console.log(
          `[review_conditions] requested user: ${userId}`
        );

        console.log(
          `[review_conditions] returned ${data.length} rows:`,
          debugRows
        );

        return res.status(200).json({
          data,
        });
      }
    );
  }
);



// ============================================================
// GET REVIEW CONDITIONS FOR MANAGEMENT
//
// Returns:
//   - all shared default rules
//   - all personal rules owned by :userId
//
// Used by the frontend "Manage Rules" panel.
// ============================================================

app.get("/api/review_conditions/manage/:userId", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  const userId = String(
    decodeURIComponent(req.params.userId || "")
  ).trim();

  if (!userId) {
    return res.status(400).json({
      error: "Missing userId parameter",
    });
  }

  const sql = `
    SELECT
      id,
      condition_name,
      userId,
      is_default,
      active,
      description,
      rule_json,
      created_at,
      updated_at
    FROM review_conditions
    WHERE
      is_default = 1
      OR LOWER(TRIM(userId)) = LOWER(TRIM(?))
    ORDER BY
      is_default DESC,
      id ASC
  `;

  db.query(sql, [userId], (err, rows) => {
    if (err) {
      console.error(
        "GET /api/review_conditions/manage/:userId failed:",
        err
      );

      return res.status(500).json({
        error: "Failed to fetch review conditions",
        details: err.message,
      });
    }

    const data = (rows || []).map(normalizeReviewConditionRow);

    console.log(
      `[review_conditions/manage] user=${userId}; ` +
      `count=${data.length}; ` +
      `ids=${data.map((row) => row.id).join(",")}`
    );

    return res.status(200).json({
      data,
    });
  });
});


// ============================================================
// GET ONE REVIEW CONDITION
// ============================================================

app.get(
  "/api/review_conditions/:id",
  (req, res) => {

    const id =
      Number(req.params.id);

    const userId =
      cleanReviewUserId(
        req.query.user_id ??
        req.query.userId
      );


    if (
      !Number.isInteger(id) ||
      id <= 0
    ) {
      return res.status(400).json({
        error:
          "Invalid review condition id",
      });
    }


    if (!userId) {
      return res.status(400).json({
        error:
          "Missing user_id parameter",
      });
    }


    const sql = `
      SELECT
        id,
        condition_name,
        userId,
        is_default,
        active,
        description,
        rule_json,
        created_at,
        updated_at

      FROM review_conditions

      WHERE
        id = ?

        AND (
          is_default = 1

          OR LOWER(TRIM(userId))
             = LOWER(TRIM(?))
        )

      LIMIT 1
    `;


    db.query(
      sql,
      [id, userId],
      (err, rows) => {

        if (err) {
          console.error(
            "❌ GET review condition:",
            err
          );

          return res.status(500).json({
            error:
              "Database error",

            details:
              err.message,
          });
        }


        if (
          !rows ||
          rows.length === 0
        ) {
          return res.status(404).json({
            error:
              "Review condition not found",
          });
        }


        return res.json({
          data:
            normalizeReviewConditionRow(
              rows[0]
            ),
        });
      }
    );
  }
);


// ============================================================
// CREATE / UPSERT USER REVIEW CONDITION
//
// If the same user already owns a rule with the same name,
// update that existing rule instead of returning HTTP 409.
// ============================================================

app.post(
  "/api/review_conditions",
  (req, res) => {

    const userId =
      cleanReviewUserId(
        req.body.user_id ??
        req.body.userId
      );


    const conditionName =
      cleanConditionName(
        req.body.condition_name ??
        req.body.conditionName
      );


    const description =
      String(
        req.body.description ??
        ""
      ).trim();


    const active =
      normalizeActiveValue(
        req.body.active,
        1
      );


    if (!userId) {
      return res.status(400).json({
        error:
          "Missing user_id",
      });
    }


    if (!conditionName) {
      return res.status(400).json({
        error:
          "condition_name is required",
      });
    }


    if (
      conditionName.length > 255
    ) {
      return res.status(400).json({
        error:
          "condition_name cannot exceed 255 characters",
      });
    }


    const parsedRule =
      getRuleJsonFromBody(
        req.body
      );


    if (parsedRule.error) {
      return res.status(400).json({
        error:
          parsedRule.error,
      });
    }


    const ruleJson =
      parsedRule.value;


    const existingSql = `
      SELECT
        id

      FROM review_conditions

      WHERE
        LOWER(TRIM(userId))
          = LOWER(TRIM(?))

        AND LOWER(TRIM(condition_name))
          = LOWER(TRIM(?))

        AND is_default = 0

      LIMIT 1
    `;


    db.query(
      existingSql,
      [
        userId,
        conditionName,
      ],
      (
        existingErr,
        existingRows
      ) => {

        if (existingErr) {
          console.error(
            "❌ Error checking existing review condition:",
            existingErr
          );

          return res.status(500).json({
            error:
              "Database error",

            details:
              existingErr.message,
          });
        }


        // ----------------------------------------------------
        // Existing personal rule with same name:
        // update it.
        // ----------------------------------------------------

        if (
          existingRows &&
          existingRows.length > 0
        ) {

          const existingId =
            Number(
              existingRows[0].id
            );


          const updateSql = `
            UPDATE review_conditions

            SET
              condition_name = ?,
              userId = ?,
              is_default = 0,
              active = ?,
              description = ?,
              rule_json = ?,
              updated_at =
                CURRENT_TIMESTAMP

            WHERE
              id = ?

              AND is_default = 0
          `;


          return db.query(
            updateSql,
            [
              conditionName,
              userId,
              active,
              description,
              JSON.stringify(
                ruleJson
              ),
              existingId,
            ],
            (
              updateErr
            ) => {

              if (updateErr) {
                console.error(
                  "❌ Failed to update existing review rule:",
                  updateErr
                );

                return res.status(500).json({
                  error:
                    "Failed to update existing review rule",

                  details:
                    updateErr.message,
                });
              }


              return res.status(200).json({
                message:
                  "Existing review condition updated",

                already_existed:
                  true,

                data: {
                  id:
                    existingId,

                  condition_name:
                    conditionName,

                  userId,

                  is_default:
                    0,

                  active,

                  description,

                  rule_json:
                    ruleJson,
                },
              });
            }
          );
        }


        // ----------------------------------------------------
        // New personal rule.
        // ----------------------------------------------------

        const insertSql = `
          INSERT INTO review_conditions
          (
            condition_name,
            userId,
            is_default,
            active,
            description,
            rule_json
          )

          VALUES
          (
            ?,
            ?,
            0,
            ?,
            ?,
            ?
          )
        `;


        db.query(
          insertSql,
          [
            conditionName,
            userId,
            active,
            description,
            JSON.stringify(
              ruleJson
            ),
          ],
          (
            insertErr,
            result
          ) => {

            if (insertErr) {
              console.error(
                "❌ Failed to create review condition:",
                insertErr
              );

              return res.status(500).json({
                error:
                  "Failed to create review condition",

                details:
                  insertErr.message,
              });
            }


            const insertedId =
              Number(
                result.insertId
              );


            return res.status(201).json({
              message:
                "Review condition created",

              already_existed:
                false,

              data: {
                id:
                  insertedId,

                condition_name:
                  conditionName,

                userId,

                is_default:
                  0,

                active,

                description,

                rule_json:
                  ruleJson,
              },
            });
          }
        );
      }
    );
  }
);


// ============================================================
// UPDATE EXISTING PERSONAL REVIEW CONDITION
//
// This is the route the frontend uses when clicking Edit.
// It persists the edit to SQL.
// ============================================================

app.put(
  "/api/review_conditions/:id",
  (req, res) => {

    const id =
      Number(
        req.params.id
      );


    const userId =
      cleanReviewUserId(
        req.body.user_id ??
        req.body.userId
      );


    const conditionName =
      cleanConditionName(
        req.body.condition_name ??
        req.body.conditionName
      );


    const description =
      String(
        req.body.description ??
        ""
      ).trim();


    const active =
      normalizeActiveValue(
        req.body.active,
        1
      );


    if (
      !Number.isInteger(id) ||
      id <= 0
    ) {
      return res.status(400).json({
        error:
          "Invalid review condition id",
      });
    }


    if (!userId) {
      return res.status(400).json({
        error:
          "Missing user_id",
      });
    }


    if (!conditionName) {
      return res.status(400).json({
        error:
          "condition_name is required",
      });
    }


    if (
      conditionName.length > 255
    ) {
      return res.status(400).json({
        error:
          "condition_name cannot exceed 255 characters",
      });
    }


    const parsedRule =
      getRuleJsonFromBody(
        req.body
      );


    if (parsedRule.error) {
      return res.status(400).json({
        error:
          parsedRule.error,
      });
    }


    const ruleJson =
      parsedRule.value;


    const ownershipSql = `
      SELECT
        id,
        userId,
        is_default

      FROM review_conditions

      WHERE
        id = ?

      LIMIT 1
    `;


    db.query(
      ownershipSql,
      [id],
      (
        ownershipErr,
        rows
      ) => {

        if (ownershipErr) {
          console.error(
            "❌ Error checking rule ownership:",
            ownershipErr
          );

          return res.status(500).json({
            error:
              "Database error",

            details:
              ownershipErr.message,
          });
        }


        if (
          !rows ||
          rows.length === 0
        ) {
          return res.status(404).json({
            error:
              "Review rule not found",
          });
        }


        const existing =
          rows[0];


        if (
          Number(
            existing.is_default
          ) === 1
        ) {
          return res.status(403).json({
            error:
              "Default review rules cannot be edited",
          });
        }


        if (
          cleanReviewUserId(
            existing.userId
          ).toLowerCase()
          !==
          userId.toLowerCase()
        ) {
          return res.status(403).json({
            error:
              "You cannot edit another user's review rule",
          });
        }


        const duplicateSql = `
          SELECT id

          FROM review_conditions

          WHERE
            LOWER(TRIM(userId))
              = LOWER(TRIM(?))

            AND LOWER(TRIM(condition_name))
              = LOWER(TRIM(?))

            AND is_default = 0

            AND id <> ?

          LIMIT 1
        `;


        db.query(
          duplicateSql,
          [
            userId,
            conditionName,
            id,
          ],
          (
            duplicateErr,
            duplicateRows
          ) => {

            if (duplicateErr) {
              console.error(
                "❌ Error checking duplicate review rule name:",
                duplicateErr
              );

              return res.status(500).json({
                error:
                  "Database error",

                details:
                  duplicateErr.message,
              });
            }


            if (
              duplicateRows &&
              duplicateRows.length > 0
            ) {
              return res.status(409).json({
                error:
                  "You already have another rule with this name",
              });
            }


            const updateSql = `
              UPDATE review_conditions

              SET
                condition_name = ?,
                active = ?,
                description = ?,
                rule_json = ?,
                updated_at =
                  CURRENT_TIMESTAMP

              WHERE
                id = ?

                AND LOWER(TRIM(userId))
                  = LOWER(TRIM(?))

                AND is_default = 0
            `;


            db.query(
              updateSql,
              [
                conditionName,
                active,
                description,
                JSON.stringify(
                  ruleJson
                ),
                id,
                userId,
              ],
              (
                updateErr,
                updateResult
              ) => {

                if (updateErr) {
                  console.error(
                    "❌ PUT /api/review_conditions/:id:",
                    updateErr
                  );

                  return res.status(500).json({
                    error:
                      "Failed to update review rule",

                    details:
                      updateErr.message,
                  });
                }


                if (
                  !updateResult ||
                  updateResult.affectedRows === 0
                ) {
                  return res.status(404).json({
                    error:
                      "Review rule was not updated",
                  });
                }


                console.log(
                  `✅ Review condition ${id} updated by ${userId}`
                );


                return res.status(200).json({
                  message:
                    "Review rule updated",

                  data: {
                    id,

                    condition_name:
                      conditionName,

                    userId,

                    is_default:
                      0,

                    active,

                    description,

                    rule_json:
                      ruleJson,
                  },
                });
              }
            );
          }
        );
      }
    );
  }
);


// ============================================================
// DELETE PERSONAL REVIEW CONDITION
// ============================================================

app.delete(
  "/api/review_conditions/:id",
  (req, res) => {

    const id =
      Number(
        req.params.id
      );


    const userId =
      cleanReviewUserId(
        req.query.user_id ??
        req.query.userId
      );


    if (
      !Number.isInteger(id) ||
      id <= 0
    ) {
      return res.status(400).json({
        error:
          "Invalid review condition id",
      });
    }


    if (!userId) {
      return res.status(400).json({
        error:
          "Missing user_id parameter",
      });
    }


    const sql = `
      DELETE FROM review_conditions

      WHERE
        id = ?

        AND LOWER(TRIM(userId))
          = LOWER(TRIM(?))

        AND is_default = 0
    `;


    db.query(
      sql,
      [
        id,
        userId,
      ],
      (
        err,
        result
      ) => {

        if (err) {
          console.error(
            "❌ DELETE /api/review_conditions/:id:",
            err
          );

          return res.status(500).json({
            error:
              "Failed to delete review rule",

            details:
              err.message,
          });
        }


        if (
          !result ||
          result.affectedRows === 0
        ) {
          return res.status(404).json({
            error:
              "Review rule not found, is a default rule, or belongs to another user",
          });
        }


        console.log(
          `✅ Review condition ${id} deleted by ${userId}`
        );


        return res.status(200).json({
          message:
            "Review rule deleted",

          id,
        });
      }
    );
  }
);


// ============================================================
// GET REVIEW RULE PREFERENCE
//
// If no row exists yet, return the default:
// default_plus_defined
// ============================================================

app.get(
  "/api/review_rule_preferences",
  (req, res) => {

    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate"
    );
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    const userId =
      cleanReviewUserId(
        req.query.user_id ??
        req.query.userId
      );


    if (!userId) {
      return res.status(400).json({
        error:
          "Missing user_id parameter",
      });
    }


    const sql = `
      SELECT
        id,
        userId,
        mode,
        created_at,
        updated_at

      FROM review_rule_preferences

      WHERE
        LOWER(TRIM(userId))
          = LOWER(TRIM(?))

      LIMIT 1
    `;


    db.query(
      sql,
      [userId],
      (
        err,
        rows
      ) => {

        if (err) {
          console.error(
            "❌ GET /api/review_rule_preferences:",
            err
          );

          return res.status(500).json({
            error:
              "Failed to load review rule preference",

            details:
              err.message,
          });
        }


        if (
          !rows ||
          rows.length === 0
        ) {
          return res.status(200).json({
            data: {
              userId,

              mode:
                "default_plus_defined",
            },
          });
        }


        const row =
          rows[0];


        const mode =
          VALID_REVIEW_RULE_MODES.has(
            String(
              row.mode || ""
            ).trim()
          )
            ? String(
                row.mode
              ).trim()
            : "default_plus_defined";


        return res.status(200).json({
          data: {
            ...row,

            userId:
              cleanReviewUserId(
                row.userId
              ),

            mode,
          },
        });
      }
    );
  }
);


// ============================================================
// SAVE REVIEW RULE PREFERENCE
//
// Request:
// {
//   "user_id": "Tom",
//   "mode": "default_plus_defined"
// }
// ============================================================

app.put(
  "/api/review_rule_preferences",
  (req, res) => {

    const userId =
      cleanReviewUserId(
        req.body.user_id ??
        req.body.userId
      );


    const mode =
      String(
        req.body.mode ??
        ""
      ).trim();


    if (!userId) {
      return res.status(400).json({
        error:
          "Missing user_id",
      });
    }


    if (
      !VALID_REVIEW_RULE_MODES.has(
        mode
      )
    ) {
      return res.status(400).json({
        error:
          "Invalid review rule mode",

        valid_modes: [
          "default_only",
          "default_plus_defined",
          "defined_only",
        ],
      });
    }


    const findSql = `
      SELECT id

      FROM review_rule_preferences

      WHERE
        LOWER(TRIM(userId))
          = LOWER(TRIM(?))

      LIMIT 1
    `;


    db.query(
      findSql,
      [userId],
      (
        findErr,
        rows
      ) => {

        if (findErr) {
          console.error(
            "❌ Failed to find review rule preference:",
            findErr
          );

          return res.status(500).json({
            error:
              "Failed to save review rule preference",

            details:
              findErr.message,
          });
        }


        // Existing preference
        if (
          rows &&
          rows.length > 0
        ) {

          const id =
            Number(
              rows[0].id
            );


          const updateSql = `
            UPDATE review_rule_preferences

            SET
              userId = ?,
              mode = ?,
              updated_at =
                CURRENT_TIMESTAMP

            WHERE id = ?
          `;


          return db.query(
            updateSql,
            [
              userId,
              mode,
              id,
            ],
            (
              updateErr
            ) => {

              if (updateErr) {
                console.error(
                  "❌ Failed to update review rule preference:",
                  updateErr
                );

                return res.status(500).json({
                  error:
                    "Failed to save review rule preference",

                  details:
                    updateErr.message,
                });
              }


              console.log(
                `✅ Review rule mode updated: ${userId} -> ${mode}`
              );


              return res.status(200).json({
                message:
                  "Review rule preference saved",

                data: {
                  id,
                  userId,
                  mode,
                },
              });
            }
          );
        }


        // New preference
        const insertSql = `
          INSERT INTO review_rule_preferences
          (
            userId,
            mode
          )

          VALUES
          (
            ?,
            ?
          )
        `;


        db.query(
          insertSql,
          [
            userId,
            mode,
          ],
          (
            insertErr,
            result
          ) => {

            if (insertErr) {
              console.error(
                "❌ Failed to insert review rule preference:",
                insertErr
              );

              return res.status(500).json({
                error:
                  "Failed to save review rule preference",

                details:
                  insertErr.message,
              });
            }


            const id =
              Number(
                result.insertId
              );


            console.log(
              `✅ Review rule mode created: ${userId} -> ${mode}`
            );


            return res.status(200).json({
              message:
                "Review rule preference saved",

              data: {
                id,
                userId,
                mode,
              },
            });
          }
        );
      }
    );
  }
);


// ============================================================
// HEALTH CHECK
//
// Test:
// https://horseracesbackend-production.up.railway.app/api/review_rules_health
// ============================================================

app.get(
  "/api/review_rules_health",
  (req, res) => {

    return res.status(200).json({
      ok: true,

      endpoints: {
        review_conditions: true,
        review_condition_update: true,
        review_condition_delete: true,
        review_rule_preferences_get: true,
        review_rule_preferences_put: true,
      },

      valid_modes: [
        "default_only",
        "default_plus_defined",
        "defined_only",
      ],
    });
  }
);


app.post('/api/race_watchlist', (req, res) => {
  const {
    user_id,
    race_title,
    race_date,
    race_time,
    source_table,
    track = null,        // NEW
    notify = false,
    bookmark = false,
    notes = ''
  } = req.body;

  // (optional) basic required fields check
  if (!user_id || !race_title || !race_date || !race_time || !source_table) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const sql = `
    INSERT INTO race_watchlist
      (user_id, race_title, race_date, race_time, track, source_table, notify, bookmark, notes)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  db.query(
    sql,
    [user_id, race_title, race_date, race_time, track, source_table, notify, bookmark, notes],
    (err, result) => {
      if (err) {
        console.error('Error inserting race_watchlist entry:', err);
        return res.status(500).json({ error: 'Database insert failed' });
      }
      res.status(201).json({ message: 'Watchlist entry added', id: result.insertId });
    }
  );
});

/**
 * The racecard's own facts for watch-list items (watchlist/racecardFacts.mjs).
 *
 * The Daily Watch List is laid out in the Dashboard's entries table, which
 * prints a runner's distance, official rating and declaration, and a race's
 * distance and class. The watch-list tables never stored them, so they are
 * read off RacesAndEntries as the list is asked for. That table is a few
 * thousand rows, so either read is a quick scan. If the read fails, the list
 * goes out as it is stored.
 */
const loadRacecardFacts = () => import("./watchlist/racecardFacts.mjs");

/**
 * Send watch-list rows with the racecard's facts attached: `pick` names what
 * to look up (the horses, or the courses), `sql` reads those racecard rows,
 * and `attach` matches them to the items. Any failure sends the rows as stored.
 */
const sendWithRacecardFacts = async (res, rows, { pick, sql, attach }) => {
  const asStored = (e) => {
    console.error("Racecard facts for the watch list:", e.message);
    res.json(rows);
  };
  let facts;
  try {
    facts = await loadRacecardFacts();
  } catch (e) {
    return asStored(e);
  }
  const keys = facts[pick](rows);
  if (!keys.length) return res.json(rows);
  db.query(sql, [keys], (err, cards) => {
    if (err) return asStored(err);
    try {
      res.json(facts[attach](rows, cards));
    } catch (e) {
      asStored(e);
    }
  });
};

// GET: Fetch all races for a user
app.get('/api/race_watchlist/:userId', (req, res) => {
  const userId = req.params.userId;

  const sql = `
    SELECT * FROM race_watchlist WHERE user_id = ? ORDER BY race_date ASC
  `;

  db.query(sql, [userId], (err, results) => {
    if (err) {
      console.error('Error fetching race_watchlist:', err);
      return res.status(500).json({ error: 'Database query failed' });
    }
    // each race's distance and racecard title
    sendWithRacecardFacts(res, results, {
      pick: "raceTracks",
      sql: "SELECT DISTINCT `RaceTitle`, `RaceTime`, `FixtureTrack`, `FixtureDate`, `Distance` FROM RacesAndEntries WHERE UPPER(TRIM(`FixtureTrack`)) IN (?)",
      attach: "attachRaceFacts",
    });
  });
});

// PATCH: Mark a race as done
app.patch('/api/race_watchlist/:id/done', (req, res) => {
  const watchlistId = req.params.id;

  const sql = `
    UPDATE race_watchlist SET done = TRUE WHERE id = ?
  `;

  db.query(sql, [watchlistId], (err, result) => {
    if (err) {
      console.error('Error updating watchlist item:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Watchlist item not found' });
    }

    res.json({ message: 'Watchlist item marked as done' });
  });
});

// PATCH: Toggle email notification
app.patch('/api/race_watchlist/:id/notify', (req, res) => {
  const watchlistId = req.params.id;
  const { notify } = req.body;

  const sql = `
    UPDATE race_watchlist SET notify = ? WHERE id = ?
  `;

  db.query(sql, [notify, watchlistId], (err, result) => {
    if (err) {
      console.error('Error updating notify field:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Watchlist item not found' });
    }

    res.json({ message: `Notification ${notify ? 'enabled' : 'disabled'}` });
  });
});


// DELETE: Unwatch/remove a race from watchlist by ID
app.delete('/api/race_watchlist/:id', (req, res) => {
  const watchlistId = req.params.id;

  const sql = `
    DELETE FROM race_watchlist
    WHERE id = ?
  `;

  db.query(sql, [watchlistId], (err, result) => {
    if (err) {
      console.error('Error deleting race_watchlist item:', err);
      return res.status(500).json({ error: 'Database delete failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Watchlist item not found' });
    }

    res.json({ message: 'Race removed from watchlist' });
  });
});

/* -------------------------------------------------
   CREATE SINGLE NOTIFICATION
------------------------------------------------- */
app.post('/api/notifications', (req, res) => {
  const {
    user_id,
    tagged_by,
    source,
    source_id,
    title,
    subtitle,
    message,
    tagged_at,
    meeting_date,
    link,
    icon,
    tagged_users,
    extra_data,
    is_read
  } = req.body;

  if (!user_id) {
    return res.status(400).json({ error: 'user_id is required' });
  }

  const sql = `
    INSERT INTO notifications (
      user_id,
      tagged_by,
      source,
      source_id,
      title,
      subtitle,
      message,
      tagged_at,
      meeting_date,
      link,
      icon,
      tagged_users,
      extra_data,
      is_read
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  const values = [
    user_id,
    tagged_by || null,
    source || null,
    source_id || null,
    title || null,
    subtitle || null,
    message || null,
    tagged_at || null,
    meeting_date || null,
    link || null,
    icon || null,
    tagged_users ? JSON.stringify(tagged_users) : null,
    extra_data ? JSON.stringify(extra_data) : null,
    is_read ? 1 : 0
  ];

  db.query(sql, values, (err, result) => {
    if (err) {
      console.error('Error inserting notification:', err);
      return res.status(500).json({ error: 'Failed to insert notification' });
    }

    res.status(201).json({
      message: 'Notification created successfully',
      id: result.insertId
    });
  });
});


/* -------------------------------------------------
   BULK INSERT NOTIFICATIONS
------------------------------------------------- */
app.post('/api/notifications/bulk', (req, res) => {
  const { notifications } = req.body;

  if (!Array.isArray(notifications) || notifications.length === 0) {
    return res.status(400).json({ error: 'notifications array is required' });
  }

  const sql = `
    INSERT INTO notifications (
      user_id,
      tagged_by,
      source,
      source_id,
      title,
      subtitle,
      message,
      tagged_at,
      meeting_date,
      link,
      icon,
      tagged_users,
      extra_data,
      is_read
    )
    VALUES ?
  `;

  const values = notifications.map((item) => [
    item.user_id,
    item.tagged_by || null,
    item.source || null,
    item.source_id || null,
    item.title || null,
    item.subtitle || null,
    item.message || null,
    item.tagged_at || null,
    item.meeting_date || null,
    item.link || null,
    item.icon || null,
    item.tagged_users ? JSON.stringify(item.tagged_users) : null,
    item.extra_data ? JSON.stringify(item.extra_data) : null,
    item.is_read ? 1 : 0
  ]);

  db.query(sql, [values], (err, result) => {
    if (err) {
      console.error('Error bulk inserting notifications:', err);
      return res.status(500).json({ error: 'Failed to bulk insert notifications' });
    }

    res.status(201).json({
      message: 'Notifications inserted successfully',
      insertedCount: result.affectedRows
    });
  });
});


/* -------------------------------------------------
   GET NOTIFICATIONS FOR A USER
   Optional query params:
   - unreadOnly=true
   - limit=50
------------------------------------------------- */
app.get('/api/notifications/:userId', (req, res) => {
  const userId = req.params.userId;
  const { unreadOnly, limit } = req.query;

  let sql = `
    SELECT *
    FROM notifications
    WHERE user_id = ?
  `;

  const params = [userId];

  if (unreadOnly === 'true') {
    sql += ` AND is_read = 0 `;
  }

  sql += ` ORDER BY COALESCE(tagged_at, created_at) DESC `;

  if (limit) {
    sql += ` LIMIT ? `;
    params.push(Number(limit));
  }

  db.query(sql, params, (err, results) => {
    if (err) {
      console.error('Error fetching notifications:', err);
      return res.status(500).json({ error: 'Failed to fetch notifications' });
    }

    const parsedResults = results.map((row) => ({
      ...row,
      tagged_users:
        typeof row.tagged_users === 'string'
          ? safeJsonParse(row.tagged_users, [])
          : row.tagged_users || [],
      extra_data:
        typeof row.extra_data === 'string'
          ? safeJsonParse(row.extra_data, {})
          : row.extra_data || {}
    }));

    res.json({
      data: parsedResults,
      count: parsedResults.length
    });
  });
});


/* -------------------------------------------------
   GET UNREAD COUNT FOR A USER
------------------------------------------------- */
app.get('/api/notifications/:userId/unread-count', (req, res) => {
  const userId = req.params.userId;

  const sql = `
    SELECT COUNT(*) AS unreadCount
    FROM notifications
    WHERE user_id = ? AND is_read = 0
  `;

  db.query(sql, [userId], (err, results) => {
    if (err) {
      console.error('Error fetching unread count:', err);
      return res.status(500).json({ error: 'Failed to fetch unread count' });
    }

    res.json({
      user_id: userId,
      unreadCount: results[0]?.unreadCount || 0
    });
  });
});


/* -------------------------------------------------
   MARK SINGLE NOTIFICATION AS READ
------------------------------------------------- */
app.patch('/api/notifications/:id/read', (req, res) => {
  const notificationId = req.params.id;

  const sql = `
    UPDATE notifications
    SET is_read = 1
    WHERE id = ?
  `;

  db.query(sql, [notificationId], (err, result) => {
    if (err) {
      console.error('Error marking notification as read:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    res.json({ message: 'Notification marked as read' });
  });
});


/* -------------------------------------------------
   MARK SINGLE NOTIFICATION AS UNREAD
------------------------------------------------- */
app.patch('/api/notifications/:id/unread', (req, res) => {
  const notificationId = req.params.id;

  const sql = `
    UPDATE notifications
    SET is_read = 0
    WHERE id = ?
  `;

  db.query(sql, [notificationId], (err, result) => {
    if (err) {
      console.error('Error marking notification as unread:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    res.json({ message: 'Notification marked as unread' });
  });
});


/* -------------------------------------------------
   MARK ALL USER NOTIFICATIONS AS READ
------------------------------------------------- */
app.patch('/api/notifications/user/:userId/read-all', (req, res) => {
  const userId = req.params.userId;

  const sql = `
    UPDATE notifications
    SET is_read = 1
    WHERE user_id = ? AND is_read = 0
  `;

  db.query(sql, [userId], (err, result) => {
    if (err) {
      console.error('Error marking all notifications as read:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    res.json({
      message: 'All notifications marked as read',
      updatedRows: result.affectedRows
    });
  });
});


/* -------------------------------------------------
   DELETE ONE NOTIFICATION
------------------------------------------------- */
app.delete('/api/notifications/:id', (req, res) => {
  const notificationId = req.params.id;

  const sql = `
    DELETE FROM notifications
    WHERE id = ?
  `;

  db.query(sql, [notificationId], (err, result) => {
    if (err) {
      console.error('Error deleting notification:', err);
      return res.status(500).json({ error: 'Database delete failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    res.json({ message: 'Notification deleted successfully' });
  });
});


/* -------------------------------------------------
   OPTIONAL: AVOID DUPLICATE INSERTS
   This checks same user/source/source_id/message/tagged_at
------------------------------------------------- */
app.post('/api/notifications/upsert', (req, res) => {
  const {
    user_id,
    tagged_by,
    source,
    source_id,
    title,
    subtitle,
    message,
    tagged_at,
    meeting_date,
    link,
    icon,
    tagged_users,
    extra_data
  } = req.body;

  if (!user_id) {
    return res.status(400).json({ error: 'user_id is required' });
  }

  const checkSql = `
    SELECT id
    FROM notifications
    WHERE user_id = ?
      AND source = ?
      AND source_id = ?
      AND message = ?
      AND (
        (tagged_at IS NULL AND ? IS NULL)
        OR tagged_at = ?
      )
    LIMIT 1
  `;

  const checkValues = [
    user_id,
    source || null,
    source_id || null,
    message || null,
    tagged_at || null,
    tagged_at || null
  ];

  db.query(checkSql, checkValues, (checkErr, checkResults) => {
    if (checkErr) {
      console.error('Error checking duplicate notification:', checkErr);
      return res.status(500).json({ error: 'Duplicate check failed' });
    }

    if (checkResults.length > 0) {
      return res.json({
        message: 'Notification already exists',
        id: checkResults[0].id,
        skipped: true
      });
    }

    const insertSql = `
      INSERT INTO notifications (
        user_id,
        tagged_by,
        source,
        source_id,
        title,
        subtitle,
        message,
        tagged_at,
        meeting_date,
        link,
        icon,
        tagged_users,
        extra_data,
        is_read
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `;

    const insertValues = [
      user_id,
      tagged_by || null,
      source || null,
      source_id || null,
      title || null,
      subtitle || null,
      message || null,
      tagged_at || null,
      meeting_date || null,
      link || null,
      icon || null,
      tagged_users ? JSON.stringify(tagged_users) : null,
      extra_data ? JSON.stringify(extra_data) : null
    ];

    db.query(insertSql, insertValues, (insertErr, result) => {
      if (insertErr) {
        console.error('Error inserting notification:', insertErr);
        return res.status(500).json({ error: 'Failed to insert notification' });
      }

      res.status(201).json({
        message: 'Notification inserted successfully',
        id: result.insertId,
        skipped: false
      });
    });
  });
});


/* -------------------------------------------------
   JSON SAFE PARSER
------------------------------------------------- */
function safeJsonParse(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

// PATCH: Toggle bookmark flag
app.patch('/api/race_watchlist/:id/bookmark', (req, res) => {
  const watchlistId = req.params.id;
  const { bookmark } = req.body;

  const sql = `
    UPDATE race_watchlist SET bookmark = ? WHERE id = ?
  `;

  db.query(sql, [bookmark, watchlistId], (err, result) => {
    if (err) {
      console.error('Error updating bookmark field:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Watchlist item not found' });
    }

    res.json({ message: `Bookmark ${bookmark ? 'added' : 'removed'}` });
  });
});


// PATCH: Update notes field
app.patch('/api/race_watchlist/:id/notes', (req, res) => {
  const watchlistId = req.params.id;
  const { notes } = req.body;

  const sql = `
    UPDATE race_watchlist SET notes = ? WHERE id = ?
  `;

  db.query(sql, [notes, watchlistId], (err, result) => {
    if (err) {
      console.error('Error updating notes field:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Watchlist item not found' });
    }

    res.json({ message: 'Notes updated successfully' });
  });
});


const crypto = require("crypto");

// Must match your Python HASH_FIELDS exactly
const HASH_FIELDS = [
  "user_id",
  "section",
  "source",
  "category",
  "horseKey",
  "raceDateStr",
  "raceTime",
  "track",
  "raceTitle",
];

function makeItemHash(payload) {
  const parts = HASH_FIELDS.map((k) => {
    const v = payload?.[k];
    return v === null || v === undefined ? "" : String(v);
  });
  const key = parts.join("|");
  return crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

// ------------------------------
// POST: insert (or upsert) 1 row
// ------------------------------
app.post("/api/daily_notifications_all_users", (req, res) => {
  const p = req.body;

  // Minimal required fields for a stable hash + table constraints
  if (!p.user_id || !p.section || !p.horseKey || !p.raceDateStr || !p.raceTime || !p.track || !p.raceTitle) {
    return res.status(400).json({
      error:
        "Missing required fields. Required: user_id, section, horseKey, raceDateStr, raceTime, track, raceTitle (and category/source recommended).",
    });
  }

  const item_hash = makeItemHash(p);

  // Defaults (match your SQL defaults)
  const done = p.done ?? 0;
  const notes = p.notes ?? null;
  const bookmark = p.bookmark ?? 0;
  const notifications = p.notifications ?? 0;
  const invite = p.invite ?? null;

  // Optional: normalize raceSortTime if you want (HH:MM:SS). Otherwise allow null.
  const raceSortTime = p.raceSortTime ?? null;

  const sql = `
    INSERT INTO daily_notifications_all_users (
      user_id, section, source, windowDayDiff,
      category, categoryLabel, tag,
      horseName, horseKey, horseProfileUrl,
      raceDate, raceDateStr, raceTime, raceSortTime,
      track, raceTitle,
      TrackingType, note, noteDateTime,
      silkCode, sireName, damName, ownerFullName, trainerFullName, jockeyFullName, horseColour, horseAge, horseGender,
      positionOfficial, numberOfRunners, countryCode,
      done, notes, bookmark, notifications, invite,
      item_hash
    )
    VALUES (
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?
    )
    ON DUPLICATE KEY UPDATE
      -- keep row fresh + allow workflow edits on re-send
      updated_at = CURRENT_TIMESTAMP,
      done = VALUES(done),
      notes = VALUES(notes),
      bookmark = VALUES(bookmark),
      notifications = VALUES(notifications),
      invite = VALUES(invite),

      -- optionally update any “content” fields if they changed
      horseName = COALESCE(VALUES(horseName), horseName),
      horseProfileUrl = COALESCE(VALUES(horseProfileUrl), horseProfileUrl),
      categoryLabel = COALESCE(VALUES(categoryLabel), categoryLabel),
      tag = COALESCE(VALUES(tag), tag),
      TrackingType = COALESCE(VALUES(TrackingType), TrackingType),
      note = COALESCE(VALUES(note), note),
      noteDateTime = COALESCE(VALUES(noteDateTime), noteDateTime),
      silkCode = COALESCE(VALUES(silkCode), silkCode),
      sireName = COALESCE(VALUES(sireName), sireName),
      damName = COALESCE(VALUES(damName), damName),
      ownerFullName = COALESCE(VALUES(ownerFullName), ownerFullName),
      trainerFullName = COALESCE(VALUES(trainerFullName), trainerFullName),
      jockeyFullName = COALESCE(VALUES(jockeyFullName), jockeyFullName),
      horseColour = COALESCE(VALUES(horseColour), horseColour),
      horseAge = COALESCE(VALUES(horseAge), horseAge),
      horseGender = COALESCE(VALUES(horseGender), horseGender),
      positionOfficial = COALESCE(VALUES(positionOfficial), positionOfficial),
      numberOfRunners = COALESCE(VALUES(numberOfRunners), numberOfRunners),
      countryCode = COALESCE(VALUES(countryCode), countryCode),
      windowDayDiff = COALESCE(VALUES(windowDayDiff), windowDayDiff),
      raceDate = COALESCE(VALUES(raceDate), raceDate),
      raceSortTime = COALESCE(VALUES(raceSortTime), raceSortTime)
  `;

  const params = [
    p.user_id, p.section, p.source ?? null, p.windowDayDiff ?? null,
    p.category ?? null, p.categoryLabel ?? null, p.tag ?? null,
    p.horseName ?? null, p.horseKey, p.horseProfileUrl ?? null,
    p.raceDate ?? null, p.raceDateStr, p.raceTime, raceSortTime,
    p.track, p.raceTitle,
    p.TrackingType ?? null, p.note ?? null, p.noteDateTime ?? null,
    p.silkCode ?? null, p.sireName ?? null, p.damName ?? null, p.ownerFullName ?? null, p.trainerFullName ?? null, p.jockeyFullName ?? null,
    p.horseColour ?? null, p.horseAge ?? null, p.horseGender ?? null,
    p.positionOfficial ?? null, p.numberOfRunners ?? null, p.countryCode ?? null,
    done, notes, bookmark, notifications, invite,
    item_hash,
  ];

  db.query(sql, params, (err, result) => {
    if (err) {
      console.error("Error inserting daily_notifications_all_users:", err);
      return res.status(500).json({ error: "Database insert failed" });
    }

    // If it inserted new row, insertId will be set; if updated existing, insertId may be 0 depending on driver.
    res.status(201).json({
      message: "Notification row upserted",
      item_hash,
      affectedRows: result.affectedRows,
      insertId: result.insertId,
    });
  });
});

// ------------------------------------
// GET: fetch all notifications for user
// ------------------------------------
app.get("/api/daily_notifications_all_users/:userId", (req, res) => {
  const userId = req.params.userId;

  const sql = `
    SELECT *
    FROM daily_notifications_all_users
    WHERE user_id = ?
    ORDER BY raceDate ASC, raceSortTime ASC, id ASC
  `;

  db.query(sql, [userId], (err, results) => {
    if (err) {
      console.error("Error fetching daily_notifications_all_users:", err);
      return res.status(500).json({ error: "Database query failed" });
    }
    // each horse's distance, rating and declaration, off its racecard row
    sendWithRacecardFacts(res, results, {
      pick: "runnerNames",
      sql: "SELECT `Horse`, `Rating`, `Distance`, `Status`, `RaceTitle`, `RaceTime`, `FixtureTrack`, `FixtureDate` FROM RacesAndEntries WHERE `Horse` IN (?)",
      attach: "attachRunnerFacts",
    });
  });
});

// ----------------------
// PATCH: mark row as done
// ----------------------
app.patch("/api/daily_notifications_all_users/:id/done", (req, res) => {
  const id = req.params.id;
  const { done } = req.body; // allow true/false or 0/1

  const sql = `UPDATE daily_notifications_all_users SET done = ? WHERE id = ?`;
  db.query(sql, [done ? 1 : 0, id], (err, result) => {
    if (err) {
      console.error("Error updating done:", err);
      return res.status(500).json({ error: "Database update failed" });
    }
    if (result.affectedRows === 0) return res.status(404).json({ error: "Item not found" });
    res.json({ message: "Done updated" });
  });
});

// -----------------------------
// PATCH: toggle bookmark flag
// -----------------------------
app.patch("/api/daily_notifications_all_users/:id/bookmark", (req, res) => {
  const id = req.params.id;
  const { bookmark } = req.body;

  const sql = `UPDATE daily_notifications_all_users SET bookmark = ? WHERE id = ?`;
  db.query(sql, [bookmark ? 1 : 0, id], (err, result) => {
    if (err) {
      console.error("Error updating bookmark:", err);
      return res.status(500).json({ error: "Database update failed" });
    }
    if (result.affectedRows === 0) return res.status(404).json({ error: "Item not found" });
    res.json({ message: `Bookmark ${bookmark ? "added" : "removed"}` });
  });
});

// --------------------------------
// PATCH: toggle notifications flag
// --------------------------------
app.patch("/api/daily_notifications_all_users/:id/notifications", (req, res) => {
  const id = req.params.id;
  const { notifications } = req.body;

  const sql = `UPDATE daily_notifications_all_users SET notifications = ? WHERE id = ?`;
  db.query(sql, [notifications ? 1 : 0, id], (err, result) => {
    if (err) {
      console.error("Error updating notifications:", err);
      return res.status(500).json({ error: "Database update failed" });
    }
    if (result.affectedRows === 0) return res.status(404).json({ error: "Item not found" });
    res.json({ message: `Notifications ${notifications ? "enabled" : "disabled"}` });
  });
});

// ----------------------
// PATCH: update notes
// ----------------------
app.patch("/api/daily_notifications_all_users/:id/notes", (req, res) => {
  const id = req.params.id;
  const { notes } = req.body;

  const sql = `UPDATE daily_notifications_all_users SET notes = ? WHERE id = ?`;
  db.query(sql, [notes ?? null, id], (err, result) => {
    if (err) {
      console.error("Error updating notes:", err);
      return res.status(500).json({ error: "Database update failed" });
    }
    if (result.affectedRows === 0) return res.status(404).json({ error: "Item not found" });
    res.json({ message: "Notes updated" });
  });
});

// ----------------------
// PATCH: update invite
// ----------------------
app.patch("/api/daily_notifications_all_users/:id/invite", (req, res) => {
  const id = req.params.id;
  const { invite } = req.body; // string (json array or comma-separated)

  const sql = `UPDATE daily_notifications_all_users SET invite = ? WHERE id = ?`;
  db.query(sql, [invite ?? null, id], (err, result) => {
    if (err) {
      console.error("Error updating invite:", err);
      return res.status(500).json({ error: "Database update failed" });
    }
    if (result.affectedRows === 0) return res.status(404).json({ error: "Item not found" });
    res.json({ message: "Invite updated" });
  });
});




app.post("/api/daily_notifications_all_users", (req, res) => {
  const data = req.body;

  const sql = `
    INSERT INTO daily_notifications_all_users (
      user_id, section, source, windowDayDiff,
      category, categoryLabel, tag,
      horseName, horseKey, horseProfileUrl,
      raceDate, raceDateStr, raceTime, raceSortTime,
      track, raceTitle,
      TrackingType, note, noteDateTime,
      silkCode, sireName, damName, ownerFullName, trainerFullName, jockeyFullName,
      horseColour, horseAge, horseGender,
      positionOfficial, numberOfRunners, countryCode,
      done, notes, bookmark, notifications, invite, item_hash
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      invite = VALUES(invite),
      updated_at = CURRENT_TIMESTAMP
  `;

  const values = [
    data.user_id ?? null,
    data.section ?? null,
    data.source ?? null,
    data.windowDayDiff ?? null,
    data.category ?? null,
    data.categoryLabel ?? null,
    data.tag ?? null,
    data.horseName ?? null,
    data.horseKey ?? null,
    data.horseProfileUrl ?? null,
    data.raceDate ?? null,
    data.raceDateStr ?? null,
    data.raceTime ?? null,
    data.raceSortTime ?? null,
    data.track ?? null,
    data.raceTitle ?? null,
    data.TrackingType ?? null,
    data.note ?? null,
    data.noteDateTime ?? null,
    data.silkCode ?? null,
    data.sireName ?? null,
    data.damName ?? null,
    data.ownerFullName ?? null,
    data.trainerFullName ?? null,
    data.jockeyFullName ?? null,
    data.horseColour ?? null,
    data.horseAge ?? null,
    data.horseGender ?? null,
    data.positionOfficial ?? null,
    data.numberOfRunners ?? null,
    data.countryCode ?? null,
    data.done ?? 0,
    data.notes ?? null,
    data.bookmark ?? 0,
    data.notifications ?? 0,
    data.invite ?? null,
    data.item_hash ?? null,
  ];

  db.query(sql, values, (err, result) => {
    if (err) {
      console.error("Insert/upsert daily_notifications_all_users error:", err);
      return res.status(500).json({ error: "Insert failed" });
    }
    res.json({ message: "Row inserted/upserted", result });
  });
});

// PATCH: Update notes for a review horse
app.patch('/api/review_horses/:id/notes', (req, res) => {
  const horseId = parseInt(req.params.id);
  const { notes } = req.body;

  console.log("🔄 PATCH request received:", { horseId, notes });

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  const sql = `UPDATE review_horses SET notes = ? WHERE id = ?`;

  db.query(sql, [notes, horseId], (err, result) => {
    if (err) {
      console.error('❌ Error updating notes:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Review horse not found' });
    }

    res.json({ message: '✅ Notes updated successfully' });
  });
});



// PATCH: Update Reason_to_track for a review horse
app.patch('/api/review_horses/:id/reason_to_track', (req, res) => {
  const horseId = parseInt(req.params.id);
  const { Reason_to_track } = req.body;

  console.log("🔄 PATCH Reason_to_track request received:", {
    horseId,
    Reason_to_track,
  });

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  const sql = `
    UPDATE review_horses
    SET Reason_to_track = ?
    WHERE id = ?
  `;

  db.query(sql, [Reason_to_track || "", horseId], (err, result) => {
    if (err) {
      console.error('❌ Error updating Reason_to_track:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Review horse not found' });
    }

    res.json({ message: '✅ Reason_to_track updated successfully' });
  });
});


// PATCH: Update Assign_Action for a review horse
app.patch('/api/review_horses/:id/assign_action', (req, res) => {
  const horseId = parseInt(req.params.id);
  const { Assign_Action } = req.body;

  console.log("🔄 PATCH Assign_Action request received:", {
    horseId,
    Assign_Action,
  });

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  const sql = `
    UPDATE review_horses
    SET Assign_Action = ?
    WHERE id = ?
  `;

  db.query(sql, [Assign_Action || "", horseId], (err, result) => {
    if (err) {
      console.error('❌ Error updating Assign_Action:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Review horse not found' });
    }

    res.json({ message: '✅ Assign_Action updated successfully' });
  });
});



// PATCH: per-user review status using JSON array (reviewStatus holds userIds)
app.patch('/api/review_horses/:id/reviewStatus', (req, res) => {
  const horseId = Number(req.params.id);
  const { userId, reviewed, reviewStatus } = req.body || {};

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  if (!userId || typeof userId !== 'string' || !userId.trim()) {
    return res.status(400).json({ error: 'userId is required' });
  }

  const wantReviewed =
    typeof reviewed === 'boolean'
      ? reviewed
      : (reviewStatus === 1 || reviewStatus === '1');

  if (wantReviewed) {
    const sql = `
      UPDATE review_horses
      SET reviewStatus = IF(
        JSON_CONTAINS(reviewStatus, JSON_QUOTE(?), '$'),
        reviewStatus,
        JSON_ARRAY_APPEND(reviewStatus, '$', ?)
      )
      WHERE id = ?;
    `;

    db.query(sql, [userId, userId, horseId], (err, result) => {
      if (err) {
        console.error('❌ Error updating reviewStatus (add):', err);
        return res.status(500).json({ error: 'Database update failed' });
      }

      if (result.affectedRows === 0) {
        return res.status(404).json({ error: 'Review horse not found' });
      }

      return res.json({
        message: '✅ Marked reviewed',
        id: horseId,
        userId,
        reviewed: true
      });
    });
  } else {
    const sql = `
      UPDATE review_horses
      SET reviewStatus = CASE
        WHEN JSON_SEARCH(reviewStatus, 'one', ?) IS NULL THEN reviewStatus
        ELSE JSON_REMOVE(reviewStatus, JSON_UNQUOTE(JSON_SEARCH(reviewStatus, 'one', ?)))
      END
      WHERE id = ?;
    `;

    db.query(sql, [userId, userId, horseId], (err, result) => {
      if (err) {
        console.error('❌ Error updating reviewStatus (remove):', err);
        return res.status(500).json({ error: 'Database update failed' });
      }

      if (result.affectedRows === 0) {
        return res.status(404).json({ error: 'Review horse not found' });
      }

      return res.json({
        message: '✅ Marked unreviewed',
        id: horseId,
        userId,
        reviewed: false
      });
    });
  }
});


// PATCH: tag users for a review horse
// Stores tagged_users as a JSON array of objects like:
// [
//   {
//     "taggedBy": "abiq",
//     "taggedUsers": ["john", "sarah"],
//     "taggedAt": "2026-03-08 14:25:00"
//   }
// ]
app.patch('/api/review_horses/:id/tagged_users', (req, res) => {
  const horseId = Number(req.params.id);
  const { taggedBy, taggedUsers, reason } = req.body || {};

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  if (!taggedBy || !Array.isArray(taggedUsers) || taggedUsers.length === 0) {
    return res.status(400).json({ error: 'taggedBy and taggedUsers required' });
  }

  const cleanUsers = [...new Set(
    taggedUsers
      .filter(u => typeof u === "string")
      .map(u => u.trim())
      .filter(Boolean)
  )];

  const tagEntry = {
    taggedBy,
    taggedUsers: cleanUsers,
    reason: reason || "",
    taggedAt: new Date().toISOString().slice(0, 19).replace("T", " ")
  };

  const sql = `
    UPDATE review_horses
    SET tagged_users = JSON_ARRAY_APPEND(
      COALESCE(tagged_users, JSON_ARRAY()),
      '$',
      CAST(? AS JSON)
    )
    WHERE id = ?
  `;

  db.query(sql, [JSON.stringify(tagEntry), horseId], (err, result) => {
    if (err) {
      console.error("❌ Error tagging users:", err);
      return res.status(500).json({ error: "Database update failed" });
    }

    res.json({
      message: "Users tagged",
      tagged: tagEntry
    });
  });
});


app.patch('/api/review_horses/:id/tagged_users', (req, res) => {
  try {
    const { id } = req.params;
    const { taggedBy, taggedUsers, reason } = req.body || {};

    if (!id) {
      return res.status(400).json({ error: "Review horse id is required." });
    }

    if (!Array.isArray(taggedUsers) || taggedUsers.length === 0) {
      return res.status(400).json({ error: "taggedUsers must be a non-empty array." });
    }

    const selectSql = `SELECT tagged_users FROM review_horses WHERE id = ? LIMIT 1`;

    db.query(selectSql, [id], (selectErr, rows) => {
      if (selectErr) {
        console.error("[review_horses tagged_users] SELECT ERROR:", selectErr);
        return res.status(500).json({ error: "Database error on select." });
      }

      if (!rows || rows.length === 0) {
        return res.status(404).json({ error: "Review horse not found." });
      }

      let existing = [];
      try {
        existing = rows[0]?.tagged_users ? JSON.parse(rows[0].tagged_users) : [];
        if (!Array.isArray(existing)) existing = [];
      } catch {
        existing = [];
      }

      const newTag = {
        taggedBy: String(taggedBy || "").trim(),
        taggedUsers: taggedUsers.map((u) => String(u).trim()).filter(Boolean),
        reason: String(reason || "").trim(),
        taggedAt: new Date().toISOString(),
      };

      const updated = [...existing, newTag];

      const updateSql = `UPDATE review_horses SET tagged_users = ? WHERE id = ?`;

      db.query(updateSql, [JSON.stringify(updated), id], (updateErr) => {
        if (updateErr) {
          console.error("[review_horses tagged_users] UPDATE ERROR:", updateErr);
          return res.status(500).json({ error: "Database error on update." });
        }

        return res.json({
          message: "Tagged users updated successfully.",
          tagged: newTag,
          tagged_users: updated,
        });
      });
    });
  } catch (e) {
    console.error("[review_horses tagged_users] Handler error:", e);
    return res.status(500).json({ error: "Server error." });
  }
});

app.patch('/api/APIData_Table2/race/tags', (req, res) => {
  const {
    taggedBy,
    taggedUsers,
    reason,
    raceTitle,
    meetingDate,
    courseName,
    raceUrl
  } = req.body || {};

  if (!raceTitle || !meetingDate || !courseName) {
    return res.status(400).json({
      error: 'raceTitle, meetingDate and courseName are required'
    });
  }

  if (!taggedBy || !Array.isArray(taggedUsers) || taggedUsers.length === 0) {
    return res.status(400).json({ error: 'taggedBy and taggedUsers required' });
  }

  const cleanTaggedBy = String(taggedBy || '').trim();

  const cleanUsers = [...new Set(
    taggedUsers
      .filter(u => typeof u === 'string')
      .map(u => u.trim())
      .filter(Boolean)
  )];

  if (!cleanTaggedBy || cleanUsers.length === 0) {
    return res.status(400).json({ error: 'No valid tagged users provided' });
  }

  const cleanReason = String(reason || '').trim();
  const cleanRaceUrl = String(raceUrl || '').trim();

  // Normalize date to YYYY-MM-DD
  const inputDate = new Date(meetingDate);
  if (Number.isNaN(inputDate.getTime())) {
    return res.status(400).json({ error: 'Invalid meetingDate' });
  }

  const yyyy = inputDate.getFullYear();
  const mm = String(inputDate.getMonth() + 1).padStart(2, '0');
  const dd = String(inputDate.getDate()).padStart(2, '0');

  const startOfDay = `${yyyy}-${mm}-${dd} 00:00:00`;

  const nextDate = new Date(inputDate);
  nextDate.setDate(nextDate.getDate() + 1);

  const nextYyyy = nextDate.getFullYear();
  const nextMm = String(nextDate.getMonth() + 1).padStart(2, '0');
  const nextDd = String(nextDate.getDate()).padStart(2, '0');

  const nextDay = `${nextYyyy}-${nextMm}-${nextDd} 00:00:00`;

  const tagEntry = {
    taggedBy: cleanTaggedBy,
    taggedUsers: cleanUsers,
    reason: cleanReason,
    raceUrl: cleanRaceUrl,
    taggedAt: new Date().toISOString().slice(0, 19).replace('T', ' ')
  };

  const sql = `
    UPDATE APIData_Table2
    SET tagging = JSON_ARRAY_APPEND(
      COALESCE(NULLIF(tagging, ''), JSON_ARRAY()),
      '$',
      CAST(? AS JSON)
    )
    WHERE raceTitle = ?
      AND meetingDate >= ?
      AND meetingDate < ?
      AND courseName = ?
  `;

  db.query(
    sql,
    [JSON.stringify(tagEntry), raceTitle, startOfDay, nextDay, courseName],
    (err, result) => {
      if (err) {
        console.error('❌ Error updating tagging by race:', err);
        return res.status(500).json({ error: 'Database update failed' });
      }

      if (result.affectedRows === 0) {
        return res.status(404).json({ error: 'Race records not found' });
      }

      res.json({
        message: 'tagging updated successfully',
        tagged: tagEntry,
        updatedRows: result.affectedRows
      });
    }
  );
});

const normalizeDateToMySQL = (value) => {
  if (!value) return null;

  const str = String(value).trim();

  // yyyy-mm-dd
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

  // dd/mm/yyyy or dd-mm-yyyy
  const dmy = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const [, dd, mm, yyyy] = dmy;
    return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
  }

  const parsed = new Date(str);
  if (!isNaN(parsed)) {
    const yyyy = parsed.getFullYear();
    const mm = String(parsed.getMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  return null;
};

const safeTrim = (v) => String(v || "").trim();

const buildSourceId = ({ raceTitle, fixtureDate, fixtureTrack, raceTime }) => {
  return [
    safeTrim(raceTitle),
    safeTrim(fixtureDate),
    safeTrim(fixtureTrack),
    safeTrim(raceTime),
  ].join("__");
};

/**
 * 1) Update tag info in RacesAndEntries
 */
app.patch("/api/RacesAndEntries/tag", (req, res) => {
  const {
    taggedBy,
    taggedUsers,
    reason,
    raceTitle,
    fixtureDate,
    fixtureTrack,
    raceTime,
    raceUrl,
    raceId,
  } = req.body || {};

  if (!taggedBy || !Array.isArray(taggedUsers) || taggedUsers.length === 0) {
    return res.status(400).json({
      error: "taggedBy and taggedUsers are required",
    });
  }

  const cleanTaggedBy = String(taggedBy || "").trim();

  const cleanUsers = [
    ...new Set(
      taggedUsers
        .filter((u) => typeof u === "string")
        .map((u) => String(u).trim())
        .filter(Boolean)
    ),
  ];

  if (!cleanTaggedBy || cleanUsers.length === 0) {
    return res.status(400).json({
      error: "No valid tagged users provided",
    });
  }

  const cleanReason = String(reason || "").trim();
  const cleanRaceUrl = String(raceUrl || "").trim();
  const cleanRaceId = String(raceId || "").trim();

  let sql = "";
  let params = [];

  // Prefer RaceID if available
  if (cleanRaceId) {
    sql = `
      UPDATE RacesAndEntries
      SET taggedBy = ?, taggedUser = ?, tagComments = ?, raceUrl = ?
      WHERE RaceID = ?
    `;

    params = [
      cleanTaggedBy,
      cleanUsers.join(", "),
      cleanReason,
      cleanRaceUrl,
      cleanRaceId,
    ];
  } else {
    if (!raceTitle || !fixtureDate || !fixtureTrack) {
      return res.status(400).json({
        error: "raceId or (raceTitle, fixtureDate, fixtureTrack) is required",
      });
    }

    const cleanRaceTitle = String(raceTitle || "").trim();
    const cleanFixtureDate = String(fixtureDate || "").trim();
    const cleanFixtureTrack = String(fixtureTrack || "").trim();
    const cleanRaceTime = String(raceTime || "").trim();

    sql = `
      UPDATE RacesAndEntries
      SET taggedBy = ?, taggedUser = ?, tagComments = ?, raceUrl = ?
      WHERE TRIM(RaceTitle) = ?
        AND DATE(FixtureDate) = DATE(?)
        AND TRIM(FixtureTrack) = ?
    `;

    params = [
      cleanTaggedBy,
      cleanUsers.join(", "),
      cleanReason,
      cleanRaceUrl,
      cleanRaceTitle,
      cleanFixtureDate,
      cleanFixtureTrack,
    ];

    if (cleanRaceTime) {
      sql += ` AND TRIM(RaceTime) = ?`;
      params.push(cleanRaceTime);
    }
  }

  console.log("TAG UPDATE SQL:", sql);
  console.log("TAG UPDATE PARAMS:", params);

  db.query(sql, params, (err, result) => {
    if (err) {
      console.error("❌ Error updating RacesAndEntries tag:", err);
      return res.status(500).json({
        error: "Database update failed",
        details: err.message,
      });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({
        error: "Race row not found",
        debug: {
          raceId: cleanRaceId || null,
          raceTitle: raceTitle || null,
          fixtureDate: fixtureDate || null,
          fixtureTrack: fixtureTrack || null,
          raceTime: raceTime || null,
        },
      });
    }

    return res.json({
      message: "Tag saved successfully",
      tagged: {
        taggedBy: cleanTaggedBy,
        taggedUsers: cleanUsers,
        reason: cleanReason,
        raceUrl: cleanRaceUrl,
        taggedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
      },
      updatedRows: result.affectedRows,
    });
  });
});


// -----------------------------------------------------
// POST /api/review_horse_actions
// Save action history into review_horse_actions table.
// -----------------------------------------------------
app.post("/api/review_horse_actions", (req, res) => {
  const body = req.body || {};

  const userId =
    body.user_id ||
    body.userId ||
    body.assignedBy ||
    "Unknown";

  const horseName =
    body.horse_name ||
    body.horseName ||
    "";

  const horseCode =
    body.horse_code ||
    body.horseCode ||
    null;

  const actionAssigned =
    body.action_assigned ||
    body.actionAssigned ||
    body.action ||
    "";

  const actionStatus =
    body.action_status ||
    body.actionStatus ||
    body.status ||
    "Assigned";

  const actionNote =
    body.action_note ||
    body.actionNote ||
    body.notes ||
    body.note ||
    null;

  const assignedAt =
    body.assigned_at ||
    body.assignedAt ||
    null;

  const reasonToTrack =
    body.reason_to_track ||
    body.reasonToTrack ||
    null;

  const qualifyingReason =
    body.qualifying_reason ||
    body.qualifyingReason ||
    null;

  if (!horseName) {
    return res.status(400).json({
      error: "horseName is required.",
    });
  }

  if (!actionAssigned) {
    return res.status(400).json({
      error: "action is required.",
    });
  }

  if (!userId) {
    return res.status(400).json({
      error: "assignedBy is required.",
    });
  }

  const sql = `
    INSERT INTO review_horse_actions (
      user_id,
      horse_name,
      horse_code,
      action_assigned,
      action_status,
      action_note,
      assigned_at,
      reason_to_track,
      qualifying_reason,
      source,
      meetingDate,
      raceTitle,
      courseName,
      scheduledTimeOfRaceLocal,
      performanceRating,
      sireName,
      damName,
      ownerFullName,
      trainerFullName,
      horseAge,
      horseGender,
      horseColour,
      silkCode
    )
    VALUES (
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      COALESCE(?, NOW()),
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      ?
    )
  `;

  const values = [
    userId,
    horseName,
    horseCode,
    actionAssigned,
    actionStatus,
    actionNote,
    assignedAt,
    reasonToTrack,
    qualifyingReason,
    body.source || "review_horses",
    body.meetingDate || null,
    body.raceTitle || null,
    body.courseName || null,
    body.scheduledTimeOfRaceLocal || null,
    body.performanceRating ?? null,
    body.sireName || null,
    body.damName || null,
    body.ownerFullName || null,
    body.trainerFullName || null,
    body.horseAge || null,
    body.horseGender || null,
    body.horseColour || null,
    body.silkCode || null,
  ];

  db.query(sql, values, (err, result) => {
    if (err) {
      console.error("❌ Error inserting review_horse_actions:", err);
      return res.status(500).json({
        error: "Database error",
        details: err.message,
      });
    }

    return res.status(201).json({
      message: "Review horse action saved.",
      id: result.insertId,
    });
  });
});





// -----------------------------------------------------
// GET /api/review_horse_actions/:horseName
// Fetch action history for one horse.
// -----------------------------------------------------
app.get("/api/review_horse_actions/:horseName", (req, res) => {
  const horseName = decodeURIComponent(req.params.horseName || "").trim();

  if (!horseName) {
    return res.status(400).json({
      error: "horseName is required.",
    });
  }

  const sql = `
    SELECT
      id,
      user_id AS userId,
      user_id AS assignedBy,
      horse_name AS horseName,
      horse_code AS horseCode,
      action_assigned AS action,
      action_status AS status,
      action_note AS notes,
      DATE_FORMAT(assigned_at, '%Y-%m-%d %H:%i:%s') AS assignedAt,
      reason_to_track AS reasonToTrack,
      qualifying_reason AS qualifyingReason,
      DATE_FORMAT(meetingDate, '%Y-%m-%d') AS meetingDate,
      raceTitle,
      courseName,
      DATE_FORMAT(scheduledTimeOfRaceLocal, '%Y-%m-%d %H:%i:%s') AS scheduledTimeOfRaceLocal,
      performanceRating,
      sireName,
      damName,
      ownerFullName,
      trainerFullName,
      horseAge,
      horseGender,
      horseColour,
      silkCode,
      source,
      DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt,
      DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
    FROM review_horse_actions
    WHERE LOWER(TRIM(horse_name)) = LOWER(TRIM(?))
    ORDER BY assigned_at DESC, id DESC
  `;

  db.query(sql, [horseName], (err, rows) => {
    if (err) {
      console.error("❌ Error fetching review_horse_actions:", err);
      return res.status(500).json({
        error: "Database error",
        details: err.message,
      });
    }

    return res.status(200).json({
      data: rows,
    });
  });
});

app.post("/api/notifications/tag", (req, res) => {
  const {
    taggedBy,
    taggedUsers,
    reason,
    source,
    sourceId,

    // RacesAndEntries fields
    raceTitle,
    fixtureDate,
    fixtureTrack,
    raceTime,

    // APIData_Table2 fields
    meetingDate,
    courseName,

    raceUrl,
    icon,
  } = req.body || {};

  if (!taggedBy || !Array.isArray(taggedUsers) || taggedUsers.length === 0) {
    return res.status(400).json({
      error: "taggedBy and taggedUsers are required",
    });
  }

  const cleanTaggedBy = String(taggedBy || "").trim();

  const cleanUsers = [
    ...new Set(
      taggedUsers
        .filter((u) => typeof u === "string")
        .map((u) => String(u).trim())
        .filter(Boolean)
    ),
  ];

  if (!cleanTaggedBy || cleanUsers.length === 0) {
    return res.status(400).json({
      error: "No valid tagged users provided",
    });
  }

  const cleanReason = String(reason || "").trim();
  const cleanSource = String(source || "RacesAndEntries").trim();
  const cleanRaceTitle = String(raceTitle || "").trim();
  const cleanFixtureDate = String(fixtureDate || "").trim();
  const cleanFixtureTrack = String(fixtureTrack || "").trim();
  const cleanRaceTime = String(raceTime || "").trim();
  const cleanMeetingDate = String(meetingDate || "").trim();
  const cleanCourseName = String(courseName || "").trim();
  const cleanRaceUrl = String(raceUrl || "").trim();
  const cleanSourceId = String(sourceId || "").trim();

  let finalSource = cleanSource;
  let finalSourceId = cleanSourceId;
  let title = "";
  let subtitle = "";
  let meeting_date = null;
  let finalIcon = String(icon || "").trim() || "bell";
  let extraData = {};

  if (finalSource === "RacesAndEntries") {
    if (!cleanRaceTitle || !cleanFixtureDate || !cleanFixtureTrack) {
      return res.status(400).json({
        error: "raceTitle, fixtureDate and fixtureTrack are required",
      });
    }

    if (!finalSourceId) {
      finalSourceId = [
        cleanRaceTitle,
        cleanFixtureDate,
        cleanFixtureTrack,
        cleanRaceTime,
      ].join("__");
    }

    title = `You were tagged in ${cleanRaceTitle}`;
    subtitle = [cleanFixtureTrack, cleanRaceTime].filter(Boolean).join(" · ");
    meeting_date = cleanFixtureDate;
    finalIcon = finalIcon || "flag";

    extraData = {
      raceTitle: cleanRaceTitle,
      fixtureDate: cleanFixtureDate,
      fixtureTrack: cleanFixtureTrack,
      raceTime: cleanRaceTime,
      source: "RacesAndEntries",
    };
  } else if (finalSource === "APIData_Table2") {
    if (!cleanRaceTitle || !cleanMeetingDate || !cleanCourseName) {
      return res.status(400).json({
        error: "raceTitle, meetingDate and courseName are required",
      });
    }

    if (!finalSourceId) {
      finalSourceId = [
        cleanMeetingDate,
        cleanCourseName,
        cleanRaceTitle,
      ].join("__");
    }

    title = `You were tagged in ${cleanRaceTitle}`;
    subtitle = [cleanCourseName, cleanMeetingDate].filter(Boolean).join(" · ");
    meeting_date = cleanMeetingDate;
    finalIcon = finalIcon || "trophy";

    extraData = {
      raceTitle: cleanRaceTitle,
      meetingDate: cleanMeetingDate,
      courseName: cleanCourseName,
      source: "APIData_Table2",
    };
  } else if (finalSource === "review_horses") {
    title = `You were tagged`;
    subtitle = "";
    meeting_date = cleanMeetingDate || null;
    finalIcon = finalIcon || "clipboard";

    extraData = {
      raceTitle: cleanRaceTitle,
      meetingDate: cleanMeetingDate,
      courseName: cleanCourseName,
      source: "review_horses",
    };
  } else {
    return res.status(400).json({
      error: `Unsupported source: ${finalSource}`,
    });
  }

  const message = cleanReason || `${cleanTaggedBy} tagged you`;
  const taggedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
  const taggedUsersJson = JSON.stringify(cleanUsers);
  const extraDataJson = JSON.stringify(extraData);

  const rows = cleanUsers.map((userId) => [
    userId,               // user_id
    cleanTaggedBy,        // tagged_by
    finalSource,          // source
    finalSourceId,        // source_id
    title,                // title
    subtitle,             // subtitle
    message,              // message
    taggedAt,             // tagged_at
    meeting_date || null, // meeting_date
    cleanRaceUrl || null, // link
    finalIcon,            // icon
    taggedUsersJson,      // tagged_users
    extraDataJson,        // extra_data
    false,                // is_read
  ]);

  const insertSql = `
    INSERT INTO notifications
    (
      user_id,
      tagged_by,
      source,
      source_id,
      title,
      subtitle,
      message,
      tagged_at,
      meeting_date,
      link,
      icon,
      tagged_users,
      extra_data,
      is_read
    )
    VALUES ?
  `;

  db.query(insertSql, [rows], (err, result) => {
    if (err) {
      console.error("❌ Error inserting notifications:", err);
      return res.status(500).json({
        error: "Failed to create notifications",
        details: err.message,
      });
    }

    return res.json({
      message: "Notifications created successfully",
      insertedRows: result.affectedRows,
      users: cleanUsers,
      source: finalSource,
    });
  });
});

/**
 * 3) Fetch notifications for a user
 */
app.get("/api/notifications/:userId", (req, res) => {
  const userId = safeTrim(req.params.userId);

  const sql = `
    SELECT *
    FROM notifications
    WHERE user_id = ?
    ORDER BY is_read ASC, created_at DESC, id DESC
  `;

  db.query(sql, [userId], (err, rows) => {
    if (err) {
      console.error("❌ Error fetching notifications:", err);
      return res.status(500).json({
        error: "Failed to fetch notifications",
        details: err.message,
      });
    }

    return res.json(rows || []);
  });
});

/**
 * 4) Mark one notification as read
 */
app.patch("/api/notifications/:id/read", (req, res) => {
  const id = req.params.id;

  const sql = `
    UPDATE notifications
    SET is_read = TRUE
    WHERE id = ?
  `;

  db.query(sql, [id], (err, result) => {
    if (err) {
      console.error("❌ Error marking notification as read:", err);
      return res.status(500).json({
        error: "Failed to mark notification as read",
        details: err.message,
      });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({
        error: "Notification not found",
      });
    }

    return res.json({
      message: "Notification marked as read",
    });
  });
});

/**
 * 5) Mark all notifications as read for a user
 */
app.patch("/api/notifications/read-all/:userId", (req, res) => {
  const userId = safeTrim(req.params.userId);

  const sql = `
    UPDATE notifications
    SET is_read = TRUE
    WHERE user_id = ?
      AND is_read = FALSE
  `;

  db.query(sql, [userId], (err, result) => {
    if (err) {
      console.error("❌ Error marking all notifications as read:", err);
      return res.status(500).json({
        error: "Failed to mark all notifications as read",
        details: err.message,
      });
    }

    return res.json({
      message: "All notifications marked as read",
      updatedRows: result.affectedRows,
    });
  });
});

app.get("/api/notifications/tags/:userId", async (req, res) => {
  const userId = String(req.params.userId || "").trim();
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));

  if (!userId) {
    return res.status(400).json({ error: "userId is required" });
  }

  const normalizedUser = userId.replace(/^@+/, "").trim().toLowerCase();

  const dbQuery = (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.query(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      });
    });

  const formatDateOnly = (value) => {
    if (!value) return "";
    const d = new Date(value);
    if (isNaN(d)) return String(value);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = d.getFullYear();
    return `${dd}-${mm}-${yyyy}`;
  };

  const normalizeUserValue = (value) =>
    String(value || "")
      .trim()
      .replace(/^@+/, "")
      .toLowerCase();

  const safeJsonParse = (value, fallback = null) => {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  };

  const parseTaggingField = (value) => {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return [];
      const parsed = safeJsonParse(trimmed, null);
      return Array.isArray(parsed) ? parsed : [];
    }
    return [];
  };

  const normalizeTagEntry = (entry = {}) => {
    const taggedUsersRaw =
      entry.taggedUsers ||
      entry.tagged_users ||
      entry.users ||
      entry.usernames ||
      [];

    return {
      taggedBy: String(
        entry.taggedBy ||
          entry.tagged_by ||
          entry.userId ||
          entry.createdBy ||
          ""
      ).trim(),
      taggedUsers: Array.isArray(taggedUsersRaw)
        ? taggedUsersRaw.map((u) => String(u).trim()).filter(Boolean)
        : [],
      reason: String(
        entry.reason ||
          entry.tagReason ||
          entry.tag_note ||
          entry.note ||
          entry.notes ||
          entry.message ||
          ""
      ).trim(),
      taggedAt:
        entry.taggedAt ||
        entry.createdAt ||
        entry.updatedAt ||
        entry.timestamp ||
        null,
      raceUrl: String(entry.raceUrl || "").trim(),
    };
  };

  const uniqueBy = (items, getKey) => {
    const seen = new Set();
    return items.filter((item) => {
      const key = getKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  try {
    const frontendBase = "https://www.blandfordbloodstock.tech/#";

    const racecardsSql = `
      SELECT
        RaceID,
        RaceTitle,
        FixtureTrack,
        FixtureDate,
        RaceTime,
        taggedBy,
        taggedUser,
        tagComments,
        taggedAt,
        updatedAt,
        createdAt,
        raceUrl
      FROM RacesAndEntries
      WHERE taggedUser IS NOT NULL
        AND taggedUser <> ''
        AND FIND_IN_SET(?, REPLACE(taggedUser, ' ', '')) > 0
      ORDER BY COALESCE(taggedAt, updatedAt, createdAt) DESC
      LIMIT 200
    `;

    const resultsSql = `
      SELECT
        meetingDate,
        courseName,
        raceTitle,
        tagging
      FROM APIData_Table2
      WHERE tagging IS NOT NULL
        AND tagging <> ''
        AND meetingDate >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
      ORDER BY meetingDate DESC
    `;

    const reviewSql = `
      SELECT
        id,
        horseName,
        raceTitle,
        courseName,
        meetingDate,
        tagged_users,
        updated_at,
        created_at
      FROM review_horses
      WHERE tagged_users IS NOT NULL
        AND tagged_users <> ''
      ORDER BY COALESCE(updated_at, created_at) DESC
      LIMIT 500
    `;

    const [racecardsRows, resultsRows, reviewRows] = await Promise.all([
      dbQuery(racecardsSql, [normalizedUser]),
      dbQuery(resultsSql),
      dbQuery(reviewSql),
    ]);

    const racecardNotifications = [];
    for (const row of racecardsRows) {
      const taggedUsers = String(row.taggedUser || "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);

      const link =
        String(row.raceUrl || "").trim() ||
        `${frontendBase}/dashboard/racedetails?${new URLSearchParams({
          url: "https://horseracesbackend-production.up.railway.app/api/RacesAndEntries",
          RaceTitle: row.RaceTitle || "",
          FixtureDate: row.FixtureDate || "",
          FixtureTrack: row.FixtureTrack || "",
          RaceTime: row.RaceTime || "",
        }).toString()}`;

      const signature = [
        "racecards",
        row.RaceID || "",
        normalizeUserValue(row.taggedBy),
        taggedUsers.map(normalizeUserValue).sort().join("|"),
        String(row.tagComments || "").trim(),
        String(row.taggedAt || row.updatedAt || row.createdAt || "").trim(),
      ].join("::");

      racecardNotifications.push({
        id: signature,
        source: "RacesAndEntries",
        sourceLabel: "Racecards",
        title: row.RaceTitle || "Tagged racecard",
        subtitle: [row.FixtureTrack, row.RaceTime].filter(Boolean).join(" • "),
        message: row.tagComments || "You were tagged on a racecard.",
        taggedBy: row.taggedBy || "Unknown",
        taggedUsers,
        taggedAt: row.taggedAt || row.updatedAt || row.createdAt || null,
        meetingDate: row.FixtureDate || null,
        link,
        icon: "flag",
      });
    }

    const resultsMap = new Map();

    for (const row of resultsRows) {
      const key = [
        row?.meetingDate || "",
        row?.courseName || "",
        row?.raceTitle || "",
      ].join("__");

      if (!resultsMap.has(key)) {
        resultsMap.set(key, []);
      }
      resultsMap.get(key).push(row);
    }

    const resultNotifications = [];

    for (const [groupKey, records] of resultsMap.entries()) {
      const meta = records[0] || {};
      const allTags = records.flatMap((r) =>
        parseTaggingField(r?.tagging).map(normalizeTagEntry)
      );

      const matched = allTags.filter((entry) =>
        (entry.taggedUsers || []).some(
          (u) => normalizeUserValue(u) === normalizedUser
        )
      );

      if (!matched.length) continue;

      for (let i = 0; i < matched.length; i++) {
        const entry = matched[i];

        const link =
          entry.raceUrl ||
          `${frontendBase}/dashboard/racedetails?${new URLSearchParams({
            url: "https://horseracesbackend-production.up.railway.app/api/APIData_Table2",
            RaceTitle: meta.raceTitle || "",
            meetingDate: meta.meetingDate
              ? new Date(meta.meetingDate).toISOString().slice(0, 10)
              : "",
          }).toString()}`;

        const signature = [
          "results",
          groupKey,
          normalizeUserValue(entry.taggedBy),
          (entry.taggedUsers || []).map(normalizeUserValue).sort().join("|"),
          entry.reason,
          String(entry.taggedAt || ""),
          i,
        ].join("::");

        resultNotifications.push({
          id: signature,
          source: "APIData_Table2",
          sourceLabel: "Results",
          title: meta.raceTitle || "Tagged result",
          subtitle: [meta.courseName, formatDateOnly(meta.meetingDate)]
            .filter(Boolean)
            .join(" • "),
          message: entry.reason || "You were tagged on a result entry.",
          taggedBy: entry.taggedBy || "Unknown",
          taggedUsers: entry.taggedUsers || [],
          taggedAt: entry.taggedAt || null,
          meetingDate: meta.meetingDate || null,
          link,
          icon: "trophy",
        });
      }
    }

    const reviewNotifications = [];

    for (const row of reviewRows) {
      const entries = parseTaggingField(row?.tagged_users).map(normalizeTagEntry);
      const matched = entries.filter((entry) =>
        (entry.taggedUsers || []).some(
          (u) => normalizeUserValue(u) === normalizedUser
        )
      );

      if (!matched.length) continue;

      matched.forEach((entry, tagIndex) => {
        const signature = [
          "review",
          row?.id || row?.horseName || "",
          normalizeUserValue(entry.taggedBy),
          (entry.taggedUsers || []).map(normalizeUserValue).sort().join("|"),
          entry.reason,
          String(entry.taggedAt || row?.updated_at || row?.created_at || ""),
          tagIndex,
        ].join("::");

        reviewNotifications.push({
          id: signature,
          source: "review_horses",
          sourceLabel: "Review List",
          title: row?.horseName ? `${row.horseName}` : "Tagged review horse",
          subtitle: [row?.raceTitle, row?.courseName].filter(Boolean).join(" • "),
          message: entry.reason || "You were tagged on a review list entry.",
          taggedBy: entry.taggedBy || "Unknown",
          taggedUsers: entry.taggedUsers || [],
          taggedAt: entry.taggedAt || row?.updated_at || row?.created_at || null,
          meetingDate: row?.meetingDate || null,
          link: row?.horseName
            ? `/dashboard/horse/${encodeURIComponent(String(row.horseName).trim())}`
            : null,
          icon: "clipboard",
        });
      });
    }

    const combined = uniqueBy(
      [...racecardNotifications, ...resultNotifications, ...reviewNotifications],
      (item) => item.id
    )
      .sort((a, b) => {
        const ta = a.taggedAt ? new Date(a.taggedAt).getTime() : 0;
        const tb = b.taggedAt ? new Date(b.taggedAt).getTime() : 0;
        return tb - ta;
      })
      .slice(0, limit);

    return res.json({
      data: combined,
      count: combined.length,
    });
  } catch (err) {
    console.error("❌ Error loading notifications:", err);
    return res.status(500).json({
      error: "Failed to load notifications",
      details: err.message,
    });
  }
});


app.patch("/api/horseTracking/:horseName/dslr-review", (req, res) => {
  try {
    const { horseName } = req.params;

    // user can come from query or body (same pattern as your sample)
    const user = req.query.user || req.body.user || req.body.User;

    // Accept: value: 0/1, true/false, "0"/"1"
    let { value } = req.body || {};

    if (!horseName || !user) {
      return res.status(400).json({ error: "horseName and user are required." });
    }

    if (value === undefined) {
      return res.status(400).json({ error: "value is required (0 or 1)." });
    }

    // Normalize to 0/1
    value = value === true || value === 1 || value === "1" ? 1 : 0;

    const sql = `
      UPDATE horse_tracking
      SET DSLR_Review = ?
      WHERE LOWER(horseName) = LOWER(?) AND \`User\` = ?
    `;

    db.query(sql, [value, horseName, user], (err, result) => {
      if (err) {
        console.error("[dslr-review] SQL ERROR:", err.code, err.sqlMessage);
        return res.status(500).json({
          error: "Database error",
          code: err.code,
          message: err.sqlMessage,
        });
      }

      // If 0 rows affected, likely horse not tracked by this user
      if (!result.affectedRows) {
        return res.status(404).json({
          error: "Not found",
          message: "No tracking row found for this horse and user.",
        });
      }

      return res.json({
        message: "DSLR_Review updated",
        affectedRows: result.affectedRows,
        value,
      });
    });
  } catch (e) {
    console.error("[dslr-review] Handler error:", e);
    return res.status(500).json({ error: "Server error" });
  }
});


app.get('/api/potential_stallion', (req, res) => {
  const sql = `
    SELECT 
      id,
      DATE_FORMAT(meetingDate, '%Y-%m-%d') AS meetingDate,
      horseName,
      performanceRating,
      performanceRatingNum,
      raceTitle,
      courseName,
      DATE_FORMAT(scheduledTimeOfRaceLocal, '%Y-%m-%d %H:%i:%s') AS scheduledTimeOfRaceLocal,
      horseAge,
      sireName,
      damName,
      ownerFullName,
      trainerFullName,
      horseGender,
      horseGenderFull,
      raceType,
      notes,
      reviewStatus,
      tagged_users,
      created_at
    FROM potential_stallion
  `;

  db.query(sql, (err, rows) => {
    if (err) {
      console.error('[ERROR] DB query failed:', err);
      return res.status(500).json({ error: 'Database query failed' });
    }
    res.json(rows);
  });
});


// PATCH: Update notes for a potential stallion
app.patch('/api/potential_stallion/:id/notes', (req, res) => {
  const horseId = parseInt(req.params.id, 10);
  const { notes } = req.body;

  console.log("🔄 PATCH potential_stallion notes:", { horseId, notes });

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  const sql = `UPDATE potential_stallion SET notes = ? WHERE id = ?`;

  db.query(sql, [notes, horseId], (err, result) => {
    if (err) {
      console.error('❌ Error updating potential_stallion notes:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Potential stallion not found' });
    }

    res.json({ message: '✅ Notes updated successfully' });
  });
});


// PATCH: per-user review status using JSON array (reviewStatus holds userIds)
app.patch('/api/potential_stallion/:id/reviewStatus', (req, res) => {
  const horseId = Number(req.params.id);
  const { userId, reviewed, reviewStatus } = req.body || {};

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  if (!userId || typeof userId !== 'string' || !userId.trim()) {
    return res.status(400).json({ error: 'userId is required' });
  }

  const wantReviewed =
    typeof reviewed === 'boolean'
      ? reviewed
      : (reviewStatus === 1 || reviewStatus === '1');

  if (wantReviewed) {
    const sql = `
      UPDATE potential_stallion
      SET reviewStatus = IF(
        JSON_CONTAINS(COALESCE(reviewStatus, JSON_ARRAY()), JSON_QUOTE(?), '$'),
        COALESCE(reviewStatus, JSON_ARRAY()),
        JSON_ARRAY_APPEND(COALESCE(reviewStatus, JSON_ARRAY()), '$', ?)
      )
      WHERE id = ?;
    `;

    db.query(sql, [userId, userId, horseId], (err, result) => {
      if (err) {
        console.error('❌ Error updating potential_stallion reviewStatus (add):', err);
        return res.status(500).json({ error: 'Database update failed' });
      }

      if (result.affectedRows === 0) {
        return res.status(404).json({ error: 'Potential stallion not found' });
      }

      return res.json({
        message: '✅ Marked reviewed',
        id: horseId,
        userId,
        reviewed: true
      });
    });
  } else {
    const sql = `
      UPDATE potential_stallion
      SET reviewStatus = CASE
        WHEN JSON_SEARCH(COALESCE(reviewStatus, JSON_ARRAY()), 'one', ?) IS NULL THEN COALESCE(reviewStatus, JSON_ARRAY())
        ELSE JSON_REMOVE(
          COALESCE(reviewStatus, JSON_ARRAY()),
          JSON_UNQUOTE(JSON_SEARCH(COALESCE(reviewStatus, JSON_ARRAY()), 'one', ?))
        )
      END
      WHERE id = ?;
    `;

    db.query(sql, [userId, userId, horseId], (err, result) => {
      if (err) {
        console.error('❌ Error updating potential_stallion reviewStatus (remove):', err);
        return res.status(500).json({ error: 'Database update failed' });
      }

      if (result.affectedRows === 0) {
        return res.status(404).json({ error: 'Potential stallion not found' });
      }

      return res.json({
        message: '✅ Marked unreviewed',
        id: horseId,
        userId,
        reviewed: false
      });
    });
  }
});


// PATCH: tag users for a potential stallion
app.patch('/api/potential_stallion/:id/tagged_users', (req, res) => {
  const horseId = Number(req.params.id);
  const { taggedBy, taggedUsers, reason } = req.body || {};

  if (!Number.isInteger(horseId)) {
    return res.status(400).json({ error: 'Invalid horse ID' });
  }

  if (!taggedBy || !Array.isArray(taggedUsers) || taggedUsers.length === 0) {
    return res.status(400).json({ error: 'taggedBy and taggedUsers required' });
  }

  const cleanUsers = [...new Set(
    taggedUsers
      .filter(u => typeof u === "string")
      .map(u => u.trim())
      .filter(Boolean)
  )];

  const tagEntry = {
    taggedBy: taggedBy.trim(),
    taggedUsers: cleanUsers,
    reason: reason || "",
    taggedAt: new Date().toISOString().slice(0, 19).replace("T", " ")
  };

  const sql = `
    UPDATE potential_stallion
    SET tagged_users = JSON_ARRAY_APPEND(
      COALESCE(tagged_users, JSON_ARRAY()),
      '$',
      CAST(? AS JSON)
    )
    WHERE id = ?
  `;

  db.query(sql, [JSON.stringify(tagEntry), horseId], (err, result) => {
    if (err) {
      console.error("❌ Error tagging users in potential_stallion:", err);
      return res.status(500).json({ error: "Database update failed" });
    }

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Potential stallion not found' });
    }

    res.json({
      message: "Users tagged",
      tagged: tagEntry
    });
  });
});

// GET horses tagged for a specific user
app.get("/api/review_horses/tagged_for/:userId", (req, res) => {
  const userId =
    decodeURIComponent(
      req.params.userId || ""
    ).trim();

  if (!userId) {
    return res.status(400).json({
      error: "Missing userId parameter",
    });
  }

  /*
    `review_horses` currently stores tagging metadata in `tagged_users`.

    Historical rows may contain:
      - NULL
      - ""
      - []
      - JSON text
      - a JSON array of objects such as:
        [
          {
            "taggedBy": "SomeUser",
            "taggedUsers": ["Tom"],
            "reason": "..."
          }
        ]

    Do not use the old `tagged_for` column here.
    Fetch rows that actually have tagging metadata and safely parse them
    in Node so one malformed legacy row cannot crash the endpoint.
  */

  const sql = `
    SELECT *
    FROM review_horses
    WHERE tagged_users IS NOT NULL
      AND TRIM(CAST(tagged_users AS CHAR)) <> ''
      AND TRIM(CAST(tagged_users AS CHAR)) <> '[]'
    ORDER BY id DESC
  `;

  db.query(
    sql,
    (err, rows) => {

      if (err) {
        console.error(
          "❌ GET /api/review_horses/tagged_for/:userId failed:",
          {
            requestedUser: userId,
            error: err,
          }
        );

        return res.status(500).json({
          error: "Failed to fetch tagged review horses",
          details: err.message,
        });
      }

      const wantedUser =
        String(userId)
          .trim()
          .replace(/^@+/, "")
          .toLowerCase();

      const safeParseTaggedUsers = (value) => {
        if (
          value === null ||
          value === undefined ||
          value === ""
        ) {
          return [];
        }

        let parsed = value;

        if (Buffer.isBuffer(parsed)) {
          parsed =
            parsed.toString("utf8");
        }

        if (typeof parsed === "string") {
          try {
            parsed =
              JSON.parse(parsed);
          } catch {
            return [];
          }
        }

        return Array.isArray(parsed)
          ? parsed
          : [];
      };

      const taggedRows =
        (rows || []).filter((row) => {

          const tags =
            safeParseTaggedUsers(
              row.tagged_users
            );

          return tags.some((tag) => {

            // Legacy possibility:
            // ["Tom", "Fred"]
            if (
              typeof tag === "string"
            ) {
              return (
                tag
                  .trim()
                  .replace(/^@+/, "")
                  .toLowerCase()
                ===
                wantedUser
              );
            }

            if (
              !tag ||
              typeof tag !== "object"
            ) {
              return false;
            }

            const rawTaggedUsers =
              tag.taggedUsers ??
              tag.tagged_users ??
              tag.users ??
              tag.usernames ??
              [];

            const taggedUsers =
              Array.isArray(
                rawTaggedUsers
              )
                ? rawTaggedUsers
                : typeof rawTaggedUsers === "string"
                ? [rawTaggedUsers]
                : [];

            return taggedUsers.some(
              (taggedUser) =>
                String(taggedUser || "")
                  .trim()
                  .replace(/^@+/, "")
                  .toLowerCase()
                ===
                wantedUser
            );
          });
        });

      console.log(
        `[tagged_for] requested user: ${userId} | returned: ${taggedRows.length}`
      );

      return res.status(200).json({
        data: taggedRows,
      });
    }
  );
});


// POST /api/notify_horses  -> insert (or touch updated_at if duplicate)
app.post("/api/notify_horses", (req, res) => {
  const need = required(req.body, ["user_id", "rec_date", "rec_time", "track", "horse", "type", "race"]);
  if (need) return res.status(400).json({ message: `Missing field: ${need}` });

  const { user_id, rec_date, rec_time, track, horse, type, race, source = null } = req.body;

  const sql = `
    INSERT INTO notify_horses (user_id, rec_date, rec_time, track, horse, type, race, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP
  `;
  db.query(sql, [user_id, rec_date, rec_time, track, horse, type, race, source], (err, result) => {
    if (err) {
      console.error("POST /api/notify_horses error:", err);
      return res.status(500).json({ message: "Internal server error" });
    }
    return res.status(200).json({ ok: true, id: result.insertId || null });
  });
});

// GET /api/notify_horses?user=<user_id>&date=YYYY-MM-DD
app.get("/api/notify_horses", (req, res) => {
  const { user: user_id, date } = req.query;
  let sql = "SELECT * FROM notify_horses WHERE 1=1";
  const params = [];
  if (user_id) { sql += " AND user_id = ?"; params.push(user_id); }
  if (date)    { sql += " AND rec_date = ?"; params.push(date);   }
  sql += " ORDER BY rec_date ASC, rec_time ASC";

  db.query(sql, params, (err, rows) => {
    if (err) {
      console.error("GET /api/notify_horses error:", err);
      return res.status(500).json({ message: "Internal server error" });
    }
    return res.status(200).json({ ok: true, data: rows });
  });
});

// DELETE /api/notify_horses/:id
app.delete("/api/notify_horses/:id", (req, res) => {
  const { id } = req.params;
  db.query("DELETE FROM notify_horses WHERE id = ?", [id], (err, r) => {
    if (err) {
      console.error("DELETE /api/notify_horses/:id error:", err);
      return res.status(500).json({ message: "Internal server error" });
    }
    return res.status(200).json({ ok: true, affectedRows: r.affectedRows });
  });
});


// POST: send chat message
app.post('/api/chat/messages', (req, res) => {
  const { sender_id, receiver_id, message } = req.body || {};

  if (!sender_id || !receiver_id || !message) {
    return res.status(400).json({ error: 'sender_id, receiver_id and message are required' });
  }

  const sql = `
    INSERT INTO chat_messages (sender_id, receiver_id, message)
    VALUES (?, ?, ?)
  `;

  db.query(sql, [sender_id, receiver_id, message], (err, result) => {
    if (err) {
      console.error('❌ Error inserting message:', err);
      return res.status(500).json({ error: 'Database insert failed' });
    }

    res.json({
      message: '✅ Message sent',
      messageId: result.insertId
    });
  });
});


// PATCH: mark messages as read
app.patch('/api/chat/messages/read', (req, res) => {
  const { sender_id, receiver_id } = req.body || {};

  if (!sender_id || !receiver_id) {
    return res.status(400).json({ error: 'sender_id and receiver_id are required' });
  }

  const sql = `
    UPDATE chat_messages
    SET is_read = 1
    WHERE sender_id = ?
    AND receiver_id = ?
    AND is_read = 0
  `;

  db.query(sql, [sender_id, receiver_id], (err, result) => {
    if (err) {
      console.error('❌ Error updating read status:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    res.json({
      message: '✅ Messages marked as read',
      affectedRows: result.affectedRows
    });
  });
});

// POST: send chat message
app.post('/api/chat/messages', (req, res) => {
  const { sender_id, receiver_id, message } = req.body || {};

  if (!sender_id || !receiver_id || !message) {
    return res.status(400).json({
      error: 'sender_id, receiver_id and message are required',
    });
  }

  const sql = `
    INSERT INTO chat_messages (sender_id, receiver_id, message)
    VALUES (?, ?, ?)
  `;

  db.query(sql, [sender_id, receiver_id, message], (err, result) => {
    if (err) {
      console.error('❌ Error inserting message:', err);
      return res.status(500).json({ error: 'Database insert failed' });
    }

    return res.json({
      message: '✅ Message sent',
      messageId: result.insertId,
    });
  });
});


// GET: fetch conversation between two users
app.get('/api/chat/messages', (req, res) => {
  const { user1, user2 } = req.query;

  if (!user1 || !user2) {
    return res.status(400).json({ error: 'user1 and user2 are required' });
  }

  const sql = `
    SELECT id, sender_id, receiver_id, message, sent_at, is_read
    FROM chat_messages
    WHERE
      (sender_id = ? AND receiver_id = ?)
      OR
      (sender_id = ? AND receiver_id = ?)
    ORDER BY sent_at ASC
  `;

  db.query(sql, [user1, user2, user2, user1], (err, rows) => {
    if (err) {
      console.error('❌ Error fetching messages:', err);
      return res.status(500).json({
        error: 'Database fetch failed',
        details: err.message,
      });
    }

    return res.json({
      messages: rows,
    });
  });
});


app.patch("/api/review_horse_actions/:id/status", (req, res) => {
  const id = req.params.id;
  const actionStatus =
    req.body.action_status ||
    req.body.actionStatus ||
    req.body.status ||
    "Assigned";

  const sql = `
    UPDATE review_horse_actions
    SET action_status = ?
    WHERE id = ?
  `;

  db.query(sql, [actionStatus, id], (err, result) => {
    if (err) {
      console.error("❌ Error updating action status:", err);
      return res.status(500).json({
        error: "Database error",
        details: err.message,
      });
    }

    return res.status(200).json({
      message: "Action status updated.",
      affectedRows: result.affectedRows,
    });
  });
});

// PATCH: mark messages as read
app.patch('/api/chat/messages/read', (req, res) => {
  const { sender_id, receiver_id } = req.body || {};

  if (!sender_id || !receiver_id) {
    return res.status(400).json({
      error: 'sender_id and receiver_id are required',
    });
  }

  const sql = `
    UPDATE chat_messages
    SET is_read = 1
    WHERE sender_id = ?
      AND receiver_id = ?
      AND is_read = 0
  `;

  db.query(sql, [sender_id, receiver_id], (err, result) => {
    if (err) {
      console.error('❌ Error updating read status:', err);
      return res.status(500).json({ error: 'Database update failed' });
    }

    return res.json({
      message: '✅ Messages marked as read',
      affectedRows: result.affectedRows,
    });
  });
});


// GET: conversation list for a user with unread_count
app.get('/api/chat/conversations/:userId', (req, res) => {
  const userId = req.params.userId;

  if (!userId) {
    return res.status(400).json({ error: 'userId is required' });
  }

  const sql = `
    SELECT
      cm.id,
      cm.sender_id,
      cm.receiver_id,
      cm.message,
      cm.sent_at,
      cm.is_read,
      CASE
        WHEN cm.sender_id = ? THEN cm.receiver_id
        ELSE cm.sender_id
      END AS other_user,
      COALESCE(unread.unread_count, 0) AS unread_count
    FROM chat_messages cm
    INNER JOIN (
      SELECT
        LEAST(sender_id, receiver_id) AS user_a,
        GREATEST(sender_id, receiver_id) AS user_b,
        MAX(id) AS max_id
      FROM chat_messages
      WHERE sender_id = ? OR receiver_id = ?
      GROUP BY
        LEAST(sender_id, receiver_id),
        GREATEST(sender_id, receiver_id)
    ) latest
      ON cm.id = latest.max_id
    LEFT JOIN (
      SELECT
        sender_id,
        COUNT(*) AS unread_count
      FROM chat_messages
      WHERE receiver_id = ?
        AND is_read = 0
      GROUP BY sender_id
    ) unread
      ON unread.sender_id = CASE
        WHEN cm.sender_id = ? THEN cm.receiver_id
        ELSE cm.sender_id
      END
    ORDER BY cm.sent_at DESC
  `;

  db.query(sql, [userId, userId, userId, userId, userId], (err, rows) => {
    if (err) {
      console.error('❌ Error fetching conversations:', err);
      return res.status(500).json({
        error: 'Database fetch failed',
        details: err.message,
      });
    }

    return res.json({
      conversations: rows,
    });
  });
});


app.get("/api/user-preps-reviewlist", (req, res) => {
  const sql = `
    SELECT *
    FROM user_preps_reviewlist
    ORDER BY updated_at DESC
  `;

  db.query(sql, (err, rows) => {
    // Nothing saved yet by anyone: no preferences, not a failure.
    if (err?.code === "ER_NO_SUCH_TABLE") return res.json({ data: [] });
    if (err) {
      return res.status(500).json({
        error: "Database fetch failed",
        details: err.message,
      });
    }

    return res.json({
      data: rows,
    });
  });
});

app.post("/api/user-preps-reviewlist", (req, res) => {
  const {
    ratingLevelMin,
    ratingLevelMax,
    ground,
    distance,
    age,
    user,
  } = req.body;

  if (
    ratingLevelMin === undefined ||
    ratingLevelMax === undefined ||
    !ground ||
    distance === undefined ||
    age === undefined ||
    !user
  ) {
    return res.status(400).json({
      error: "All fields are required",
    });
  }

  const sql = `
    INSERT INTO user_preps_reviewlist (
      rating_level_min,
      rating_level_max,
      ground,
      distance,
      age,
      \`User\`
    )
    VALUES (?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      rating_level_min = VALUES(rating_level_min),
      rating_level_max = VALUES(rating_level_max),
      ground = VALUES(ground),
      distance = VALUES(distance),
      age = VALUES(age),
      updated_at = CURRENT_TIMESTAMP
  `;

  const values = [
    ratingLevelMin,
    ratingLevelMax,
    ground,
    distance,
    age,
    user,
  ];

  db.query(sql, values, (err, result) => {
    if (err) {
      return res.status(500).json({
        error: "Database write failed",
        details: err.message,
      });
    }

    return res.status(200).json({
      message: "Preferences saved successfully",
      insertId: result.insertId,
    });
  });
});


// ---------------------------------------------------------------------------
// France
//
// French racing is scraped from France Galop and fetched from PMU, merged, and
// promoted into APIData_Table2 alongside the Timeform form. The pipeline lives
// in ./france as ES modules and is imported lazily, so a problem there cannot
// stop this server booting and cheerio is only loaded when France actually runs.
//
// Two deliberate defaults, because this writes to the production database:
//
//   - The schedule is OFF unless FRANCE_CRON=on. Merging this file should not
//     start writing rows on its own.
//   - Schema changes are an explicit call, never automatic at boot. Promotion
//     needs four columns on APIData_Table2; POST /api/france/schema adds them.
//
// Guard the write routes in production by setting FRANCE_ADMIN_TOKEN; requests
// must then carry a matching x-admin-token header.
// ---------------------------------------------------------------------------

let _france = null;
async function loadFrance() {
  if (!_france) {
    const [ingest, store, racecards] = await Promise.all([
      import("./france/ingest.mjs"),
      import("./france/store.mjs"),
      import("./france/racecards.mjs"),
      import("./france/sportingLife.mjs"),
    ]).then(([i, st, rc, sl]) => [i, st, { ...rc, ...sl }]);
    _france = { ...ingest, ...store, ...racecards, store: new store.FranceStore() };
  }
  return _france;
}

function franceAdminOk(req) {
  const expected = process.env.FRANCE_ADMIN_TOKEN;
  if (!expected) return true; // unguarded unless a token is configured
  return req.get("x-admin-token") === expected;
}

function requireFranceAdmin(req, res) {
  if (franceAdminOk(req)) return true;
  res.status(401).json({ error: "x-admin-token required" });
  return false;
}

const FRANCE_ISO = /^\d{4}-\d{2}-\d{2}$/;

// Adds the columns APIData_Table2 needs and creates the France-owned tables.
// Safe to call repeatedly: every step checks before it acts.
app.post('/api/france/schema', async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const { store } = await loadFrance();
    res.status(200).json({ ok: true, ...(await store.ensureSchema()) });
  } catch (err) {
    console.error("[france] schema:", err);
    res.status(500).json({ error: err.message });
  }
});

// Run an ingest. Body: {day} | {date} | {from,to}, plus optional {dryRun}.
//
// A dry run does the whole pipeline -- fetch, merge, identity resolution
// against real candidates -- and stops before writing to APIData_Table2, so
// the counts it reports are the counts a live run would produce.
app.post('/api/france/ingest', async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;

  const { day, date, from, to, dryRun = false } = req.body || {};
  try {
    const france = await loadFrance();
    const opts = { dryRun: Boolean(dryRun), log: (m) => console.log("[france]", m) };

    if (from && to) {
      if (!FRANCE_ISO.test(from) || !FRANCE_ISO.test(to)) {
        return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
      }
      const days = await france.backfill(france.store, from, to, opts);
      const runners = days.reduce((n, d) => n + (d.promoted?.inserted || 0), 0);
      return res.status(200).json({ ok: true, days: days.length, runners, results: days });
    }

    if (date) {
      if (!FRANCE_ISO.test(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" });
      return res.status(200).json({ ok: true, ...(await france.ingestDate(france.store, date, opts)) });
    }

    const target = day || "today";
    if (!france.DAYS.includes(target)) {
      return res.status(400).json({ error: `day must be one of ${france.DAYS.join(", ")}` });
    }
    return res.status(200).json({ ok: true, ...(await france.ingestDay(france.store, target, opts)) });
  } catch (err) {
    console.error("[france] ingest:", err);
    res.status(500).json({ error: err.message });
  }
});

// Re-pull the recent past. Not optional in practice: French results are amended
// after the fact, so a single pass at result time drifts from the official record.
app.post('/api/france/reconcile', async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const france = await loadFrance();
    const days = Number(req.body?.days) || 7;
    const results = await france.reconcile(france.store, days, {
      log: (m) => console.log("[france]", m),
    });
    res.status(200).json({ ok: true, days: results.length, results });
  } catch (err) {
    console.error("[france] reconcile:", err);
    res.status(500).json({ error: err.message });
  }
});

// Pulls the declared French cards for a date (or a span) into
// RacesAndEntries, which is what the Racecards page reads. The British feed
// has never carried France, so without this there is no French fixture on
// that page at all. Body: {date} | {from,to} | {days}, days counting forward
// from today -- PMU publishes several days ahead.
app.post('/api/france/racecards/ingest', async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;

  const { date, from, to, days } = req.body || {};
  const isoOf = (d) => d.toISOString().slice(0, 10);

  let dates = [];
  if (date) {
    if (!FRANCE_ISO.test(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    dates = [date];
  } else if (from && to) {
    if (!FRANCE_ISO.test(from) || !FRANCE_ISO.test(to)) {
      return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
    }
    for (let d = new Date(`${from}T12:00:00Z`); isoOf(d) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(isoOf(d));
    }
  } else {
    const n = Math.min(Math.max(Number(days) || 3, 1), 10);
    for (let i = 0; i < n; i += 1) {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + i);
      dates.push(isoOf(d));
    }
  }

  try {
    const france = await loadFrance();
    const results = [];
    for (const iso of dates) {
      const { rows, fromSportingLife } = await france.fetchAllCardsForDate(iso, {
        log: (m) => console.log("[france:cards]", m),
      });
      const written = await france.store.writeRacecards(rows);
      results.push({ date: iso, runners: rows.length, fromSportingLife, ...written });
    }
    const runners = results.reduce((n, r) => n + r.inserted, 0);
    res.status(200).json({ ok: true, dates: dates.length, runners, results });
  } catch (err) {
    console.error("[france] racecards:", err);
    res.status(500).json({ error: err.message });
  }
});

// Rebuilds France's own rows in APIData_Table2 from France's own staged
// tables, for a window of recent dates. No PMU calls -- see repromote() for
// why this exists and why it is cheap enough to run often.
// Body: {days} (default 10, back from today) or {from,to}; {dryRun:true} to
// report what is missing without writing.
app.post('/api/france/repromote', async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;

  const { days, from, to, dryRun, force } = req.body || {};
  const isoOfDate = (d) => d.toISOString().slice(0, 10);
  let start = from;
  let end = to;
  if (!start || !end) {
    const n = Math.min(Math.max(Number(days) || 10, 1), 60);
    const endD = new Date();
    const startD = new Date();
    startD.setUTCDate(startD.getUTCDate() - (n - 1));
    start = isoOfDate(startD);
    end = isoOfDate(endD);
  }
  if (!FRANCE_ISO.test(start) || !FRANCE_ISO.test(end)) {
    return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
  }

  try {
    const france = await loadFrance();
    const out = await france.repromote(france.store, {
      from: start, to: end, dryRun: Boolean(dryRun), force: Boolean(force),
      log: (m) => console.log("[france:repromote]", m),
    });
    res.status(200).json({ ok: true, ...out });
  } catch (err) {
    console.error("[france] repromote:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/france/stats', async (req, res) => {
  try {
    const { store } = await loadFrance();
    res.status(200).json(await store.stats());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/france/runs', async (req, res) => {
  try {
    const { store } = await loadFrance();
    res.status(200).json({ data: await store.recentRuns(Number(req.query.limit) || 20) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Horses whose identity a person needs to settle -- roughly 8% of runners.
// Typically a name we already hold attached to a different horse.
// One-off cleanup for the duplicate reviews the unguarded insert left behind.
// The guard in queueReview stops new ones; this collapses the existing pile,
// keeping a decided review over a pending one for the same horse and meeting.
app.post('/api/france/reviews/dedupe', async (req, res) => {
  if (!requireFranceAdmin(req, res)) return;
  try {
    const { store } = await loadFrance();
    res.status(200).json({ ok: true, ...(await store.dedupeReviews()) });
  } catch (err) {
    console.error("[france] review dedupe:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/france/reviews', async (req, res) => {
  try {
    const { store } = await loadFrance();
    res.status(200).json({ data: await store.pendingReviews(Number(req.query.limit) || 100) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// French racing as it now sits in APIData_Table2. This is the join the whole
// exercise was for: the same table, the same shape, so the horse, sire and dam
// pages pick French form up without knowing where it came from.
// French RESULTS for a date -- the runners and their finishing positions.
// Kept at this path because the frontend already calls it; the declared
// cards ahead of the racing are RacesAndEntries, written by the route below.
//
// The filter said 'FR' where every French row is written 'FRA', so this
// route answered every request with an empty list.
app.get('/api/france/racecards', (req, res) => {
  const { date, from, to, courseName } = req.query;
  const where = ["a.raceCountry = 'FRA'"];
  const params = [];

  // Filter meetingDate by range rather than wrapping it in DATE(). The column
  // holds "YYYY-MM-DD 00:00:00" strings, and a function around it makes
  // idx_country_date unusable -- the index added in #12 so exactly this lookup
  // would not scan a table with millions of rows going back to 2006. Every
  // other query on this table filters the same way.
  if (date) {
    if (!FRANCE_ISO.test(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    where.push("a.meetingDate BETWEEN ? AND ?");
    params.push(`${date} 00:00:00`, `${date} 23:59:59`);
  } else if (from && to) {
    if (!FRANCE_ISO.test(from) || !FRANCE_ISO.test(to)) {
      return res.status(400).json({ error: "from and to must be YYYY-MM-DD" });
    }
    where.push("a.meetingDate BETWEEN ? AND ?");
    params.push(`${from} 00:00:00`, `${to} 23:59:59`);
  } else {
    return res.status(400).json({ error: "Provide date, or from and to" });
  }

  if (courseName) {
    where.push("a.courseName = ?");
    params.push(String(courseName).trim());
  }

  db.query(
    `SELECT a.* FROM APIData_Table2 a
      WHERE ${where.join(" AND ")}
      ORDER BY a.courseName, a.raceNumber, a.positionOfficial
      LIMIT 5000`,
    params,
    (err, rows) => {
      if (err) {
        console.error("[france] racecards:", err);
        return res.status(500).json({ error: "Database error" });
      }
      res.status(200).json({ data: rows });
    },
  );
});

// Sires' and damsires' runners summarised, and the population measured,
// nightly: the reads the expected rating needs, done once with the time
// they take instead of on a request that cannot wait for them. The names
// are the ones the routes were asked for (breeding/summaries.mjs).
let lastNightly = null;
{
  const cron = require("node-cron");
  const run = async (why) => {
    lastNightly = { why, startedAt: new Date().toISOString() };
    try {
      const { rebuildSummaries, NIGHTLY_HINT } = await loadSummaries();
      const baselineStarted = Date.now();
      const baseline = await measureBaseline();
      lastNightly.baseline = baseline ? { n: baseline.n, mean: baseline.mean, grades: baseline.grades } : null;
      lastNightly.baselineMs = Date.now() - baselineStarted;
      lastNightly.baselineWalk = baseline ? breedingBaselineWalk : null;
      // Kept, so a morning's check reads why rather than inferring it.
      if (!baseline) lastNightly.baselineError = breedingBaselineFailure ?? { error: "no measurement" };
      if (baseline) forgetPopulationBodies();
      const worldwide = await worldwidePopulation({ fresh: true, hint: "/*+ MAX_EXECUTION_TIME(180000) */" }).catch((err) => {
        console.warn("[summaries] worldwide population not recounted:", err.message);
        return null;
      });
      lastNightly.worldwide = worldwide ? { n: worldwide.n, stakesWinners: worldwide.stakesWinners, complete: worldwide.complete } : null;
      const out = await rebuildSummaries(runQuery, (kind, key) => readGroupLive(kind, key, NIGHTLY_HINT), {
        log: { log: (m) => console.log("[summaries]", m), warn: (m) => console.warn("[summaries]", m) },
      });
      console.log(`[summaries] ${why}:`, JSON.stringify(out));
      lastNightly.summaries = out;
      // The distance index last: the one walk of its table, in the night
      // rather than in front of the first page of the morning.
      await buildDistanceIndex().catch((err) => console.warn("[summaries] distance index not rebuilt:", err.message));
    } catch (err) {
      console.error(`[summaries] ${why} failed:`, err.message);
      lastNightly.error = err.message;
    }
    lastNightly.finishedAt = new Date().toISOString();
  };
  cron.schedule("50 2 * * *", () => run("nightly"), { timezone: "Europe/London" });
}

/** Every cached body that carries the population: emptied when it is re-measured. */
function forgetPopulationBodies() {
  mareSideCache.clear();
}

/**
 * The population measured now, on the user's say-so.
 *
 * The nightly pass is the rule: the walk of two seasons of the results
 * table slows every other read while it runs. But the September figure the
 * pages fell back on (85.3) was measured before ratings were restricted to
 * the flat, with jumps figures in it, and every outlook was read against
 * it; it was re-done on the flat today rather than tonight (23 October 2026: "re-do this, restricted to the flat."). The
 * caller says `confirm=flat` to show they know the cost; one measurement
 * at a time, and not within six hours of the last unless forced.
 */
let lastMeasure = null;
const MEASURE_AGAIN_MS = 6 * 60 * 60 * 1000;
app.post("/api/breeding/population/measure", async (req, res) => {
  if (req.query.confirm !== "flat") {
    return res.status(400).json({ error: "add ?confirm=flat: this walks two seasons of the results table and slows the site while it runs" });
  }
  // The worldwide file's count alone, with the night's cap, when a request
  // cannot finish it: a minute rather than a six-minute walk.
  if (req.query.what === "worldwide") {
    const startedAt = new Date().toISOString();
    worldwidePopulation({ fresh: true, hint: "/*+ MAX_EXECUTION_TIME(180000) */" })
      .then((value) => {
        lastMeasure = { ...(lastMeasure ?? {}), worldwide: { startedAt, finishedAt: new Date().toISOString(), n: value?.n, stakesWinners: value?.stakesWinners, complete: value?.complete } };
      })
      .catch((err) => {
        lastMeasure = { ...(lastMeasure ?? {}), worldwide: { startedAt, finishedAt: new Date().toISOString(), error: err.message } };
      });
    return res.status(202).json({ counting: "worldwide", startedAt });
  }
  if (breedingBaselineInFlight) return res.status(202).json({ measuring: true, startedAt: lastMeasure?.startedAt ?? null });
  if (breedingBaseline?.value?.measured && Date.now() - breedingBaseline.createdAt < MEASURE_AGAIN_MS && !req.query.force) {
    return res.json({ measured: breedingBaseline.value, at: new Date(breedingBaseline.createdAt).toISOString(), note: "measured within the last six hours; add &force=1 to measure again" });
  }
  lastMeasure = { startedAt: new Date().toISOString(), by: "request" };
  measureBaseline()
    .then((value) => {
      lastMeasure.finishedAt = new Date().toISOString();
      lastMeasure.value = value ? { n: value.n, mean: value.mean, sd: value.sd, median: value.median, grades: value.grades, since: value.since } : null;
      if (!value) lastMeasure.error = breedingBaselineFailure?.error ?? "no measurement";
      lastMeasure.walk = value ? breedingBaselineWalk : null;
      if (value) forgetPopulationBodies();
    })
    .catch((err) => {
      lastMeasure.finishedAt = new Date().toISOString();
      lastMeasure.error = err.message;
    });
  res.status(202).json({ measuring: true, startedAt: lastMeasure.startedAt });
});

/**
 * What the night left, for checking a morning's grades and timings without
 * the logs: the population's lines and when they were measured, the stored
 * summaries by kind, the distance index and the charts list, and how the
 * last nightly run went on this process.
 */
app.get("/api/breeding/nightly", async (req, res) => {
  try {
    const { readBaseline, SUMMARY_TABLE } = await loadSummaries();
    const [baseline, kinds] = await Promise.all([
      readBaseline(runQuery).catch(() => null),
      runQuery(
        `SELECT kind, COUNT(*) AS asked, SUM(body IS NOT NULL) AS built, SUM(timed_out = 1) AS timedOut,
                MAX(built_at) AS lastBuilt, MAX(asked_at) AS lastAsked
           FROM ${SUMMARY_TABLE} GROUP BY kind`,
        [],
      ).catch(() => []),
    ]);
    res.json({
      now: new Date().toISOString(),
      baseline: baseline
        ? { n: baseline.n, mean: baseline.mean, sd: baseline.sd, median: baseline.median, grades: baseline.grades, since: baseline.since, builtAt: baseline.builtAt ? new Date(baseline.builtAt).toISOString() : null }
        : null,
      inMemory: await populationBaseline(),
      summaries: kinds.map((k) => ({
        kind: k.kind,
        asked: Number(k.asked) || 0,
        built: Number(k.built) || 0,
        timedOut: Number(k.timedOut) || 0,
        lastBuilt: k.lastBuilt ?? null,
        lastAsked: k.lastAsked ?? null,
      })),
      distanceIndex: distanceIndex
        ? { sires: distanceIndex.sires, rows: distanceIndex.rows, tookMs: distanceIndex.tookMs, at: new Date(distanceIndex.at).toISOString() }
        : { building: Boolean(distanceIndexInFlight) },
      grids: gridsCache ? { count: gridsCache.body.count, at: new Date(gridsCache.at).toISOString() } : null,
      damsireCrosses: damsireCrossCache.size,
      runnerReads: runnerReads.state(),
      lastNightly,
      lastMeasure,
      measuring: Boolean(breedingBaselineInFlight),
      worldwide: worldwideBaseline ? { ...worldwideBaseline.value, at: new Date(worldwideBaseline.createdAt).toISOString() } : null,
    });
  } catch (err) {
    console.error("breeding nightly status failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/* ------------------------------------------------------------------ */
/* The stallion forecast (breeding/forecast.mjs)                       */
/* ------------------------------------------------------------------ */

// Young sires' runners at 80, 90 and 100 against the par for a sire at the
// same stage, and next season's call. The results table is walked a month
// at a time into a table of its own; the forecast is worked out from that
// and kept in the population table, so a restart serves the last one at
// once. The walk is resumable: each month is written as it is read.
const loadForecast = () => import("./breeding/forecast.mjs");
loadForecast()
  .then(({ CREATE_PERIODS }) => runQuery(CREATE_PERIODS, []))
  .catch((err) => console.warn("forecast table:", err.message));

let sireForecast = null;
let sireForecastRead = false;
let forecastJob = null;
let forecastLast = null;

/**
 * Each horse's latest Timeform master-rating symbol, where the scraper has
 * kept them (timeform_symbols, written beside the results since the change
 * that keeps them). Null when the table is not there yet.
 */
async function timeformSymbols() {
  try {
    const { horseKey } = await loadSummaries();
    const since = new Date();
    since.setUTCFullYear(since.getUTCFullYear() - 1);
    const rows = await runQuery(
      `SELECT /*+ MAX_EXECUTION_TIME(60000) */ horseName, YEAR(foalingDate) AS fy, preRaceMasterSymbol AS sym, meetingDate
         FROM timeform_symbols
        WHERE meetingDate >= ?
        ORDER BY meetingDate`,
      [since.toISOString().slice(0, 10)],
    );
    const out = new Map();
    let first = null;
    for (const r of rows) {
      const key = horseKey(r.horseName, Number(r.fy) || 0);
      out.set(key, String(r.sym ?? "").trim());
      first ??= r.meetingDate;
    }
    return { map: out, since: first ? new Date(first).toISOString().slice(0, 10) : null };
  } catch (err) {
    if (!/doesn't exist|no such table|ER_NO_SUCH_TABLE/i.test(err.message)) console.warn("forecast: symbols not read:", err.message);
    return null;
  }
}

/** The forecast worked out again from the periods held, kept, and served from now on. */
async function rebuildForecast() {
  const { readSeasons, buildForecast, FORECAST_ID } = await loadForecast();
  const { writeBaseline } = await loadSummaries();
  const started = Date.now();
  const seasons = await readSeasons(runQuery);
  const symbols = await timeformSymbols();
  const body = buildForecast(seasons, { symbols: symbols?.map ?? null, symbolsSince: symbols?.since ?? null, symbolsCount: symbols?.map?.size ?? null });
  if (!body) return null;
  body.tookMs = Date.now() - started;
  sireForecast = { at: Date.now(), value: body };
  await writeBaseline(runQuery, body, FORECAST_ID).catch((err) => console.warn("forecast not kept:", err.message));
  console.log(`[forecast] built: ${body.sires.length} sires, seasons ${body.seasonsHeld[0]}-${body.seasonsHeld.at(-1)}, ${body.tookMs}ms`);
  return body;
}

/**
 * The walk, then the forecast. One at a time: a second caller gets the
 * running job. `maxSlices` bounds the months read this time; whatever is
 * left is read next time, newest first.
 */
function runForecast({ maxSlices = 14, why = "request" } = {}) {
  if (forecastJob) return forecastJob.promise;
  const state = { why, startedAt: new Date().toISOString(), maxSlices, progress: null };
  const promise = Promise.all([loadForecast(), loadMating()])
    .then(([{ walkPeriods }, { FLAT_RUN }]) =>
      walkPeriods(runQuery, {
        flatRun: FLAT_RUN,
        maxSlices,
        isTimeout: isQueryTimeoutError,
        log: { log: (m) => console.log("[forecast]", m) },
        progress: (p) => {
          state.progress = p;
        },
      }),
    )
    .then(async (walk) => {
      state.walk = { done: walk.done.length, remaining: walk.remaining, slices: walk.slices, tookMs: walk.tookMs, periods: walk.done.map((d) => d.period) };
      const body = await rebuildForecast();
      state.sires = body?.sires?.length ?? 0;
      return body;
    })
    .catch((err) => {
      console.error(`[forecast] ${why} failed:`, err.message);
      state.error = err.message;
      state.slice = err.slice ?? null;
      return null;
    })
    .finally(() => {
      state.finishedAt = new Date().toISOString();
      forecastLast = state;
      forecastJob = null;
    });
  forecastJob = { state, promise };
  return promise;
}

/** The forecast in hand: memory, else the one kept, read once after a start. */
async function currentForecast() {
  if (sireForecast) return sireForecast.value;
  if (!sireForecastRead) {
    sireForecastRead = true;
    try {
      const [{ readBaseline }, { FORECAST_ID }] = await Promise.all([loadSummaries(), loadForecast()]);
      const kept = await readBaseline(runQuery, FORECAST_ID);
      if (kept?.sires) sireForecast = { at: kept.builtAt ?? Date.now(), value: kept };
    } catch (err) {
      sireForecastRead = false;
      console.warn("forecast: kept copy not read:", err.message);
    }
  }
  return sireForecast?.value ?? null;
}

/**
 * The forecast. `sires=A|B` keeps those sires only (a mare's Matings asks
 * for the stallions in her pool); par, the carry-over and the rules always
 * come with it. 503 while the first walk has not finished.
 */
app.get("/api/breeding/forecast", async (req, res) => {
  try {
    const body = await currentForecast();
    if (!body) {
      return res.status(503).json({ error: "the forecast is being built", code: "FORECAST_BUILDING", walking: Boolean(forecastJob), progress: forecastJob?.state?.progress ?? null });
    }
    let sires = body.sires;
    if (req.query.sires) {
      const { parseSireList } = await import("./breeding/sires.mjs");
      const want = new Set(parseSireList(req.query.sires, { max: 400 }).map((n) => n.normalize("NFD").replace(/[̀-ͯ]/g, "")));
      sires = sires.filter((s) => want.has(s.key));
    }
    res.set("Cache-Control", "public, max-age=300");
    // The season-by-season history is the commercial forecast's input, not the page's.
    const { history, ...rest } = body;
    res.json({ ...rest, sires, ...(req.query.history === "1" ? { history } : {}) });
  } catch (err) {
    console.error("forecast failed:", err.message);
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/** What the walk holds and how the last run went. */
app.get("/api/breeding/forecast/status", async (req, res) => {
  try {
    const { heldPeriods } = await loadForecast();
    const held = await heldPeriods(runQuery);
    const body = sireForecast?.value ?? null;
    res.json({
      now: new Date().toISOString(),
      periods: held,
      horses: held.reduce((a, p) => a + p.horses, 0),
      running: forecastJob?.state ?? null,
      last: forecastLast,
      forecast: body ? { builtAt: body.builtAt, season: body.season, through: body.through, sires: body.sires.length, seasonsHeld: body.seasonsHeld, symbols: body.symbols, tookMs: body.tookMs } : null,
    });
  } catch (err) {
    res.status(500).json({ error: "database error", detail: err.message });
  }
});

/**
 * Walk on the user's say-so: `confirm=walk`, and `slices` months at most
 * (the backfill is about two hundred; a month takes a minute or so and
 * slows other reads a little while it runs). `rebuild=1` works the
 * forecast out again from what is held, reading nothing.
 */
app.post("/api/breeding/forecast/walk", async (req, res) => {
  if (req.query.rebuild) {
    rebuildForecast().catch((err) => console.warn("forecast rebuild failed:", err.message));
    return res.status(202).json({ rebuilding: true });
  }
  if (req.query.confirm !== "walk") {
    return res.status(400).json({ error: "add ?confirm=walk: this reads the results table a month at a time and slows other reads while it runs" });
  }
  if (forecastJob) return res.status(202).json({ walking: true, state: forecastJob.state });
  const maxSlices = Math.max(1, Math.min(400, Number(req.query.slices) || 24));
  runForecast({ maxSlices, why: "request" });
  res.status(202).json({ walking: true, maxSlices, startedAt: forecastJob?.state?.startedAt ?? null });
});

/**
 * The commercial forecast (breeding/commercial.mjs): where each sire's
 * European yearling prices are heading, fitted on how past sires' prices
 * moved with their Timeform scores, and the market's line a mare's fee
 * sweet spot is read on. Worked out from the sales index and the stallion
 * forecast in memory, kept until either is rebuilt.
 */
let commercialCache = null;
app.get("/api/breeding/commercial", async (req, res) => {
  try {
    const inputs = await (await sales()).commercialInputs({ region: "EU" });
    const forecast = await currentForecast();
    if (!forecast) return res.status(503).json({ error: "the stallion forecast is being built", code: "FORECAST_BUILDING" });
    const stamp = `${inputs.builtAt}|${forecast.builtAt}`;
    if (commercialCache?.stamp !== stamp) {
      const { buildCommercial } = await import("./breeding/commercial.mjs");
      const t0 = Date.now();
      const body = buildCommercial({
        yearlings: inputs.yearlings,
        foals: inputs.foals,
        cells: inputs.cells,
        lines: inputs.lines,
        history: forecast.history ?? {},
        current: forecast.sires ?? [],
        fees: inputs.fees,
        runners: inputs.runners,
      });
      body.tookMs = Date.now() - t0;
      body.inputs = { sales: inputs.builtAt, forecast: forecast.builtAt, historyHeld: Boolean(forecast.history) };
      commercialCache = { stamp, body };
    }
    res.set("Cache-Control", "public, max-age=300");
    res.json(commercialCache.body);
  } catch (err) {
    salesError(res, "commercial forecast", err);
  }
});

// Each morning, after the scraper has written the night's results: the last
// two months read again, and as much of the backfill as fits.
{
  const cron = require("node-cron");
  cron.schedule("40 6 * * *", () => runForecast({ maxSlices: 14, why: "morning" }), { timezone: "Europe/London" });
}

// Trainer uplift moves, weekly on Monday morning -- a full walk of the
// results table, so not worth running daily.
{
  const cron = require("node-cron");
  cron.schedule("10 4 * * 1", async () => {
    try {
      const tu = await loadTrainerUplift();
      const out = await tu.rebuildAll(db, { log: (m) => console.log("[trainer-uplift]", m) });
      console.log("[trainer-uplift] weekly rebuild:", JSON.stringify(out));
    } catch (err) {
      console.error("[trainer-uplift] weekly rebuild failed:", err.message);
    }
  }, { timezone: "Europe/London" });
}

// Track pars refresh, daily before the morning. Independent of the France
// gate -- these tables serve the Ratings pages whatever the France schedule
// is doing.
{
  const cron = require("node-cron");
  cron.schedule("40 3 * * *", async () => {
    try {
      const { rebuildTrackPars } = await loadTrackPars();
      const out = await rebuildTrackPars(db);
      console.log("[track-pars] daily rebuild:", JSON.stringify(out));
      const { buildTrainerForm } = await loadTrainerForm();
      const form = await buildTrainerForm(db);
      console.log("[trainer-form] daily rebuild:", JSON.stringify(form));
      const { buildTrainerFormFrance } = await loadTrainerFormFrance();
      console.log("[trainer-form-fr] daily rebuild:", JSON.stringify(await buildTrainerFormFrance(db)));
    } catch (err) {
      console.error("[track-pars] daily rebuild failed:", err.message);
    }
  }, { timezone: "Europe/London" });
}

// Nick statistics, nightly. A full pass over the worldwide file joined
// through the parent map: seconds of work, but the sort of query that has no
// business happening while somebody waits for a page. Skipped while the
// worldwide table is still filling, for the same reason the population
// baseline is: a partial file is not a smaller world, it is the best horses
// of 2014.
{
  const cron = require("node-cron");
  const rebuild = async (why) => {
    try {
      const { EXPECTED_ROWS } = await loadHorses();
      const [row] = await runQuery("SELECT COUNT(*) AS n FROM breeding_horses", []);
      if (Number(row?.n ?? 0) < EXPECTED_ROWS) {
        return console.log(`[nicks] ${why}: worldwide file is still filling (${row?.n ?? 0}), skipping`);
      }
      const { rebuildNickStats } = await loadNicks();
      const out = await rebuildNickStats(runQuery, {
        log: { log: (m) => console.log("[nicks]", m), warn: (m) => console.warn("[nicks]", m) },
      });
      console.log(`[nicks] ${why} rebuild:`, JSON.stringify(out));
      damsireCrossCache.clear();

      // The parent map is now as complete as it is going to get tonight, so
      // this is the moment to fill the second side of it and re-index the
      // stakes winners. Second, and in its own try, because it is the more
      // expensive of the two and the crosses are the figure the reports
      // actually quote: a stakes index that fails must not cost us those.
      try {
        const { rebuildStakesPedigrees } = await loadLineage();
        const lin = await rebuildStakesPedigrees(runQuery, {
          log: { log: (m) => console.log("[lineage]", m), warn: (m) => console.warn("[lineage]", m) },
        });
        console.log(`[lineage] ${why} rebuild:`, JSON.stringify(lin));
      } catch (err) {
        console.error(`[lineage] ${why} rebuild failed:`, err.message);
      }
    } catch (err) {
      console.error(`[nicks] ${why} rebuild failed:`, err.message);
    }
  };

  cron.schedule("20 3 * * *", () => rebuild("nightly"), { timezone: "Europe/London" });

  // And once after a cold start, so a fresh database does not wait until
  // three in the morning to answer its first cross.
  //
  // Both tables are checked, not just the first. The day a build carrying the
  // stakes index is deployed, `nick_stats` is already there from the night
  // before and `sw_ancestors` is not — so a check on the crosses alone would
  // decide there was nothing to do, and every similar-winners request would
  // answer "not built on this server yet" until the small hours. Where only
  // the index is missing, only the index is built: the crosses are the more
  // expensive half and they are already right.
  setTimeout(async () => {
    const present = async (table) =>
      (
        await runQuery(
          `SELECT 1 AS present FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
          [table],
        ).catch(() => [])
      ).length > 0;

    if (!(await present("nick_stats"))) return rebuild("first");
    if (await present("sw_ancestors")) return undefined;
    try {
      const { rebuildStakesPedigrees } = await loadLineage();
      const out = await rebuildStakesPedigrees(runQuery, {
        log: { log: (m) => console.log("[lineage]", m), warn: (m) => console.warn("[lineage]", m) },
      });
      console.log("[lineage] first rebuild:", JSON.stringify(out));
    } catch (err) {
      console.error("[lineage] first rebuild failed:", err.message);
    }
    return undefined;
  }, 10 * 60 * 1000).unref?.();
}

// The schedule. Europe/Paris throughout, because that is what the fixture list
// is published in.
if (String(process.env.FRANCE_CRON || "").toLowerCase() === "on") {
  const cron = require("node-cron");
  const paris = { timezone: "Europe/Paris" };
  const run = (label, fn) => async () => {
    try {
      const france = await loadFrance();
      await fn(france);
    } catch (err) {
      console.error(`[france] scheduled ${label} failed:`, err.message);
    }
  };

  // Tomorrow's card, once declarations have published.
  cron.schedule("30 18 * * *", run("tomorrow", (f) => f.ingestDay(f.store, "tomorrow")), paris);

  // Today, through the afternoon and evening, picking up results as they settle.
  cron.schedule("*/30 12-23 * * *", run("today", (f) => f.ingestDay(f.store, "today")), paris);

  // Yesterday, after everything has settled.
  cron.schedule("15 1 * * *", run("yesterday", (f) => f.ingestDay(f.store, "yesterday")), paris);

  // And the last week again, to catch amendments.
  cron.schedule("0 2 * * *", run("reconcile", (f) => f.reconcile(f.store, 7)), paris);

  // The same week once more, before the working day.
  //
  // Not redundant: something else that maintains APIData_Table2 refreshes a
  // recent window overnight, and its delete is not scoped by sourceSystem, so
  // it takes the French rows with it. On 29 August the French results for the
  // 25th, 26th and 27th were gone by morning -- 384 rows -- while that date's
  // Timeform count had grown, which is what gave it away. Until that delete
  // learns to leave other sources alone, this pass puts France back before
  // anyone looks.
  cron.schedule("30 8 * * *", run("morning reconcile", (f) => f.reconcile(f.store, 7)), paris);

  // Put back whatever the other writer removed, every hour.
  //
  // A day that still has all its rows costs one COUNT, so this is nearly free
  // on a normal hour and repairs a wiped day within one. It reads from
  // France's own staged tables, so it never calls PMU and cannot conflict
  // with an ingest for new data.
  cron.schedule("20 * * * *", run("repromote", (f) =>
    f.repromote(f.store, { days: 10, log: (m) => console.log("[france:repromote]", m) })), paris);

  // Declared cards for the days ahead, every two hours through the day.
  //
  // PMU publishes a weekend's big cards in stages and at no fixed hour: on
  // Thursday 1 October 2026 at 08:30 Saturday's programme held Amiens and
  // Beaumont but not Longchamp, while Racing Post already showed the Arc
  // Saturday field. Read only at 07:00 and 19:00, a card that published at
  // 09:00 sat out of the Tracker for ten hours. Five days covers a Thursday
  // look at an Arc Sunday. Each pass replaces a date's French rows, so a
  // re-read also drops a withdrawn runner.
  //
  // A meeting PMU has not published yet is filled from Sporting Life, and PMU
  // replaces it once it does (france/sportingLife.mjs).
  const cards = (f) => f.fetchAllCardsForDate
    ? Promise.all([0, 1, 2, 3, 4].map(async (offset) => {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() + offset);
        const iso = d.toISOString().slice(0, 10);
        const { rows } = await f.fetchAllCardsForDate(iso, {
          log: (m) => console.log("[france:cards]", m),
        });
        return f.store.writeRacecards(rows);
      }))
    : null;
  cron.schedule("0 7-21/2 * * *", run("racecards", cards), paris);

  console.log("[france] schedule active (Europe/Paris)");
} else {
  console.log("[france] schedule off — set FRANCE_CRON=on to enable");
}

// ---------------------------------------------------------------------------
// BlandfordAI - the conversational surface over the platform's data.
//
// The browser holds no credentials and talks to no model provider: it POSTs a
// conversation here, and this process runs the model with a read-only view of
// the warehouse. The Anthropic key lives in this service's environment and
// never leaves it.
//
// The reply streams back as Server-Sent Events rather than one JSON body,
// because a question that needs four queries answered takes tens of seconds
// and a spinner for that long reads as a hang.
//
// The agent module is loaded on first use, the way the France and reports
// modules are, so a service without the key set still boots and serves every
// other route.
// ---------------------------------------------------------------------------
const loadAiAgent = () => import("./ai/agent.mjs");

// Horse Catalog: shared Claude client, Sports API and server-side PDF generation.
app.post("/api/ai/horse-catalog", express.json({ limit: "16kb" }),
  require("./horseCatalog.cjs").createHandler({ loadAiAgent }));




/**
 * What the AI can read.
 *
 * It used to be exactly `validTables`, the generic `/api/:table` allow-list,
 * and that left the assistant unable to answer questions about several of the
 * product's own features: the Review List, the Client List and the notification
 * history are all real tables that route through hand-written endpoints rather
 * than the generic one, so they were never on that list.
 *
 * They get their own list rather than being appended to `validTables`, because
 * those two lists answer different questions. `validTables` is "what may anyone
 * fetch wholesale over REST"; this is "what may the assistant read on behalf of
 * a signed-in member of the team". Widening the first to fix the second would
 * have opened a public, unauthenticated route onto every user's client list.
 *
 * Note what this does and does not scope. The assistant reads these tables as
 * the team, not as one user: it can see any user's tracker, review list or
 * clients, in the same way that the sharing features already let colleagues see
 * each other's. It cannot write to any of them - `sqlGuard` allows SELECT and
 * nothing else.
 */
const AI_EXTRA_TABLES = [
  // Review List
  "review_horses", "review_horse_actions", "review_conditions", "review_rule_preferences",
  // Client List
  "bloodstock_clients",
  // What the user has been told, and when
  "notifications", "daily_notifications_all_users",
  // Entry feeds the generic route does not carry
  "DeclarationsTracking", "EntriesTracking",
  // The broodmare band, and the tables the mating reports are written from
  "my_mares", "mare_seasons", "mating_plans", "mare_foals",
  "nick_stats", "horse_parents",
  // Sale results: every lot of every sale held (sales/store.mjs). The
  // assistant reads the summary figures through sales_history; the table is
  // here for buyers, vendors and one sale's lots.
  "sale_lots",
];

const aiAllowedTables = () => [...new Set([...validTables, ...AI_EXTRA_TABLES])];

app.get("/api/ai/status", async (req, res) => {
  try {
    const agent = await loadAiAgent();
    res.json({
      available: Boolean(process.env.ANTHROPIC_API_KEY),
      model: agent.MODEL,
      effort: agent.EFFORT,
      tables: aiAllowedTables().length,
      limits: agent.AI_LIMITS,
      // The published datasets held in memory, with when each was last read.
      datasets: agent.datasetCacheStatus(),
      // Reported so a key that is set but unusable is visible here rather than
      // only as a 400 on somebody's first question. Whether the key itself
      // carries a workspace is not something this service can see, so this
      // says what is configured, not whether it is sufficient.
      workspace: process.env.ANTHROPIC_WORKSPACE_ID ? "set" : "not set",
      // Which web tools the next question gets. A tool the Anthropic
      // organisation has switched off is listed under `refused` with the
      // reason, rather than being discovered only as an answer without it.
      web: agent.webStatus(),
    });
  } catch (err) {
    res.status(500).json({ available: false, error: err.message });
  }
});

/**
 * Every question put to BlandfordAI is written down, so the assistant can tell
 * one member of the team that another has been asking about the same horse.
 * That connection is the one thing it knows that the warehouse does not.
 */
loadAiAgent()
  .then(() => import("./ai/teamMemory.mjs"))
  .then(({ TEAM_MEMORY_DDL }) => {
    db.query(TEAM_MEMORY_DDL, (err) => {
      if (err) console.error("ai_questions table check failed:", err.message);
    });
  })
  .catch((err) => console.error("ai_questions bootstrap failed:", err.message));

/**
 * Turns in progress, by the id the page gave them, so that "Answer now" can
 * reach the one it means. A turn is listed while its stream is open and
 * forgotten when it closes; the id is the page's own (a UUID) and carries no
 * authority beyond interrupting that one turn.
 */
const aiTurns = new Map();
const AI_TURN_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Stop looking things up and answer with what has been found. The next model
 * call in that turn is made without tools; nothing already running is cut off.
 */
app.post("/api/ai/answer-now", express.json(), (req, res) => {
  const turnId = String(req.body?.turnId || "");
  const turn = AI_TURN_ID.test(turnId) ? aiTurns.get(turnId) : null;
  if (!turn) return res.status(404).json({ error: "No such turn is running." });
  turn.answerNow = true;
  res.json({ ok: true });
});

app.post("/api/ai/chat", express.json({ limit: "2mb" }), async (req, res) => {
  const { messages, userId, turnId } = req.body || {};

  if (!Array.isArray(messages) || !messages.length) {
    return res.status(400).json({ error: "messages must be a non-empty array" });
  }
  // A conversation the client keeps growing is the only thing that grows this
  // request, so it is bounded here rather than left to the model's context.
  if (messages.length > 100) {
    return res.status(400).json({ error: "Conversation too long; start a new chat." });
  }
  for (const m of messages) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) {
      return res.status(400).json({ error: "each message needs role 'user' or 'assistant'" });
    }
  }

  // Recorded before the turn runs, not after: a question that made the
  // assistant fall over is still a question the user asked, and losing it
  // would leave a hole in exactly the conversations worth connecting.
  // Fire-and-forget - nobody's answer waits on the write, and a failure here
  // must never cost them the reply.
  (async () => {
    try {
      const { MAX_QUESTION_CHARS, TEAM_MEMORY_TABLE } = await import("./ai/teamMemory.mjs");
      const last = [...messages].reverse().find((m) => m.role === "user");
      const question = String(last?.content ?? "").trim().slice(0, MAX_QUESTION_CHARS);
      if (!question) return;
      db.query(
        `INSERT INTO \`${TEAM_MEMORY_TABLE}\` (user_id, question) VALUES (?, ?)`,
        [String(userId || "unknown").slice(0, 64), question],
        (err) => { if (err) console.error("[ai] question not recorded:", err.message); },
      );
    } catch (err) {
      console.error("[ai] question not recorded:", err.message);
    }
  })();

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // Railway's edge buffers proxied responses by default, which would hold
    // the whole stream back until the turn ended.
    "X-Accel-Buffering": "no",
  });

  const send = (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`);
  };

  // A closed tab should stop the work, not leave a turn running against the
  // model until it finishes talking to itself.
  //
  // Watch the RESPONSE, not the request. Since Node 16 an IncomingMessage
  // emits "close" as soon as its body has been read, which for a POST is
  // immediately -- aborting every turn before it started and returning an
  // empty 200. res "close" fires either when the reply is finished or when the
  // connection is dropped, and writableEnded tells those two apart.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  // Some proxies drop an idle connection; a comment line every 15s is not an
  // event to the client and keeps it open while the model thinks.
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, 15000);

  const turn = { answerNow: false };
  const turnKey = typeof turnId === "string" && AI_TURN_ID.test(turnId) ? turnId : null;
  if (turnKey) aiTurns.set(turnKey, turn);

  let agentModule = null;
  try {
    const agent = await loadAiAgent();
    agentModule = agent;
    const result = await agent.runTurn({
      messages,
      userId,
      db,
      allowedTables: aiAllowedTables(),
      emit: send,
      signal: abort.signal,
      answerNow: () => turn.answerNow,
      // The same service /api/sales/* reads, so sales_history's figures are
      // the Sales Market page's.
      sales,
    });
    // `limit` says the closing call was made without tools, and why: the step
    // budget, or the user asking for the answer now. The page says so.
    send("done", { stopped: result.stopped, limit: result.limit, usage: result.usage });
  } catch (err) {
    // A closed tab aborts the request mid-turn. That is the normal way a
    // conversation ends, not a failure, and there is nobody left to tell.
    if (abort.signal.aborted || err?.name === "APIUserAbortError") {
      // nothing to report
    } else {
      console.error("[ai] turn failed:", err);
      send("error", {
        message: agentModule
          ? agentModule.explainAgentError(err)
          : err?.message || "The assistant failed to answer.",
      });
    }
  } finally {
    clearInterval(keepAlive);
    if (turnKey) aiTurns.delete(turnKey);
    if (!res.writableEnded) res.end();
  }
});

// ---------------------------------------------------------------------------
// Arion - pedigree reports searched and bought without leaving the site.
//
// The user's Arion subscription, driven from here with the company login
// (arion/client.mjs). The login lives only in this service's environment,
// ARION_USERNAME and ARION_PASSWORD; without them /api/arion/status says so and
// the site offers Arion's own page in a new tab instead.
//
// Nothing here is metered: the user's Arion subscription covers searches and
// reports alike, so there is no price to confirm. A report still needs a
// registered platform user (or one of ARION_USERS, when that is set) and room
// under ARION_DAILY_LIMIT (200), which stops something retrying in a loop
// against Arion rather than stopping a bill. /api/arion/diagnose and
// /api/arion/browser-check, which report the live pages' shape for checking
// the client, answer only when ARION_DIAGNOSE=on.
// ---------------------------------------------------------------------------
const loadArion = () => import("./arion/client.mjs");
let arionClient = null;

// The day's spend, kept out of process memory. The client used to count the
// day's reports in a variable, so a Railway restart handed the user a fresh
// 25 however much it had already spent. One row per day, written after each
// report goes through.
db.query(
  `CREATE TABLE IF NOT EXISTS arion_report_days (
    day DATE NOT NULL PRIMARY KEY,
    bought INT NOT NULL DEFAULT 0,
    updatedAt DATETIME NOT NULL
  )`,
  (err) => { if (err) console.error("arion_report_days table check failed:", err.message); }
);
const arionDayStore = {
  read: () => new Promise((resolve, reject) => {
    db.query("SELECT day, bought FROM arion_report_days ORDER BY day DESC LIMIT 1", (err, rows) => {
      if (err) return reject(err);
      const row = rows?.[0];
      if (!row) return resolve(null);
      // DATE comes back as a Date; read it with local getters, as the rest of
      // this file does, so a row written today is not read as yesterday's.
      const d = row.day instanceof Date
        ? `${row.day.getFullYear()}-${String(row.day.getMonth() + 1).padStart(2, "0")}-${String(row.day.getDate()).padStart(2, "0")}`
        : String(row.day).slice(0, 10);
      return resolve({ date: d, count: Number(row.bought) || 0 });
    });
  }),
  write: ({ date, count }) => new Promise((resolve, reject) => {
    db.query(
      "INSERT INTO arion_report_days (day, bought, updatedAt) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE bought = VALUES(bought), updatedAt = NOW()",
      [date, count],
      (err) => (err ? reject(err) : resolve()),
    );
  }),
};

// Every report made through the site, and the files the browser fetched for
// it. Arion's own My Reports barely keeps a Standard pedigree — one row in
// 427 — so without this a report the user made was gone the moment the page
// was reloaded, and its file with the next deploy.
db.query(
  `CREATE TABLE IF NOT EXISTS arion_reports (
    id INT AUTO_INCREMENT PRIMARY KEY,
    madeAt DATETIME NOT NULL,
    userId VARCHAR(64) NULL,
    subject VARCHAR(255) NOT NULL,
    reportId VARCHAR(40) NOT NULL,
    reportLabel VARCHAR(80) NOT NULL,
    theoretical TINYINT(1) NOT NULL DEFAULT 0,
    arionHorseId VARCHAR(20) NULL,
    KEY madeAt (madeAt)
  )`,
  (err) => { if (err) console.error("arion_reports table check failed:", err.message); }
);
db.query(
  `CREATE TABLE IF NOT EXISTS arion_report_files (
    id VARCHAR(40) NOT NULL PRIMARY KEY,
    reportRow INT NULL,
    kind VARCHAR(10) NOT NULL,
    name VARCHAR(255) NULL,
    label VARCHAR(255) NULL,
    type VARCHAR(100) NULL,
    bytes INT NOT NULL,
    content MEDIUMBLOB NOT NULL,
    savedAt DATETIME NOT NULL,
    KEY reportRow (reportRow)
  )`,
  (err) => { if (err) console.error("arion_report_files table check failed:", err.message); }
);
const arionQuery = (sql, params = []) => new Promise((resolve, reject) => {
  db.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
});
const arionArchive = {
  // A report, then its files under its row. A file with no report is one
  // opened from Arion's own list: kept so its link outlives a restart.
  save: async ({ report, files = [] }) => {
    let id = null;
    if (report) {
      const done = await arionQuery(
        "INSERT INTO arion_reports (madeAt, userId, subject, reportId, reportLabel, theoretical, arionHorseId) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [report.at, report.by, String(report.subject).slice(0, 255), report.reportId, String(report.report).slice(0, 80), report.theoretical ? 1 : 0, report.horseId],
      );
      id = done.insertId;
    }
    for (const f of files) {
      await arionQuery(
        "INSERT INTO arion_report_files (id, reportRow, kind, name, label, type, bytes, content, savedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [f.id, id, f.kind, f.name ? String(f.name).slice(0, 255) : null, f.label ? String(f.label).slice(0, 255) : null, f.type, f.body.length, f.body, new Date()],
      );
    }
    return { id };
  },
  // Newest first, each with its files' ids and kinds — never their bytes.
  list: async ({ limit = 200 } = {}) => {
    const rows = await arionQuery(
      "SELECT id, madeAt, userId, subject, reportLabel, theoretical, arionHorseId FROM arion_reports ORDER BY madeAt DESC, id DESC LIMIT ?",
      [limit],
    );
    if (!rows.length) return [];
    const files = await arionQuery(
      "SELECT id, reportRow, kind FROM arion_report_files WHERE reportRow IN (?) ORDER BY kind",
      [rows.map((r) => r.id)],
    );
    return rows.map((r) => ({
      id: r.id,
      at: r.madeAt,
      by: r.userId,
      subject: r.subject,
      report: r.reportLabel,
      theoretical: Boolean(r.theoretical),
      horseId: r.arionHorseId,
      files: files.filter((f) => f.reportRow === r.id).map((f) => ({ id: f.id, kind: f.kind })),
    }));
  },
  file: async (id) => {
    const rows = await arionQuery("SELECT type, label, name, content FROM arion_report_files WHERE id = ? LIMIT 1", [String(id)]);
    const f = rows[0];
    return f ? { type: f.type, label: f.label ?? f.name, body: f.content } : null;
  },
  // A report and its files, gone - only when the one asking is the one who
  // made it. Says which files went, so their links can stop answering at once.
  remove: async ({ id, by }) => {
    const mine = await arionQuery("SELECT id FROM arion_reports WHERE id = ? AND userId = ? LIMIT 1", [id, by]);
    if (!mine.length) return { removed: false, files: [] };
    const files = (await arionQuery("SELECT id FROM arion_report_files WHERE reportRow = ?", [id])).map((f) => f.id);
    await arionQuery("DELETE FROM arion_report_files WHERE reportRow = ?", [id]);
    await arionQuery("DELETE FROM arion_reports WHERE id = ?", [id]);
    return { removed: true, files };
  },
};

async function arion() {
  const mod = await loadArion();
  arionClient ??= mod.createClient({ log: (...a) => console.log(...a), store: arionDayStore, archive: arionArchive });
  return { mod, client: arionClient };
}
function arionFail(res, err) {
  const status = Number(err.status) || 500;
  if (status >= 500 && !["unconfigured", "challenge"].includes(err.code)) console.error("[arion]", err.message);
  return res.status(status).json({ error: err.message, code: err.code ?? "arion" });
}
/** A buyer must be a registered user of the platform (and on ARION_USERS, if set). */
function arionBuyer(userId) {
  const id = String(userId ?? "").trim();
  if (!id) return Promise.resolve(false);
  const allow = String(process.env.ARION_USERS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (allow.length && !allow.includes(id)) return Promise.resolve(false);
  return new Promise((resolve) => {
    db.query("SELECT 1 FROM UserAccounts WHERE user_id = ? LIMIT 1", [id], (err, rows) => resolve(!err && rows?.length > 0));
  });
}

/* ------------------------------------------- deep linebreeding study */
// Do horses with more crosses of a dominant ancestor than their sire's other
// foals run better? (24 November 2026, on Northern Dancer as the next St
// Simon.) Each sire's and dam's 6x6 grid from Arion, read at night within an
// allowance of its own; see breeding/linebreeding.mjs.
let linebreedingStudy = null;
async function linebreeding() {
  if (!linebreedingStudy) {
    const { createLinebreedingStudy } = await import("./breeding/linebreeding.mjs");
    const grids = await arionGrid();
    linebreedingStudy = createLinebreedingStudy({
      runQuery,
      fetchGrid: grids.fetchGrid,
      arionStatus: async () => (await arion()).client.status(),
      // a dam's foaling year from the Return of Mares, for a name Arion lists twice
      damYear: async (name, damsire) => (await rom()).mareYear(name, damsire),
      log: console,
    });
  }
  return linebreedingStudy;
}
// one grid every half minute, and only when the window, the study's own
// allowance and Arion's day all allow it (tick says which held it back)
setInterval(() => {
  linebreeding()
    .then((s) => s.tick())
    .then((r) => {
      if (r?.read) console.log(`[study] linebreeding: read ${r.read}`);
      else if (r?.failed) console.warn(`[study] linebreeding: ${r.failed} not read: ${r.error}`);
    })
    .catch((err) => console.warn("[study] linebreeding tick:", err.message));
}, 30_000).unref?.();

app.get("/api/studies/linebreeding/status", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json(await (await linebreeding()).status());
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/studies/linebreeding/start", express.json({ limit: "16kb" }), async (req, res) => {
  const b = req.body ?? {};
  if (!(await arionBuyer(b.userId))) return res.status(403).json({ error: "Only a signed-in member of the team can start the study." });
  const crops = Array.isArray(b.crops) && b.crops.length === 2 ? b.crops.map(Number) : undefined;
  const sires = Array.isArray(b.sires) ? b.sires.map(String).slice(0, 40) : null;
  try {
    return res.json(await (await linebreeding()).start({ userId: b.userId, sires, crops, topSires: Number(b.topSires) || 12 }));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// the failed grids back in the queue, after a fix to how a horse is found
app.post("/api/studies/linebreeding/retry", express.json({ limit: "16kb" }), async (req, res) => {
  if (!(await arionBuyer(req.body?.userId))) return res.status(403).json({ error: "Only a signed-in member of the team can retry the study's grids." });
  try {
    res.json(await (await linebreeding()).retryFailed());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/studies/linebreeding/stop", express.json({ limit: "16kb" }), async (req, res) => {
  if (!(await arionBuyer(req.body?.userId))) return res.status(403).json({ error: "Only a signed-in member of the team can stop the study." });
  try {
    return res.json(await (await linebreeding()).stop());
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/studies/linebreeding/results", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json(await (await linebreeding()).results({ target: String(req.query.target ?? "Northern Dancer").slice(0, 80) }));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/arion/status", async (req, res) => {
  const { client } = await arion();
  // searches and reports run in the browser connection, which keeps its own
  // session and its own pause after Arion refuses the login
  const browser = await import("./arion/browser.mjs").catch(() => null);
  const shown = () => {
    const status = client.status();
    return { ...status, loggedIn: browser?.sessionKept?.() ?? false, loginPausedUntil: browser?.loginPausedUntil() ?? status.loginPausedUntil ?? null, login: browser?.loginShape?.() ?? null };
  };
  if (req.query.check === "1" && client.configured() && browser) {
    try {
      await browser.warmSession();
    } catch (err) {
      return res.json({ ...shown(), error: err.message, code: err.code ?? "arion" });
    }
  }
  return res.json(shown());
});

app.post("/api/arion/search", async (req, res) => {
  const { client } = await arion();
  // year and country come from whichever page linked here. A name is not a
  // horse — Arion holds two Starspangledbanners — so they say which one is
  // meant; the whole list still comes back for the user to choose from.
  // sireToken is the sire chosen from a mating's list of sires, to go on to his dams.
  const { kind, name, sire, dam, year, country, sireToken } = req.body ?? {};
  try {
    return res.json(await client.search({ kind, name, sire, dam, year: Number(year) || null, country: String(country ?? "").slice(0, 8), sireToken: sireToken ? String(sireToken).slice(0, 40) : null }));
  } catch (err) {
    return arionFail(res, err);
  }
});

app.post("/api/arion/report", async (req, res) => {
  const { client } = await arion();
  // confirm and credits may still arrive from a site deployed before this
  // build; there is no price to confirm, so they are read and ignored
  const { token, reportId, userId } = req.body ?? {};
  if (!(await arionBuyer(userId))) return res.status(403).json({ error: "Only a signed-in member of the team can make Arion reports.", code: "buyer" });
  try {
    const out = await client.report({ token, reportId, userId });
    console.log(`[arion] ${userId} made ${out.report.label} for ${out.horse}`);
    return res.json(out);
  } catch (err) {
    return arionFail(res, err);
  }
});

app.get("/api/arion/my-reports", async (req, res) => {
  const { client } = await arion();
  try {
    // myReports answers with how many of Arion's pages it managed to read, so
    // a short list is never served as the whole list. ?cached=1 answers at
    // once from what is kept and never walks Arion; ?fresh=1 walks it again.
    const on = (v) => /^(1|true|yes)$/i.test(String(v ?? ""));
    return res.json(await client.myReports({ fresh: on(req.query.fresh), cached: on(req.query.cached) }));
  } catch (err) {
    return arionFail(res, err);
  }
});

// The reports made through the site, from the record. A team member's list,
// so it asks what making one asks: who is looking.
app.get("/api/arion/my-reports/made", async (req, res) => {
  const { client } = await arion();
  if (!(await arionBuyer(req.query.userId))) return res.status(403).json({ error: "Only a signed-in member of the team can see the team's Arion reports.", code: "buyer" });
  try {
    return res.json(await client.made({ limit: req.query.limit }));
  } catch (err) {
    return arionFail(res, err);
  }
});

// Take a report off the list of those made here, with its files. Only the
// team member who made it can, and they are asked who they are the same way.
app.delete("/api/arion/my-reports/made/:id", async (req, res) => {
  const { client } = await arion();
  const userId = req.query.userId ?? req.body?.userId;
  if (!(await arionBuyer(userId))) return res.status(403).json({ error: "Only a signed-in member of the team can remove the team's Arion reports.", code: "buyer" });
  try {
    return res.json(await client.forget({ id: req.params.id, userId }));
  } catch (err) {
    return arionFail(res, err);
  }
});

// Launch and sign in to Arion ahead of the first search: the page asks as it
// opens, so the ~8s this takes passes while the user is still typing. It is
// answered at once and done in the background.
app.post("/api/arion/warm", async (req, res) => {
  const { client } = await arion();
  if (!client.configured()) return res.json({ warming: false });
  client.warm().catch((err) => {
    if (!["unconfigured"].includes(err.code)) console.error("[arion] warm-up failed:", err.message);
  });
  return res.status(202).json({ warming: true });
});

// A mare's Research Document and Tatts-style page from Arion's own list (breeding/mareDocs.mjs). ?walk=1 reads the
// list from Arion when none is held, which can take a minute.
let mareDocsApi = null;
const mareDocs = async () => {
  if (!mareDocsApi) {
    const { createMareDocs } = await import("./breeding/mareDocs.mjs");
    mareDocsApi = createMareDocs({ runQuery, loadArion: arion });
  }
  return mareDocsApi;
};
app.get("/api/arion/mare-docs", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json(await (await mareDocs()).list(String(req.query.name ?? ""), { walk: /^(1|true)$/.test(String(req.query.walk ?? "")) }));
  } catch (err) {
    return arionFail(res, err);
  }
});
app.post("/api/arion/mare-docs/open", express.json(), async (req, res) => {
  try {
    const b = req.body ?? {};
    return res.json({ doc: await (await mareDocs()).open(String(b.name ?? ""), { token: b.token, kind: b.kind, label: b.label ?? null }) });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return arionFail(res, err);
  }
});

app.post("/api/arion/my-reports/open", async (req, res) => {
  const { client } = await arion();
  try {
    return res.json(await client.openSaved(req.body?.token));
  } catch (err) {
    return arionFail(res, err);
  }
});

/** A bought report, relayed: a PDF as it is, an HTML page with nothing in it allowed to run. */
app.get("/api/arion/file/:id", async (req, res) => {
  const { mod, client } = await arion();
  try {
    const f = await client.file(req.params.id);
    if (f.html !== undefined) {
      res.set(mod.RELAY_HTML_HEADERS);
      return res.send(mod.relayHtml(f.html, f.url));
    }
    // A kept HTML report — a Standard pedigree is Arion's own HTML page — is
    // never served as it came: relayed, scripts out, sandboxed, its addresses
    // pointing back at Arion.
    if (/html/i.test(f.type ?? "") && f.body) {
      res.set(mod.RELAY_HTML_HEADERS);
      return res.send(mod.relayHtml(mod.decodeHtml(f.body, f.type), f.url || `${mod.ORIGIN}/files/reports/`));
    }
    const name = String(f.label ?? "arion-report").replace(/[^A-Za-z0-9 ._()-]+/g, "").slice(0, 80) || "arion-report";
    const ext = /pdf/i.test(f.type) ? ".pdf" : /rtf/i.test(f.type) ? ".rtf" : "";
    res.set({
      "Content-Type": f.type || "application/octet-stream",
      "Content-Disposition": `inline; filename="${name}${ext}"`,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    return res.send(f.body);
  } catch (err) {
    return arionFail(res, err);
  }
});

app.get("/api/arion/diagnose", async (req, res) => {
  if (!/^(on|1|true)$/i.test(process.env.ARION_DIAGNOSE ?? "")) return res.status(404).json({ error: "Off: set ARION_DIAGNOSE=on to use it." });
  // the old form-post reader cannot reach Arion's new site: the same free check as browser-check
  return arionSiteCheck(req, res, null);
});

// Does the browser connection work on this service: signs in on Arion's site
// and runs one search, free. Off unless ARION_DIAGNOSE is on.
app.get("/api/arion/browser-check", async (req, res) => {
  if (!/^(on|1|true)$/i.test(process.env.ARION_DIAGNOSE ?? "")) return res.status(404).json({ error: "Off: set ARION_DIAGNOSE=on to use it." });
  return arionSiteCheck(req, res, null);
});

// One report taken as far as its price: the horse and the report chosen on
// Arion's site and the price Purchase Report states read, never pressed, so
// it costs nothing. Off unless ARION_DIAGNOSE is on.
app.get("/api/arion/report-check", async (req, res) => {
  if (!/^(on|1|true)$/i.test(process.env.ARION_DIAGNOSE ?? "")) return res.status(404).json({ error: "Off: set ARION_DIAGNOSE=on to use it." });
  const { REPORTS } = await import("./arion/client.mjs");
  return arionSiteCheck(req, res, REPORTS.find((r) => r.id === req.query.report) ?? REPORTS.find((r) => r.id === "grid-4"));
});

async function arionSiteCheck(req, res, report) {
  const kind = ["named", "dam", "theoretical"].includes(req.query.kind) ? req.query.kind : "named";
  try {
    const site = await import("./arion/site.mjs");
    return res.json(await site.siteCheck({
      kind,
      name: String(req.query.name ?? (kind === "named" ? "Frankel" : "")).slice(0, 60),
      sire: String(req.query.sire ?? "").slice(0, 60),
      dam: String(req.query.dam ?? "").slice(0, 60),
      year: Number(req.query.year) || null,
      report,
    }));
  } catch (err) {
    console.error("[arion] site check:", err.message);
    return res.json({ ok: false, stage: err.code ?? "launch", why: err.message });
  }
}

// =======================================================
// Larry SRD v3 — read-only Timeform-shaped results/declarations.
// The ingestion notebook creates canonical VIEWS and physical *_src_* tables.
// Index the physical tables, and use the equivalent latest-snapshot predicate
// below to avoid materializing the entire window-ranked view on every lookup.
// No changes to existing Timeform routes, ingestion tables or existing rows.
// =======================================================
{
  const feeds = {
    results: { base: "larry_results_v3", target: "APIData_Table2" },
    declarations: { base: "larry_declarations_v3", target: "Entries_Timeform" },
  };
  const qi = (v) => "`" + String(v).replace(/\x60/g, "``") + "`";
  const query = (sql, params = []) => new Promise((resolve, reject) =>
    db.query(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
  const httpError = (status, message) => Object.assign(new Error(message), { status });
  // XML fields are added dynamically by the notebook. Prefer the first existing
  // column; /api/larry/status exposes the actual resolution and unmapped fields.
  // Primary names are verified against sample_results.csv (100 rows, 107 columns).
  // Optional fields in declarations still require live schema discovery.
  const aliases = {
    horseName: ["Horse_HorseName"],
    sireName: ["Horse_SireName", "Horse_Sire"],
    damName: ["Horse_DamName", "Horse_Dam"],
    damsireName: ["Horse_DamSireName", "Horse_DamsireName", "Horse_DamSire", "Horse_Damsire", "Horse_BroodmareSireName"],
    ownerFullName: ["Horse_Owners", "Horse_OwnerName", "Horse_Owner"],
    jockeyFullName: ["Horse_JockeyName", "Horse_Jockey", "Horse_RiderName"],
    trainerFullName: ["Horse_TrainerName", "Horse_Trainer"],
    horseAge: ["Horse_HorseAge", "Horse_Age"],
    horseGender: ["Horse_HorseSex", "Horse_Sex", "Horse_Gender"],
    horseColour: ["Horse_CoatColour", "Horse_HorseColour", "Horse_Colour", "Horse_Color"],
    horseCode: ["HorseID"],
    raceId: ["RaceID"],
    meetingDate: ["Meeting_MeetingDate"],
    countryCode: ["Meeting_CountryAbbrev"],
    courseName: ["Meeting_TrackName"],
    horseCountry: ["Horse_FoalingCountry"],
    horseCountryCode: ["Horse_FoalingCountry"],
    sireCountry: ["Horse_SireFoalingCountry"],
    damCountry: ["Horse_DamFoalingCountry"],
    sourceHorseId: ["HorseID"],
    sourceRaceId: ["RaceID"],
    sourceRunnerId: ["RunnerID"],
    breed: ["Horse_Breed", "Race_BreedRestriction"],
    clothNumber: ["Horse_Saddlecloth", "Horse_ClothNumber"],
    headGear: ["Horse_GearWorn"],
    raceSurfaceName: ["Race_Surface"],
    larryJumpsRace: ["Race_JumpsRace"],
    larryRaceGroup: ["Race_RaceGroup"],
    larryRaceGroupLocal: ["Race_RaceGroupLocal"],
    raceCategory: ["Race_ClassRestriction"],
    foalingDate: ["Horse_FoalingDate", "Horse_DateOfBirth", "Horse_DOB"],
    raceNumber: ["Race_RaceNo"],
    raceTitle: ["Race_RaceName", "Race_RaceTitle", "Race_Title"],
    scheduledTimeOfRaceLocal: ["Race_RaceStartTime", "Race_RaceTimeLocal", "Race_LocalRaceTime", "Race_ScheduledTimeLocal", "Race_LocalStartTime"],
    raceType: ["Race_RaceType"],
    raceClass: ["Race_ClassRestriction", "Race_RaceClass", "Race_Class"],
    going: ["Race_GoingName", "Race_Going", "Race_TrackCondition", "Race_TrackRating", "Meeting_GoingDesc"],
    distanceMetres: ["Race_Distance", "Race_DistanceMetres", "Race_DistanceMeters", "Race_DistanceInMetres"],
    numberOfRunners: ["Race_NoOfStarters", "Race_NumberOfRunners", "Race_NoOfRunners", "Race_Runners", "Race_FieldSize"],
    positionOfficial: ["Horse_FinishPosition", "Horse_FinishingPosition", "Horse_Position", "Horse_Place", "Horse_FinishPos"],
    draw: ["Horse_Barrier", "Horse_Draw", "Horse_BarrierNo"],
    nonRunner: ["Horse_NonRunner", "Horse_IsNonRunner", "Horse_Scratched", "Horse_IsScratched"],
    finishingTime: ["Race_OfficialTime"],
    horseFinishingTime: ["Horse_FinishTime"],
    ispDecimal: ["Horse_PriceSP"],
    ispFavText: ["Horse_FavouriteIndicator"],
    larryBeatenMargin: ["Horse_BeatenMargin"],
    prizeFundReported: ["Race_RacePrizemoney"],
    prizeMoneyWonReported: ["Horse_Prizemoney"],
    prizeFundUSD: ["Race_RacePrizemoneyUSD"],
    prizeMoneyWonUSD: ["Horse_PrizemoneyUSD"],
    larryHandicapWeightKg: ["Horse_HandicapWeight"],
    weightAdjustment: ["Horse_WeightAdjustment"],
    larryOfficialRating: ["Horse_OffHcapMark"],
    toteFinalPrice: ["Horse_ToteFinal"],
    deadHeat: ["Horse_DeadHeat"],
    disqualified: ["Horse_Disqualified"],
    silkDescription: ["Horse_Silks"],
    jockeySourceId: ["Horse_JockeyID"],
    trainerSourceId: ["Horse_TrainerID"],
    raceConditions: ["Race_RaceConditions"],
    larryHorseComment: ["Horse_Comment"],
    larryStewardsComment: ["Horse_StewardsComment"],
    // No Timeform-specific rating, odds/tote substitution, prize currency conversion,
    // actual carried-weight assumption, or silk image inference.
  };
  const filterFields = {
    horseName: "horseName", horseCode: "horseCode", sireName: "sireName",
    damName: "damName", damsireName: "damsireName", courseName: "courseName",
    countryCode: "countryCode", horseCountry: "horseCountry", horseCountryCode: "horseCountry",
    sourceHorseId: "sourceHorseId", sourceRaceId: "sourceRaceId", ownerFullName: "ownerFullName",
    ownerLatest: "ownerFullName", jockeyFullName: "jockeyFullName",
    jockeyLatest: "jockeyFullName", trainerFullName: "trainerFullName",
    raceId: "raceId", raceNumber: "raceNumber",
  };
  const numeric = new Set(["horseAge", "raceNumber", "distanceMetres", "numberOfRunners", "positionOfficial", "draw", "clothNumber",
    "horseFinishingTime", "larryBeatenMargin", "prizeFundReported", "prizeMoneyWonReported", "prizeFundUSD", "prizeMoneyWonUSD",
    "larryHandicapWeightKg", "weightAdjustment", "larryOfficialRating", "toteFinalPrice"]);
  // Existing warehouse uses non-ISO labels in several countries. Preserve
  // unknown abbreviations instead of silently inventing a convention.
  const countryGroups = [
    ["GBR","GB","UK"], ["FRA","FR"], ["HGK","HK","HKG"],
    ["IRE","IE","IRL"], ["GER","DE","DEU"], ["ITY","IT","ITA"],
    ["AUS","AU"], ["USA","US"], ["CAN","CA"], ["UAE","AE","ARE"],
    ["QAT","QA"], ["SAU","SA"], ["BAH","BH","BHR"], ["SAF","ZA","ZAF"],
    ["CHA","CN","CHN"], ["JAP","JP","JPN"], ["SIN","SG","SGP"],
    ["SPA","ES","ESP"], ["SWI","CH","CHE"], ["SWE","SE"], ["DEN","DK","DNK"],
    ["TUR","TR"], ["OMN","OM"], ["NZ","NZL"]
  ];
  const countryIndex = new Map(countryGroups.flatMap(g => g.map(code => [code,g])));
  const canonicalCountry = value => {
    const code = clean(value)?.toUpperCase();
    return code ? countryIndex.get(code)?.[0] || code : null;
  };
  const countryVariants = value => {
    const code = canonicalCountry(value);
    return countryIndex.get(code) || [code];
  };
  const stripPedigreeCountry = value => clean(value)?.replace(/\s+\([A-Z]{2,3}\)$/i, "").trim() || null;
  const boolOrNull = value => {
    const v = clean(value)?.toLowerCase();
    return ["true","yes","y","1"].includes(v) ? true : ["false","no","n","0"].includes(v) ? false : null;
  };
  const surfaceName = value => {
    const v = clean(value);
    return v ? ({ T:"Turf", A:"All Weather", D:"Dirt" }[v.toUpperCase()] || v) : null;
  };
  // Keep the Australian numeric going grade in larry; use the comparable
  // textual family for the shared frontend going filter.
  const goingName = value => {
    const v = clean(value);
    if (!v) return null;
    const m = v.match(/^(firm|good|soft|heavy)\s*\d+$/i);
    return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : v;
  };
  const extras = ["Horse_OffHcapMark", "Horse_Prizemoney", "Horse_PrizemoneyUSD",
    "Horse_Silks", "Horse_Comment", "Horse_StewardsComment", "Horse_GearWorn",
    "Horse_GearChange", "Horse_Blinkers", "Horse_HorseBodyWeight",
    "Race_RaceTime", "Race_StartTime", "Race_ScheduledTime", "Race_Distance", "Race_Prizemoney", "Race_PrizeMoney", "Horse_FoalingCountry",
    "Horse_FinishTime", "Race_OfficialTime", "Race_RaceStartTime", "Race_RaceStartTimeUTC",
    "Race_RaceTimeLocal", "Race_LocalRaceTime", "Race_Surface", "Race_GoingName", "Race_GoingAbbrev",
    "Horse_DamSire", "Horse_BeatenMargin", "Horse_HandicapWeight", "Horse_WeightAdjustment",
    "Race_RacePrizemoney", "Race_RacePrizemoneyUSD", "Horse_PriceSP", "Horse_ToteFinal",
    "Meeting_CountryAbbrev", "Horse_SireFoalingCountry", "Horse_DamFoalingCountry",
    "Race_RaceGroup", "Race_RaceGroupLocal", "Race_JumpsRace",
    "RunnerID", "MeetingID", "RaceID", "HorseID", "race_key", "horse_key",
    "meeting_key", "source_file"];
  const schemaCache = new Map();
  const schemaPending = new Map();
  const indexStates = Object.fromEntries(Object.keys(feeds).map(k => [k, { state: "pending", indexes: [], error: null }]));
  const schemaTtl = 60 * 1000;

  async function discover(feed, refresh = false) {
    const cfg = feeds[feed];
    const cached = schemaCache.get(feed);
    if (!refresh && cached && Date.now() - cached.at < schemaTtl) return cached;
    if (schemaPending.has(feed)) return schemaPending.get(feed);
    const task = (async () => {
      const rawTable = cfg.base + "_src_main";
      const racesTable = cfg.base + "_src_races";
      const [raw, races, target] = await Promise.all([
        query("SHOW COLUMNS FROM " + qi(rawTable)),
        query("SHOW COLUMNS FROM " + qi(racesTable)),
        query("SHOW COLUMNS FROM " + qi(cfg.target)),
      ]);
      const byName = new Map(raw.map(c => [c.Field.toLowerCase(), c]));
      const pick = (options) => options.map(s => byName.get(s.toLowerCase())).find(Boolean)?.Field || null;
      const mapping = Object.fromEntries(Object.entries(aliases).map(([k, options]) => [k, pick(options)]));
      const missing = ["horseName", "meetingDate"].filter(k => !mapping[k]);
      if (missing.length) throw httpError(503, "Larry schema is missing required fields: " + missing.join(", "));
      const identity = ["source_key", "meeting_index", "race_index", "race_key", "horse_key", "horse_index"];
      if (identity.some(k => !byName.has(k)) || ["source_key", "meeting_index", "race_index", "race_key", "source_last_modified"].some(k => !races.some(c => c.Field === k))) {
        throw httpError(503, "Larry v3 ingestion schema is incomplete.");
      }
      const out = { at: Date.now(), rawTable, racesTable, raw, races, mapping,
        targetFields: target.map(c => c.Field), rawExtras: extras.map(k => pick([k])).filter(Boolean) };
      schemaCache.set(feed, out);
      return out;
    })();
    schemaPending.set(feed, task);
    try { return await task; } finally { schemaPending.delete(feed); }
  }

  // Longtext fields from notebook need prefix indexes. Keep both the name and
  // ISO date prefix in the same index so common horse/date lookups can use it.
  function indexPart(columns, field, length) {
    const col = columns.find(c => c.Field === field);
    if (!col) throw new Error("Missing index column " + field);
    return { field, prefix: /text|blob/i.test(col.Type) ? length : null };
  }
  async function ensureLarryIndexes(feed) {
    const state = indexStates[feed];
    if (!/^(1|true|on)$/i.test(process.env.LARRY_AUTO_INDEX ?? "true")) {
      state.state = "disabled"; return;
    }
    state.state = "checking"; state.error = null;
    try {
      const schema = await discover(feed, true);
      const { rawTable, racesTable, mapping, raw, races } = schema;
      const date = indexPart(raw, mapping.meetingDate, 10);
      const wanted = [{ table: rawTable, name: "idx_larry_date", parts: [date] }];
      for (const k of ["horseName", "sireName", "damName", "damsireName", "ownerFullName",
        "jockeyFullName", "trainerFullName", "courseName", "countryCode", "horseCode", "raceId"]) {
        if (mapping[k]) wanted.push({ table: rawTable, name: "idx_larry_" + k.toLowerCase() + "_date",
          parts: [indexPart(raw, mapping[k], 128), date] });
      }
      wanted.push({
        table: rawTable, name: "idx_larry_runner_snapshot",
        parts: ["race_key", "horse_key", "source_key", "meeting_index", "race_index", "horse_index"]
          .map(k => indexPart(raw, k, 64))
      }, {
        table: racesTable, name: "idx_larry_race_snapshot",
        parts: ["race_key", "source_last_modified", "source_key", "meeting_index", "race_index"]
          .map(k => indexPart(races, k, 64))
      });
      await withOwnConnection(async (q) => {
        // Match the notebook lock; never compete with its normal correction runs.
        const lock = "horseprofileshub:" + feeds[feed].base + ":v3";
        const got = await q("SELECT GET_LOCK(?, 0) AS acquired", [lock]);
        if (Number(got[0]?.acquired) !== 1) throw new Error("Ingestion/index lock is busy; will retry.");
        try {
          await q("SET SESSION lock_wait_timeout = 5");
          state.state = "building"; state.indexes = [];
          for (const w of wanted) {
            const rows = await q("SHOW INDEX FROM " + qi(w.table));
            const groups = new Map();
            for (const row of rows) {
              const list = groups.get(row.Key_name) || [];
              list.push(row); groups.set(row.Key_name, list);
            }
            const match = [...groups.entries()].find(([, list]) => {
              list.sort((a,b) => a.Seq_in_index - b.Seq_in_index);
              return w.parts.every((p,i) => {
                const existing = list[i];
                return existing && existing.Column_name === p.field &&
                  (existing.Sub_part == null || (p.prefix != null && Number(existing.Sub_part) >= p.prefix)) &&
                  String(existing.Visible || "YES").toUpperCase() !== "NO";
              });
            });
            if (match) { state.indexes.push({ table: w.table, name: match[0], state: "ready" }); continue; }
            if (groups.has(w.name)) throw new Error("Existing index " + w.name + " has an incompatible definition; review it manually.");
            const parts = w.parts.map(p => qi(p.field) + (p.prefix ? "(" + p.prefix + ")" : "")).join(", ");
            await q("ALTER TABLE " + qi(w.table) + " ADD INDEX " + qi(w.name) + " (" + parts + "), ALGORITHM=INPLACE, LOCK=NONE");
            state.indexes.push({ table: w.table, name: w.name, state: "created" });
          }
        } finally { await q("SELECT RELEASE_LOCK(?)", [lock]).catch(() => {}); }
      });
      state.state = "ready";
    } catch (err) {
      state.state = "retrying"; state.error = err.message;
      console.warn("[Larry indexes]", feed, err.message);
    } finally { state.checkedAt = new Date().toISOString(); }
  }
  // Delayed, serial, non-blocking maintenance; no privileged HTTP write route.
  async function larryIndexCycle() {
    for (const feed of Object.keys(feeds)) await ensureLarryIndexes(feed);
    setTimeout(larryIndexCycle, 10 * 60 * 1000).unref();
  }
  setTimeout(larryIndexCycle, 15000).unref();

  const clean = v => v == null || String(v).trim() === "" ? null : String(v).trim();
  const numberOrNull = v => {
    const s = clean(v);
    return s !== null && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s) && Number.isFinite(Number(s)) ? Number(s) : null;
  };
  const dateOnly = v => {
    const s = clean(v);
    if (!s || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(s)) return null;
    const date = s.slice(0, 10);
    const parsed = new Date(date + "T00:00:00Z");
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
  };
  const dayAfter = d => {
    const t = new Date(d + "T00:00:00Z");
    t.setUTCDate(t.getUTCDate() + 1);
    return t.toISOString().slice(0, 10);
  };
  const asLocalTime = (v, day) => {
    const s = clean(v);
    if (!s || !day) return null;
    const m = s.match(/^(?:(\d{4}-\d{2}-\d{2})[T ])?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
    if (!m || +m[2] > 23 || +m[3] > 59 || +(m[4] || 0) > 59) return null;
    const date = m[1] ? dateOnly(m[1]) : day;
    return date ? date + "T" + m[2].padStart(2, "0") + ":" + m[3] + ":" + (m[4] || "00") : null;
  };
  const identifier = v => {
    const s = clean(v);
    return s && !["0", "-1"].includes(s) ? "larry:" + s : null;
  };
  function normalizeRow(row, schema, feed) {
    // Runtime target schema gives every Timeform column, even if there is
    // no Larry equivalent. Extra canonical keys are shared across both feeds.
    const out = Object.fromEntries([...new Set([...schema.targetFields, ...Object.keys(aliases),
      "ownerLatest", "jockeyLatest", "silkCode", "officialRating", "performanceRating",
      "preRaceAdjustedRating", "timefigure", "prizeMoneyWon", "prizeFund",
      "racingPostOR", "racingPostSpeedFig", "racingPostRPR", "racingPostRaceID",
      "racingPostRaceTrack", "racingPostRaceTime", "daysOff", "timeformOR",
      "distance", "distanceCumulative", "Win", "sourceSystem", "normalizedOwnerName"])].map(k => [k, null]));
    for (const [key, column] of Object.entries(schema.mapping)) {
      if (!column) continue;
      const val = row[column];
      out[key] = numeric.has(key) ? numberOrNull(val) : clean(val);
    }
    const meetingDay = dateOnly(out.meetingDate);
    out.meetingDate = meetingDay ? meetingDay + " 00:00:00" : null;
    const foalDay = dateOnly(out.foalingDate);
    // Calendar date itself is preserved, with midnight in the
    // warehouse ISO style used for Timeform foalingDate. No offset conversion.
    out.foalingDate = foalDay ? foalDay + "T00:00:00Z" : null;
    out.scheduledTimeOfRaceLocal = asLocalTime(out.scheduledTimeOfRaceLocal, meetingDay);
    out.countryCode = canonicalCountry(out.countryCode);
    out.raceCountry = out.countryCode;
    for (const k of ["horseCountry", "horseCountryCode", "sireCountry", "damCountry"]) out[k] = canonicalCountry(out[k]);
    for (const k of ["sireName", "damName", "damsireName"]) out[k] = stripPedigreeCountry(out[k]);
    out.raceSurfaceName = surfaceName(out.raceSurfaceName);
    out.going = goingName(out.going);
    const jumps = boolOrNull(out.larryJumpsRace);
    if (!out.raceType && jumps === false && ["TB","THOROUGHBRED"].includes(clean(out.breed)?.toUpperCase())) out.raceType = "Flat";
    if (!out.raceType && jumps === true) out.raceType = "Jump"; // no unsupported Hurdle/Chase inference
    if (out.distanceMetres > 0) out.distance = String(Math.round(out.distanceMetres / 201.168 * 100) / 100);
    else out.distanceMetres = null;
    if (out.numberOfRunners !== null && out.numberOfRunners <= 0) out.numberOfRunners = null;
    const officialTime = numberOrNull(out.finishingTime);
    out.finishingTime = officialTime !== null && officialTime > 0 ? clean(out.finishingTime) : null;
    if (out.horseFinishingTime !== null && out.horseFinishingTime <= 0) out.horseFinishingTime = null;
    const sp = numberOrNull(out.ispDecimal);
    out.ispDecimal = sp !== null && sp >= 1 ? clean(out.ispDecimal) : null;
    out.ispFavText = clean(out.ispFavText)?.toLowerCase() || null;
    if (out.toteFinalPrice !== null && out.toteFinalPrice < 1) out.toteFinalPrice = null;
    if (out.larryOfficialRating !== null && out.larryOfficialRating <= 0) out.larryOfficialRating = null;
    if (out.larryHandicapWeightKg !== null && out.larryHandicapWeightKg <= 0) out.larryHandicapWeightKg = null;
    out.deadHeat = boolOrNull(out.deadHeat);
    out.disqualified = boolOrNull(out.disqualified);
    // Prize money and handicap weight use dedicated source fields: do not
    // imply a GBP conversion or equate a handicap assignment to carried kg.
    // Source comments/silks are stored separately from user-entered notes/images.
    out.sourceSystem = "LARRY";
    out.sourceHorseId = clean(row.HorseID);
    out.sourceRaceId = clean(row.RaceID);
    out.horseCode = identifier(row.HorseID);
    out.raceId = identifier(row.RaceID);
    if (Object.hasOwn(out, "raceCode")) out.raceCode = out.raceId;
    if (out.horseGender) {
      const s = out.horseGender.toLowerCase();
      out.horseGender = ({ colt:"c", filly:"f", mare:"m", gelding:"g", horse:"h", rig:"r", stallion:"h" })[s] || s;
    }
    const nr = boolOrNull(out.nonRunner);
    const finished = Number.isInteger(out.positionOfficial) && out.positionOfficial > 0;
    if (!finished) out.positionOfficial = null;
    out.nonRunner = nr === null ? (feed === "results" && finished ? 0 : null) : Number(nr);
    // The sample's runner margin is cumulative for beaten horses, whereas a
    // winner's margin is the winning margin. Never invent incremental margins.
    if (feed === "results" && finished && out.nonRunner !== 1) {
      out.Win = out.disqualified === true ? null : Number(out.positionOfficial === 1);
      if (out.disqualified !== true) {
        if (out.positionOfficial === 1) out.distanceCumulative = "0";
        else if (out.larryBeatenMargin !== null && out.larryBeatenMargin >= 0) out.distanceCumulative = String(out.larryBeatenMargin);
      }
    }
    // Race-day names aren't "latest" across the horse's career.
    out.source = "LARRY";
    out.dataSource = "LARRY";
    out.feedType = feed;
    out.larry = Object.fromEntries(schema.rawExtras.map(k => [k, row[k] ?? null]));
    return out;
  }

  function scalar(v, key) {
    if (v == null) return null;
    if (typeof v !== "string" || v.length > (key === "horseNames" ? 24000 : 2000)) throw httpError(400, "Invalid " + key);
    return clean(v);
  }
  function buildFilters(schema, q, required) {
    const { mapping } = schema;
    const parts = [], params = [];
    const add = (sql, ...v) => { parts.push(sql); params.push(...v); };
    const col = key => {
      if (!mapping[key]) throw httpError(503, "Larry has no mapped field for " + key + "; check /api/larry/status.");
      return "a." + qi(mapping[key]);
    };
    if (required && !scalar(q[required], required)) throw httpError(400, "Missing required query parameter: " + required);
    for (const [key, target] of Object.entries(filterFields)) {
      const value = scalar(q[key], key);
      if (!value) continue;
      if (["countryCode", "horseCountry"].includes(target)) {
        const codes = countryVariants(value);
        add(col(target) + " IN (" + codes.map(() => "?").join(", ") + ")", ...codes);
      } else if (["sireName","damName","damsireName"].includes(target)) {
        // Match plain names or exactly a 2/3-character parenthetical country
        // suffix without wrapping the indexed field in a SQL function.
        const name = stripPedigreeCountry(value);
        const escaped = name.replace(/[=%_]/g, m => "=" + m);
        const c = col(target);
        add("(" + c + " = ? OR " + c + " LIKE ? ESCAPE '=' OR " + c + " LIKE ? ESCAPE '=')", name, escaped + " (__)", escaped + " (___)");
      } else {
        add(col(target) + " = ?", ["horseCode", "raceId", "sourceHorseId", "sourceRaceId"].includes(key) ? value.replace(/^larry:/i, "") : value);
      }
    }
    if (q.horseNames != null) {
      const names = [...new Set((scalar(q.horseNames, "horseNames") || "").split(",").map(s => s.trim()).filter(Boolean))];
      if (!names.length || names.length > 300) throw httpError(400, "horseNames must contain 1–300 names.");
      add(col("horseName") + " IN (" + names.map(() => "?").join(", ") + ")", ...names);
    }
    const readDate = k => {
      const v = scalar(q[k], k);
      if (!v) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !dateOnly(v) || v === "9999-12-31") throw httpError(400, k + " must be YYYY-MM-DD.");
      return v;
    };
    const meetingDate = readDate("meetingDate");
    const startDate = readDate("startDate");
    const endDate = readDate("endDate");
    if (startDate && endDate && startDate > endDate) throw httpError(400, "startDate must not exceed endDate.");
    // Notebook identity assumes ISO dates; compare raw strings without applying
    // DATE() so MySQL can use the text prefix indexes. End dates are inclusive.
    if (meetingDate) add(col("meetingDate") + " >= ? AND " + col("meetingDate") + " < ?", meetingDate, dayAfter(meetingDate));
    if (startDate) add(col("meetingDate") + " >= ?", startDate);
    if (endDate) add(col("meetingDate") + " < ?", dayAfter(endDate));
    if (!parts.length) throw httpError(400, "Provide at least one date, horse, pedigree, course, country, owner, jockey, trainer or race filter.");
    const integer = (k, fallback, min, max) => {
      const value = scalar(q[k], k);
      if (value === null) return fallback;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
        throw httpError(400, k + " must be an integer between " + min + " and " + max + ".");
      }
      return Number(value);
    };
    return { parts, params, meetingDate, startDate, endDate,
      limit: integer("limit", 5000, 1, 5000), offset: integer("offset", 0, 0, 1000000),
      order: scalar(q.order, "order")?.toLowerCase() === "asc" ? "ASC" : "DESC" };
  }
  function runnerSql(schema, f) {
    const raw = qi(schema.rawTable), races = qi(schema.racesTable);
    const a = k => "a." + qi(k);
    const sameSnapshot = (l, r) => ["source_key", "meeting_index", "race_index"].map(k => l + "." + qi(k) + "=" + r + "." + qi(k)).join(" AND ");
    // Mirror the notebook's ROW_NUMBER ranking before filtering a runner:
    // latest race snapshot wins, then largest horse_index per race/horse.
    // Crucially, a matching runner in a superseded file is NOT returned.
    const raceRank = p => "(COALESCE(" + p + ".source_last_modified,'1000-01-01')," + p + ".source_key," + p + ".meeting_index," + p + ".race_index)";
    const fields = [...new Set([...Object.values(schema.mapping).filter(Boolean), ...schema.rawExtras])];
    const order = [a(schema.mapping.meetingDate) + " " + f.order];
    if (schema.mapping.scheduledTimeOfRaceLocal) order.push(a(schema.mapping.scheduledTimeOfRaceLocal) + " " + f.order);
    if (schema.mapping.raceNumber) order.push("CAST(" + a(schema.mapping.raceNumber) + " AS UNSIGNED) " + f.order);
    order.push("a.race_key ASC", "a.horse_key ASC", "a.source_key ASC", "a.meeting_index ASC", "a.race_index ASC", "a.horse_index ASC");
    return "SELECT /*+ MAX_EXECUTION_TIME(20000) */ " + fields.map(a).join(", ") + " FROM " + raw + " a WHERE (" +
      f.parts.join(") AND (") + ") AND EXISTS (SELECT 1 FROM " + races + " r WHERE r.race_key=a.race_key AND " + sameSnapshot("r","a") +
      " AND NOT EXISTS (SELECT 1 FROM " + races + " n WHERE n.race_key=r.race_key AND " + raceRank("n") + " > " + raceRank("r") + "))" +
      " AND NOT EXISTS (SELECT 1 FROM " + raw + " h WHERE h.race_key=a.race_key AND h.horse_key=a.horse_key AND " +
      sameSnapshot("h","a") + " AND h.horse_index>a.horse_index)" +
      " ORDER BY " + order.join(", ") + " LIMIT ? OFFSET ?";
  }
  const handler = (feed, required = null) => async (req, res) => {
    try {
      const schema = await discover(feed);
      const f = buildFilters(schema, req.query, required);
      const rows = await query(runnerSql(schema, f), [...f.params, f.limit + 1, f.offset]);
      const hasMore = rows.length > f.limit;
      const data = rows.slice(0, f.limit).map(r => normalizeRow(r, schema, feed));
      return res.json({ data, count: data.length,
        page: { limit: f.limit, offset: f.offset, hasMore, nextOffset: f.offset + data.length },
        filters: { meetingDate: f.meetingDate, startDate: f.startDate, endDate: f.endDate },
        source: "LARRY", feedType: feed });
    } catch (err) {
      if (!err.status) console.error("[Larry]", feed, err.message);
      return res.status(err.status || 503).json({ error: err.status ? err.message : "Larry feed temporarily unavailable; check /api/larry/status." });
    }
  };

  app.get("/api/larry/status", async (req, res) => {
    const entries = await Promise.all(Object.keys(feeds).map(async feed => {
      try {
        const s = await discover(feed);
        return [feed, { available: true, indexes: indexStates[feed],
          table: s.rawTable, canonicalView: feeds[feed].base, targetTable: feeds[feed].target,
          mapping: s.mapping,
          derivedFields: { distance: "Race_Distance metres / 201.168", raceType: "Race_JumpsRace and breed when no direct value",
            Win: "positive finishing position, results only", distanceCumulative: "Horse_BeatenMargin (winner zero, results only)",
            sourceSystem: "LARRY", raceCountry: "normalized countryCode", nonRunner: "explicit flag or positive results position" },
          unmappedTimeformFields: s.targetFields.filter(k => !s.mapping[k] && !["distance","Win","distanceCumulative","raceCode","raceCountry","sourceSystem","source","dataSource","feedType","larry"].includes(k)),
          sourceColumns: s.raw.map(c => ({ name: c.Field, type: c.Type })) }];
      } catch (err) {
        return [feed, { available: false, indexes: indexStates[feed], error: "Larry or Timeform schema unavailable." }];
      }
    }));
    res.json({ source: "LARRY", feeds: Object.fromEntries(entries),
      notes: ["Owner/jockey filters match race-day names, not current/latest connections.",
        "Race start local wall-clock values are retained without applying the feed-wide offset; original local/UTC timestamp strings remain in larry.",
        "FinishingTime uses Race_OfficialTime; horseFinishingTime uses Horse_FinishTime.",
        "Prize amounts are exposed separately as reported and USD values; prizeFund/prizeMoneyWon and weightKg remain null until currency/carried-weight semantics are verified.",
        "Handicap ratings, assigned weight and source comments/silks remain distinct from Timeform ratings, actual carried weight and user notes.",
        "Unmapped fields are null; IDs are namespaced in horseCode/raceId and raw in sourceHorseId/sourceRaceId.",
        "Index readiness is independent of read availability."] });
  });
  for (const feed of Object.keys(feeds)) {
    const path = "/api/larry/" + feed;
    app.get(path, handler(feed));
    for (const [route, required] of Object.entries({
      horse: "horseName", horses: "horseNames", sire: "sireName", dam: "damName",
      damsire: "damsireName", owner: "ownerLatest", jockey: "jockeyLatest",
      trainer: "trainerFullName", race: "raceId"
    })) {
      // Accept the Timeform ownerLatest/jockeyLatest parameter AND the more
      // accurate ownerFullName/jockeyFullName name on the Larry routes.
      const h = handler(feed, required);
      app.get(path + "/" + route, (req, res) => {
        if (route === "owner" && req.query.ownerLatest == null && req.query.ownerFullName != null) return handler(feed, "ownerFullName")(req, res);
        if (route === "jockey" && req.query.jockeyLatest == null && req.query.jockeyFullName != null) return handler(feed, "jockeyFullName")(req, res);
        return h(req, res);
      });
    }
  }
}

// Start the server
app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
