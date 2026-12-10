/**
 * The team's own record of a horse or a mare (mr_horse_records): its status now, the farm's share, the partners with
 * theirs, notes. What no feed holds (10 Dec 2026, Winchell: "we are going to have to create and assign these manually in
 * the site ... a section to maintain a part on the horse profile of % ownership and partners"; "a "Historic Mares" or
 * Archive section"). Checked here, written by the router.
 */
export const KINDS = { horse: ["owned", "sold", "claimed", "retired", "died"], mare: ["band", "retired", "sold", "moved", "died"] };

const share = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 1000) / 1000 : NaN;
};
const text = (v, max) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null);

/** { value, errors } for a PUT body: status, own_share, partners [{ name, share, client_id }], notes, name. */
export function checkRecord(kind, body = {}) {
  const errors = [];
  if (!KINDS[kind]) return { value: null, errors: ["Unknown kind."] };
  const status = text(body.status, 20);
  if (status && !KINDS[kind].includes(status)) errors.push(`Status must be one of ${KINDS[kind].join(", ")}.`);
  const own = share(body.own_share);
  if (Number.isNaN(own)) errors.push("The share is a percentage from 0 to 100.");
  const raw = Array.isArray(body.partners) ? body.partners.slice(0, 40) : [];
  const partners = [];
  for (const p of raw) {
    const name = text(p?.name, 160);
    const s = share(p?.share);
    if (!name) continue;
    if (Number.isNaN(s)) errors.push(`${name}: the share is a percentage from 0 to 100.`);
    const cid = Number(p?.client_id);
    partners.push({ name, share: Number.isNaN(s) ? null : s, client_id: Number.isInteger(cid) && cid > 0 ? cid : null });
  }
  const total = (Number.isNaN(own) ? 0 : own ?? 0) + partners.reduce((t, p) => t + (p.share ?? 0), 0);
  if (total > 100.0005) errors.push(`The shares add up to ${Math.round(total * 1000) / 1000}%, more than 100%.`);
  return { value: { status, own_share: Number.isNaN(own) ? null : own, partners, notes: text(body.notes, 4000), name: text(body.name, 120) }, errors };
}

/** A row as the site reads it. */
export function recordOut(r) {
  if (!r) return null;
  let partners = [];
  try {
    partners = JSON.parse(r.partners || "[]");
  } catch {
    partners = [];
  }
  return { kind: r.kind, key: r.horse_key, name: r.name, status: r.status, own_share: r.own_share === null ? null : Number(r.own_share),
    partners, notes: r.notes, updated_at: r.updated_at, updated_by: r.updated_by };
}
