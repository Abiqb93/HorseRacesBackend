/**
 * What the Mill Ridge CRM accepts. Each record type has a field list; anything not on it is dropped,
 * each value is checked for type, length and allowed values, and a bad value is an error naming the
 * field, never a silent change. Pure: data in, { value, errors } out.
 */

export const ENUMS = {
  segment: ["breeder", "owner", "agent", "pinhooker", "syndicate", "trainer", "farm", "other"],
  stage: ["lead", "contacted", "engaged", "proposal", "booked", "lost", "dormant"],
  kind: ["call", "email", "meeting", "visit", "sale", "social", "content", "event", "note"],
  direction: ["in", "out"],
  dealStage: ["lead", "qualified", "proposal", "negotiation", "won", "lost"],
  dealType: ["season", "boarding", "sale", "syndicate", "foal_share"],
  mareStatus: ["maiden", "in_foal", "foaled", "open", "barren", "sold"],
  channel: ["email", "social", "event", "print", "direct"],
  campaignStatus: ["planned", "live", "done"],
  memberStatus: ["targeted", "sent", "opened", "replied", "booked"],
  contentKind: ["post", "video", "flyer", "newsletter", "article", "photo"],
  contentChannel: ["instagram", "linkedin", "x", "facebook", "email", "web", "print"],
  ageBand: ["under 30", "30-44", "45-59", "60+"],
  surface: ["turf", "dirt", "synthetic"],
  distance: ["sprint", "mile", "middle", "route"],
};

const str = (max) => (v) => {
  if (v === null || v === undefined || v === "") return { ok: null };
  if (typeof v !== "string" && typeof v !== "number") return { err: "must be text" };
  const s = String(v).trim();
  if (s.length > max) return { err: `at most ${max} characters` };
  return { ok: s || null };
};
const oneOf = (list) => (v) => {
  if (v === null || v === undefined || v === "") return { ok: null };
  return list.includes(v) ? { ok: v } : { err: `one of ${list.join(", ")}` };
};
const int = (min, max) => (v) => {
  if (v === null || v === undefined || v === "") return { ok: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return { err: `a whole number from ${min} to ${max}` };
  return { ok: n };
};
const date = (v) => {
  if (v === null || v === undefined || v === "") return { ok: null };
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) return { err: "a date, YYYY-MM-DD" };
  return { ok: s };
};
const email = (v) => {
  const r = str(254)(v);
  if (r.err || r.ok === null) return r;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.ok) ? r : { err: "an email address" };
};
const url = (hosts = null) => (v) => {
  const r = str(500)(v);
  if (r.err || r.ok === null) return r;
  let u;
  try {
    u = new URL(r.ok);
  } catch {
    return { err: "a web address starting https://" };
  }
  if (u.protocol !== "https:") return { err: "a web address starting https://" };
  if (hosts && !hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) return { err: `a ${hosts[0]} address` };
  return { ok: u.toString() };
};
/** "@millridgefarm", "millridgefarm" or an instagram.com address: kept as the bare handle. */
const instagram = (v) => {
  const r = str(300)(v);
  if (r.err || r.ok === null) return r;
  let h = r.ok;
  const m = h.match(/^https?:\/\/(?:www\.)?instagram\.com\/([^/?#]+)/i);
  if (m) h = m[1];
  h = h.replace(/^@/, "");
  return /^[A-Za-z0-9._]{1,30}$/.test(h) ? { ok: h.toLowerCase() } : { err: "an Instagram handle" };
};
const list = (item, maxItems = 30) => (v) => {
  if (v === null || v === undefined) return { ok: [] };
  if (!Array.isArray(v)) return { err: "a list" };
  if (v.length > maxItems) return { err: `at most ${maxItems} items` };
  const out = [];
  for (const x of v) {
    const r = item(x);
    if (r.err) return { err: `each item ${r.err}` };
    if (r.ok !== null) out.push(r.ok);
  }
  return { ok: [...new Set(out)] };
};
const obj = (fields) => (v) => {
  if (v === null || v === undefined) return { ok: {} };
  if (typeof v !== "object" || Array.isArray(v)) return { err: "an object" };
  const { value, errors } = check(fields, v);
  return errors.length ? { err: errors.join("; ") } : { ok: value };
};

const PREFS = {
  stallions: list(str(20), 20),
  budgetMin: int(0, 10_000_000),
  budgetMax: int(0, 10_000_000),
  mareTypes: list(str(60), 20),
  surfaces: list(oneOf(ENUMS.surface), 3),
  distances: list(oneOf(ENUMS.distance), 4),
  sales: list(str(60), 20),
  notes: str(2000),
};
const DEMOGRAPHICS = {
  ageBand: oneOf(ENUMS.ageBand),
  nationality: str(60),
  languages: list(str(30), 10),
  yearsInBreeding: int(0, 100),
  maresOwned: int(0, 10_000),
};

export const SCHEMAS = {
  client: {
    name: str(200), company: str(200), title: str(120), email, phone: str(40),
    country: str(80), region: str(80), city: str(80),
    segment: oneOf(ENUMS.segment), stage: oneOf(ENUMS.stage), owner_user: str(64), source: str(120),
    linkedin_url: url(["linkedin.com"]), instagram, website: url(),
    tags: list(str(40), 30), prefs: obj(PREFS), demographics: obj(DEMOGRAPHICS), notes: str(5000),
  },
  interaction: {
    at: date, kind: oneOf(ENUMS.kind), direction: oneOf(ENUMS.direction), summary: str(2000),
    stallion_id: str(20), content_id: int(1, 2 ** 31 - 1), campaign_id: int(1, 2 ** 31 - 1),
  },
  deal: {
    title: str(200), type: oneOf(ENUMS.dealType), client_id: int(1, 2 ** 31 - 1), stallion_id: str(20), mare_id: int(1, 2 ** 31 - 1),
    mare_name: str(120), mare_ref: str(200), season: int(2000, 2100), stage: oneOf(ENUMS.dealStage),
    value: int(0, 100_000_000), probability: int(0, 100), expected_close: date, owner_user: str(64), notes: str(2000),
  },
  campaign: {
    name: str(200), channel: oneOf(ENUMS.channel), stallion_id: str(20), status: oneOf(ENUMS.campaignStatus),
    starts: date, ends: date, goal: str(300), notes: str(5000),
  },
  content: {
    title: str(200), kind: oneOf(ENUMS.contentKind), channel: oneOf(ENUMS.contentChannel), url: url(),
    stallion_id: str(20), campaign_id: int(1, 2 ** 31 - 1), published_at: date,
    reach: int(0, 1_000_000_000), engagement: int(0, 1_000_000_000), notes: str(2000),
  },
};

SCHEMAS.mare = {
  name: str(120), yob: int(1980, 2100), colour: str(20), sire: str(120), dam: str(120), damsire: str(120),
  client_id: int(1, 2 ** 31 - 1), status: oneOf(ENUMS.mareStatus), covered_by: str(20), covered_by_name: str(120),
  cover_date: date, due_date: date, location: str(80), boarding_rate: int(0, 10_000), notes: str(2000), pedigree_ref: str(40),
};
SCHEMAS.task = {
  title: str(200), client_id: int(1, 2 ** 31 - 1), deal_id: int(1, 2 ** 31 - 1), due_at: date,
  done: (v) => (v === null || v === undefined ? { ok: null } : typeof v === "boolean" || v === 0 || v === 1 ? { ok: v ? 1 : 0 } : { err: "true or false" }),
  owner_user: str(64), notes: str(2000),
};

/** A deal's chance of closing when none is entered: the stage's default. */
export const STAGE_PROBABILITY = { lead: 10, qualified: 25, proposal: 50, negotiation: 75, won: 100, lost: 0 };

export const REQUIRED = {
  client: ["name"],
  interaction: ["at", "kind", "summary"],
  deal: ["client_id"],
  mare: ["name"],
  task: ["title"],
  campaign: ["name"],
  content: ["title"],
};

/** Fields present in `input` checked against `fields`; unknown keys dropped. */
export function check(fields, input) {
  const value = {};
  const errors = [];
  for (const [k, rule] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(input ?? {}, k)) continue;
    const r = rule(input[k]);
    if (r.err) errors.push(`${k}: ${r.err}`);
    else value[k] = r.ok;
  }
  return { value, errors };
}

/** A whole record (create) or the fields sent (update). */
export function validate(type, input, { partial = false } = {}) {
  const { value, errors } = check(SCHEMAS[type], input);
  if (!partial) for (const k of REQUIRED[type]) if (value[k] === null || value[k] === undefined) errors.push(`${k}: required`);
  if (partial) for (const k of REQUIRED[type]) if (k in value && value[k] === null) errors.push(`${k}: required`);
  if (type === "client" && value.prefs?.budgetMin != null && value.prefs?.budgetMax != null && value.prefs.budgetMin > value.prefs.budgetMax) {
    errors.push("prefs: budgetMin above budgetMax");
  }
  if (type === "deal" && !partial && (value.type ?? "season") === "season" && !value.stallion_id) errors.push("stallion_id: required for a season");
  if (type === "mare" && value.cover_date && value.due_date && value.cover_date > value.due_date) errors.push("due_date: before cover_date");
  if (type === "campaign" && value.starts && value.ends && value.starts > value.ends) errors.push("ends: before starts");
  return { value, errors };
}
