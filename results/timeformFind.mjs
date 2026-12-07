/**
 * Timeform horse name search, server-side, for the racing² studies (the user, 7 December 2026: "Add a lookup route
 * to your backend").
 *
 *   GET /api/timeform/find-horses?prefix=AB&year=2019
 *
 * Proxies the Global Sports API's FindHorses/<prefix>/<foaling year> with the Railway variable SPORTS_API (never
 * sent to the browser) and returns each horse's identity and current trainer and owner: horseCode, horseName,
 * horseGender, foalingDate, sireName, damName, damSireName, trainerCode, trainerFullName, ownerFullName,
 * flatMasterRating. The upstream answers at most 1,000 horses a query and matches the start of the name, so the
 * response says `capped: true` when it hit that ceiling: a caller wanting every horse asks again one character longer.
 *
 * Read-only. Answers are cached in process for 24 hours and the route is rate limited (RATE_PER_MIN upstream calls a
 * minute across all callers), so it cannot be used to run the key's quota down.
 */

export const UPSTREAM = "https://www.globalsportsapi.com/RESTv1/HorseRacing/FindHorses";
export const CAP = 1000;
export const RATE_PER_MIN = 240;
export const TTL_MS = 24 * 60 * 60 * 1000;
export const FIELDS = [
  "horseCode", "horseName", "horseGender", "foalingDate", "sireName", "damName", "damSireName",
  "trainerCode", "trainerFullName", "ownerFullName", "flatMasterRating",
];
const PREFIX = /^[A-Z0-9][A-Z0-9 '.-]{0,5}$/;

/** The validated query, or { error }. A prefix is 1-6 characters: letters, digits, space, apostrophe, hyphen, full stop. */
export function parseFindParams(query, thisYear = new Date().getUTCFullYear()) {
  const prefix = String(query?.prefix ?? "").toUpperCase();
  const year = Number(query?.year);
  if (!PREFIX.test(prefix)) return { error: "prefix must be 1-6 characters: letters, digits, space, ' - ." };
  if (!Number.isInteger(year) || year < 1990 || year > thisYear) return { error: `year must be a foaling year 1990-${thisYear}` };
  return { prefix, year };
}

export const upstreamUrl = (prefix, year) => `${UPSTREAM}/${encodeURIComponent(prefix)}/${year}`;

/** Only the fields named above: nothing else the upstream returns leaves the server. */
export const project = (rows) => (Array.isArray(rows) ? rows : []).map((r) => Object.fromEntries(FIELDS.map((f) => [f, r?.[f] ?? null])));

/** A sliding one-minute window shared by every caller. */
export function rateLimiter(perMin = RATE_PER_MIN, now = () => Date.now()) {
  const stamps = [];
  return () => {
    const t = now();
    while (stamps.length && t - stamps[0] >= 60_000) stamps.shift();
    if (stamps.length >= perMin) return false;
    stamps.push(t);
    return true;
  };
}

/**
 * The handler. `fetchImpl` and `key` are injected so the tests run without the network or the key.
 * 400 on a bad query, 503 with no key, 429 over the rate, 502 when Timeform fails.
 */
export function createFindHorses({ key = () => process.env.SPORTS_API, fetchImpl = fetch, limiter = rateLimiter(), now = () => Date.now() } = {}) {
  const cache = new Map();
  return async (req, res) => {
    const q = parseFindParams(req.query);
    if (q.error) return res.status(400).json({ error: q.error });
    const apiKey = String(key() || "").trim();
    if (!apiKey) return res.status(503).json({ error: "Timeform lookup is not configured" });
    const ck = `${q.prefix}|${q.year}`;
    const hit = cache.get(ck);
    if (hit && now() - hit.at < TTL_MS) return res.json({ ...hit.body, cached: true });
    if (!limiter()) return res.status(429).json({ error: "Rate limit: try again in a minute" });
    try {
      const url = new URL(upstreamUrl(q.prefix, q.year));
      url.searchParams.set("gsaappkey", apiKey);
      const r = await fetchImpl(url, { headers: { Accept: "application/json", gsaappkey: apiKey }, signal: AbortSignal.timeout(60_000) });
      if (r.status === 404) {
        const body = { prefix: q.prefix, year: q.year, count: 0, capped: false, horses: [] };
        return res.json(body);
      }
      if (!r.ok) {
        const e = new Error(`Timeform returned HTTP ${r.status}`);
        e.upstreamStatus = r.status;
        throw e;
      }
      const data = await r.json();
      const horses = project(data?.value);
      const body = { prefix: q.prefix, year: q.year, count: horses.length, capped: horses.length >= CAP, horses,
        source: "Timeform Global Sports API FindHorses", fetchedAt: new Date(now()).toISOString() };
      if (cache.size > 5000) cache.clear();
      cache.set(ck, { at: now(), body });
      return res.json(body);
    } catch (err) {
      // the key travels in the URL, so it is never logged or returned
      console.error("[timeform find-horses]", q.prefix, q.year, err.upstreamStatus ?? err.name);
      return res.status(502).json({ error: "Unable to reach Timeform" });
    }
  };
}
