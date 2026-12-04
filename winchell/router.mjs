/**
 * /api/winchell: the Winchell Thoroughbreds CRM (tomwilson41986/winchell on Netlify): clients (partners, co-owners,
 * trainers, breeders), engagement, mares, the action list and the team, as the Mill Ridge CRM keeps them
 * (millridge/router.mjs), on tables of its own.
 *
 * The Mill Ridge router runs unchanged against this database handle, which names every mr_ table wc_ instead (in the
 * SQL text, and where a table name is passed as a value: the added-columns check). Nothing of Mill Ridge's is read or
 * written. The team is WINCHELL_OWNER (default tomwilson41986) plus WINCHELL_MEMBERS / WINCHELL_ADMINS and wc_members;
 * Mill Ridge's MILLRIDGE_* settings never reach it. Open to every visitor as Mill Ridge is (2 December 2026: "Fully
 * open"); WINCHELL_OPEN=0 asks for a sign-in again.
 */
import { createRouter as crmRouter } from "../millridge/router.mjs";
import { EXAMPLES } from "./examples.mjs";

export const PREFIX = "wc_";

/** Every mr_ table named wc_: in the SQL, and a value that is exactly a table name. */
export const toWinchell = (sql) => String(sql).replace(/\bmr_/g, PREFIX);
const asTable = (v) => (typeof v === "string" && /^mr_[a-z_]+$/.test(v) ? PREFIX + v.slice(3) : v);

export function winchellDb(db) {
  return {
    query(sql, params, cb) {
      if (typeof params === "function") return db.query(toWinchell(sql), params);
      return db.query(toWinchell(sql), Array.isArray(params) ? params.map(asTable) : params, cb);
    },
  };
}

export function winchellEnv(env = process.env) {
  return { MILLRIDGE_OWNER: env.WINCHELL_OWNER, MILLRIDGE_MEMBERS: env.WINCHELL_MEMBERS, MILLRIDGE_ADMINS: env.WINCHELL_ADMINS };
}

export function createRouter({ db, bcrypt, env = process.env, ...rest }) {
  return crmRouter({ db: winchellDb(db), bcrypt, env: winchellEnv(env), examples: EXAMPLES, label: "winchell", open: env.WINCHELL_OPEN !== "0", ...rest });
}
