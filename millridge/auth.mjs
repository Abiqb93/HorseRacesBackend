/**
 * Sign-in for the Mill Ridge CRM. The rest of this server trusts whatever user id the browser sends;
 * these routes do not. A user signs in with their existing account (UserAccounts, bcrypt), must be on
 * the Mill Ridge team (MILLRIDGE_MEMBERS, user ids), and gets a random token. Only its SHA-256 is
 * stored (mr_sessions), so a copy of the table opens nothing. Every CRM request carries the token as
 * "Authorization: Bearer <token>".
 */
import crypto from "node:crypto";

export const SESSION_HOURS = 12;

export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

/** "a, b ,C" -> Set{"a","b","c"}: user ids compared without case. */
export function memberSet(value) {
  return new Set(
    String(value ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function bearer(req) {
  const h = String(req.get?.("Authorization") ?? req.headers?.authorization ?? "");
  const m = h.match(/^Bearer\s+([A-Za-z0-9_-]{20,200})$/);
  return m ? m[1] : null;
}

/**
 * Failed sign-ins: at most `max` in `windowMs` for one email or one address, then refused until the
 * window passes. Held in memory: a restart clears it, which only ever loosens it.
 */
export function makeLimiter({ max = 8, windowMs = 15 * 60_000, now = () => Date.now() } = {}) {
  const hits = new Map();
  const live = (k) => (hits.get(k) ?? []).filter((t) => now() - t < windowMs);
  return {
    blocked: (...keys) => keys.some((k) => live(k).length >= max),
    fail: (...keys) => keys.forEach((k) => hits.set(k, [...live(k), now()])),
    clear: (...keys) => keys.forEach((k) => hits.delete(k)),
  };
}
