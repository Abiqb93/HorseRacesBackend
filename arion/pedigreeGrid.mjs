/**
 * A pedigree from Arion: its "5x5 pedigree grid" report, read into the
 * shape the pedigree cache holds.
 *
 * The cache was filled from Equineline, through a scraper whose key the
 * source now rejects; until it is replaced nothing new can be fetched that
 * way. Arion holds the same five generations — the 5x5 grid is one HTML
 * table with all 62 ancestors — and the user's subscription is not metered,
 * so a mare's chart can come from there instead, in about ten seconds.
 *
 * What the grid has that Equineline's record has not: nothing. What it
 * lacks: Equineline's reference numbers (so an Arion chart is keyed by a
 * reference of our own, made from her name and year), country and year on
 * the fourth and fifth generations (names only there), and Equineline's
 * dosage, nicking and auction fields. Inbreeding is worked out on the site
 * from the names, so that is unaffected.
 *
 * The page lays the grid out with rowspans — 16 for the parents, 8 for the
 * grandparents, 4, 2, and 1 for the fifth generation — and in document
 * order the ancestors of each generation come top to bottom, which is the
 * order the cache numbers them. Between the names sit small cells: an
 * inbreeding marker before some, a count of appearances after the fifth
 * generation's. They hold digits or nothing; a horse's name has letters.
 */

import { createHash } from "node:crypto";

import { decodeHtml } from "./client.mjs";
import { normaliseName } from "../pedigree/store.mjs";

/** The five-generation grid, by its id in the client's report list (client.mjs REPORTS). */
export const GRID_REPORT = "grid-5";
/**
 * The grids by depth. The 6x6 and 7x7 reach the generations where a horse
 * like Northern Dancer now sits in a young horse's pedigree (24 November
 * 2026, on deep linebreeding: "the eighth and ninth generation ... over 20
 * crosses").
 */
export const GRID_REPORTS = { 4: "grid-4", 5: GRID_REPORT, 6: "grid-6", 7: "grid-7" };

/** Generation by the rowspan the page gives its cells, for a grid of `generations`. */
export const byRowspan = (generations = 5) =>
  Object.fromEntries(Array.from({ length: generations }, (_, i) => [2 ** (generations - 1 - i), i + 1]));
export const FULL_ANCESTOR_COUNT = 62;
/** Every ancestor in a grid of `generations`: 62 in five, 126 in six, 254 in seven. */
export const ancestorCount = (generations = 5) => 2 ** (generations + 1) - 2;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const unescape = (s) =>
  String(s ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

/** The words of a scrap of markup. */
const clean = (html) => unescape(String(html ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** "DANSILI (GB)" → { name: "Dansili", country: "GB" }; the page shouts the parents' names. */
export function splitName(raw) {
  const s = clean(raw);
  const m = s.match(/^(.*?)\s*\(([A-Za-z]{2,3})\)\s*$/);
  const bare = (m ? m[1] : s).trim();
  const name = bare === bare.toUpperCase() && /[A-Z]/.test(bare) ? titleCase(bare) : bare;
  return { name, country: m ? m[2].toUpperCase() : null };
}

// "ADMIRAL'S VOYAGE" → "Admiral's Voyage": a word starts after a space, a bracket or a hyphen, not an apostrophe
const titleCase = (s) =>
  s.toLowerCase().replace(/(^|[\s(-])([a-z])/g, (_, before, c) => before + c.toUpperCase());

const withCountry = ({ name, country }) => (country ? `${name} (${country})` : name);

/** The path to a position: generation 2, position 1 is SD (the sire's dam). */
export const pathOf = (generation, position) =>
  position.toString(2).padStart(generation, "0").replace(/0/g, "S").replace(/1/g, "D");

/** "B. 1996" → { color: "b", year: 1996 }; a line that is something else is left alone. */
const colourYear = (line) => {
  const m = String(line ?? "").match(/^([A-Za-z][A-Za-z. /]*?)\s*(1[89]\d\d|20\d\d)$/);
  if (!m) return null;
  return { color: m[1].replace(/\.$/, "").trim().toLowerCase(), year: Number(m[2]) };
};

/** "f:1487 r:1262 w:909 SW:154": what the sire line's horses have had. */
const progenyOf = (line) => {
  const m = String(line ?? "").match(/f:(\d+)\s+r:(\d+)\s+w:(\d+)\s+SW:(\d+)/i);
  return m ? { foals: Number(m[1]), runners: Number(m[2]), winners: Number(m[3]), stakes_winners: Number(m[4]) } : null;
};

/** Is this the new site's grid (17 December 2026): a CSS grid of div.pg-cell, not a table? */
export const isNewGrid = (html) => /class="pg-cell"/.test(String(html ?? ""));

/**
 * The new site's grid. Each ancestor is a div.pg-cell carrying its generation
 * (data-gen), its name (data-name) and where it starts down the grid
 * ("grid-row:9 / span 8"), so the order down the page is read from the row,
 * not from where the cell falls in the markup. Its lines are those of the old
 * grid: name, colour and year, record, and the sire line's progeny; the last
 * generation adds its family number in a cell of its own, which is not read
 * as a line.
 */
export function parseNewAncestors(html, generations = 5) {
  const cells = [];
  // each cell runs from its own opening tag to the next cell's
  for (const chunk of String(html ?? "").split(/<div class="pg-cell"/).slice(1)) {
    const close = chunk.indexOf(">");
    const attrs = chunk.slice(0, close);
    const m = [null, attrs, chunk.slice(close + 1)];
    const generation = Number(/data-gen="(\d+)"/.exec(attrs)?.[1]);
    const row = Number(/grid-row:\s*(\d+)/.exec(attrs)?.[1]);
    const named = unescape(/data-name="([^"]*)"/.exec(attrs)?.[1] ?? "");
    const stnd = /<div class="stnd">([\s\S]*?)<\/div>/.exec(m[2])?.[1] ?? "";
    const lines = stnd.split(/<br\s*\/?>/i).map(clean).filter(Boolean);
    if (!generation || generation > generations || !Number.isFinite(row) || !(named || lines[0])) continue;
    cells.push({ generation, row, name: named || lines[0], lines });
  }
  cells.sort((a, b) => a.generation - b.generation || a.row - b.row);
  const counts = new Array(generations + 1).fill(0);
  return cells.map((c) => {
    const { name, country } = splitName(c.name);
    const cy = colourYear(c.lines[1]);
    const rest = c.lines.slice(cy ? 2 : 1);
    const progeny = rest.map(progenyOf).find(Boolean) ?? null;
    const record = rest.find((l) => !progenyOf(l)) ?? null;
    const position = counts[c.generation]++;
    const display = withCountry({ name, country });
    return {
      generation: c.generation,
      position,
      path: pathOf(c.generation, position),
      display_name: display,
      name: display,
      on_file: false,
      prefix: null,
      year_short: cy ? String(cy.year).slice(2) : null,
      foaling_year: cy?.year ?? null,
      color: cy?.color ?? null,
      reference_number: null,
      ...(record ? { record } : {}),
      ...(progeny ? { progeny } : {}),
    };
  });
}

/**
 * Whose the new site's grid is: the page's subtitle, which the client keeps
 * in a meta tag when it takes the grid out of Arion's page
 * ("Frankel (GB) 2008", or "Sire (AUS) 2006 × Dam (IRE) 2022" for a mating,
 * which names no one horse and gives no subject).
 */
export function parseNewSubject(html) {
  const meta = /<meta name="arion-subject" content="([^"]*)"/.exec(String(html ?? ""))?.[1];
  const text = clean(meta ?? "");
  if (!text || /\s[×x]\s/.test(text)) return null;
  const m = text.match(/^(.+?)\s*\(\s*([A-Za-z]{2,4})\s*\)\s*(1[89]\d\d|20\d\d)?/);
  if (!m) return null;
  return { name: splitName(m[1]).name, country: m[2].toUpperCase(), year: m[3] ? Number(m[3]) : null, colour: null, sex: null, sire: null, dam: null, damsire: null };
}

/** The ancestors on the page, in the cache's order and shape; `generations` is the grid's depth. */
export function parseAncestors(html, generations = 5) {
  if (isNewGrid(html)) return parseNewAncestors(html, generations);
  const BY_ROWSPAN = byRowspan(generations);
  const counts = new Array(generations + 1).fill(0);
  const out = [];
  // the grid's own table only: a cell after it with a horse's name in it (a
  // note, a table of lines) read as one more ancestor in the last generation
  // ("127 ancestors, 2/4/8/16/32/65", 26 November 2026)
  const page = String(html ?? "");
  const start = page.search(/<td\b[^>]*rowspan/i);
  const end = start >= 0 ? page.indexOf("</table>", start) : -1;
  const grid = start >= 0 && end > start ? page.slice(page.lastIndexOf("<table", start) >= 0 ? page.lastIndexOf("<table", start) : 0, end) : page;
  for (const m of grid.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)) {
    const rowspan = Number(/rowspan\s*=\s*"?(\d+)/i.exec(m[1])?.[1] ?? 1);
    const generation = BY_ROWSPAN[rowspan];
    const lines = m[2].split(/<br\s*\/?>/i).map(clean).filter(Boolean);
    // the marker and count cells hold digits or nothing; a horse has letters
    if (!generation || !lines.length || !/[A-Za-z]/.test(lines[0])) continue;
    const { name, country } = splitName(lines[0]);
    const cy = colourYear(lines[1]);
    const rest = lines.slice(cy ? 2 : 1);
    const progeny = rest.map(progenyOf).find(Boolean) ?? null;
    const record = rest.find((l) => !progenyOf(l)) ?? null;
    const position = counts[generation]++;
    const display = withCountry({ name, country });
    out.push({
      generation,
      position,
      path: pathOf(generation, position),
      display_name: display,
      name: display,
      on_file: false,
      prefix: null,
      year_short: cy ? String(cy.year).slice(2) : null,
      foaling_year: cy?.year ?? null,
      color: cy?.color ?? null,
      reference_number: null,
      ...(record ? { record } : {}),
      ...(progeny ? { progeny } : {}),
    });
  }
  return out;
}

/** The horse the page is for, from its heading: "PRUDENZIA (IRE) 2005 Bay filly / by Dansili - Platonic, by Zafonic". */
export function parseSubject(html) {
  // the heading sits above the grid; the grid's own bold cell is the sire
  const above = String(html ?? "").split(/<table\b/i)[0];
  const h = above.match(/<b>\s*([^<]+?)\s*<\/b>\s*(?:<br\s*\/?>\s*)?(by\s+[^<]+)?/i);
  if (!h) return null;
  // the name runs to her country or, without one, to her year: a lazy match
  // alone stopped at the first word, and "ALLEGHENY CREEK (USA) 2010 Bay mare"
  // read as Allegheny (26 November 2026)
  const text = clean(h[1]);
  const head =
    text.match(/^(.+?)\s+\(([A-Za-z]{2,3})\)(?:\s+(1[89]\d\d|20\d\d))?(?:\s+(.*))?$/) ??
    (() => {
      const m = text.match(/^(.+?)\s+(1[89]\d\d|20\d\d)(?:\s+(.*))?$/);
      return m ? [m[0], m[1], undefined, m[2], m[3]] : [text, text, undefined, undefined, undefined];
    })();
  if (!head || !head[1]) return null;
  const words = clean(head[4]).split(" ").filter(Boolean);
  const sex = words.length ? words[words.length - 1].toLowerCase() : null;
  const colour = words.length > 1 ? words.slice(0, -1).join(" ") : null;
  const parents = clean(h[2] ?? "").match(/^by\s+(.+?)\s+-\s+(.+?)(?:,\s*by\s+(.+?))?$/i);
  return {
    name: splitName(head[1]).name,
    country: head[2] ? head[2].toUpperCase() : null,
    year: head[3] ? Number(head[3]) : null,
    colour,
    sex: /^(filly|mare|colt|horse|gelding|rig)$/.test(sex ?? "") ? sex : null,
    sire: parents?.[1] ?? null,
    dam: parents?.[2] ?? null,
    damsire: parents?.[3] ?? null,
  };
}

/** Arion's own inbreeding lines after the grid: "Northern Dancer (CAN) 1961 : 4m x 5m". */
export function parseInbreeding(html) {
  const after = String(html ?? "").split(/<\/table>/i)[1] ?? "";
  const out = [];
  for (const m of after.matchAll(/<span[^>]*>([^<]+)<\/span>\s*:\s*([^<]+)/g)) {
    const ancestor = clean(m[1]);
    const crosses = clean(m[2]);
    if (ancestor && crosses) out.push({ ancestor, crosses_text: crosses });
  }
  return out;
}

/**
 * The inbreeding in a grid, in Equineline's shape: every ancestor met more
 * than once, its crosses by generation (the parents are 1) and side, sire's
 * side first, nearest first on each side, as "4S X 3D". The new grid lists none of its own (17 December
 * 2026: Circios, Kingman x Could It Be Love, carries Danzig 4S X 3D, and the
 * Pedigree page read the empty list as "None through the fifth cross").
 * The same name with a different foaling year is a different horse.
 */
export function inbreedingOf(ancestors = []) {
  const seen = new Map();
  for (const a of ancestors) {
    if (!a?.name || !/^[SD]+$/.test(a.path ?? "")) continue;
    const key = `${normaliseName(a.name)}|${a.foaling_year ?? ""}`;
    if (!seen.has(key)) seen.set(key, { ancestor: a.name, crosses: [] });
    seen.get(key).crosses.push({ generation: a.path.length, side: a.path[0], path: a.path });
  }
  const lines = [...seen.values()].filter((l) => l.crosses.length > 1);
  for (const l of lines) l.crosses.sort((x, y) => (x.side === y.side ? x.generation - y.generation || x.path.localeCompare(y.path) : x.side === "S" ? -1 : 1));
  const closest = (l) => Math.min(...l.crosses.map((c) => c.generation));
  return lines
    .sort((x, y) => closest(x) - closest(y) || y.crosses.length - x.crosses.length)
    .map((l) => ({
      ancestor: l.ancestor,
      crosses: l.crosses.map(({ generation, side }) => ({ generation, side })),
      crosses_text: l.crosses.map((c) => `${c.generation}${c.side}`).join(" X "),
    }));
}

/**
 * The whole page. Throws when it does not read as five full generations:
 * a page that is not the grid, or a grid Arion cut short, must not be filed
 * as a chart.
 */
export function parseGrid(html, { generations = 5 } = {}) {
  const ancestors = parseAncestors(html, generations);
  const perGeneration = Array.from({ length: generations }, (_, i) => ancestors.filter((a) => a.generation === i + 1).length);
  if (ancestors.length !== ancestorCount(generations) || perGeneration.some((n, i) => n !== 2 ** (i + 1))) {
    const words = { 4: "four", 5: "five", 6: "six", 7: "seven" }[generations] ?? String(generations);
    throw new Error(`Arion's page did not read as a ${words}-generation grid (${ancestors.length} ancestors, ${perGeneration.join("/")} by generation)`);
  }
  // the new grid lists no inbreeding of its own, so it is worked out from the grid
  const inbreeding = isNewGrid(html) ? inbreedingOf(ancestors) : parseInbreeding(html);
  return {
    subject: isNewGrid(html) ? parseNewSubject(html) : parseSubject(html),
    ancestors,
    inbreeding,
    inbreedingText: inbreeding.map((i) => `${i.ancestor}: ${i.crosses_text}`).join("; ") || null,
  };
}

/**
 * The cache key for a chart from Arion: ours, since Arion gives none that
 * lasts (its search tokens are a session's). Her name and year, hashed to
 * fit the column; stable, so fetching her again overwrites rather than
 * duplicates.
 */
export const referenceFor = ({ name, year = null }) =>
  `arion:${createHash("sha1").update(`${normaliseName(name)}|${year ?? ""}`).digest("hex").slice(0, 24)}`;

const SEX_WORD = { f: "Filly", filly: "Filly", m: "Mare", mare: "Mare", c: "Colt", colt: "Colt", h: "Horse", horse: "Horse", g: "Gelding", gelding: "Gelding", r: "Rig", rig: "Rig" };
export const sexWord = (s) => SEX_WORD[String(s ?? "").trim().toLowerCase()] ?? null;

/** The payload the cache stores and the site reads, in Equineline's shape with Arion's content. */
export function payloadFor(parsed, { name = "", year = null, country = null, sex = null, generations = 5 } = {}) {
  const subject = parsed?.subject ?? {};
  const bare = subject.name || splitName(name).name;
  const cc = subject.country ?? splitName(name).country ?? (country ? String(country).toUpperCase() : null);
  const display = withCountry({ name: bare, country: cc });
  const foaled = subject.year ?? (Number.isFinite(Number(year)) && Number(year) > 1700 ? Number(year) : null);
  const sire = parsed.ancestors.find((a) => a.path === "S") ?? null;
  const dam = parsed.ancestors.find((a) => a.path === "D") ?? null;
  const damsire = parsed.ancestors.find((a) => a.path === "DS") ?? null;
  return {
    source: "arion",
    report: `${generations}x${generations}`,
    horse: {
      name: display,
      reference_number: referenceFor({ name: display, year: foaled }),
      color: subject.colour ?? null,
      sex: sexWord(subject.sex) ?? sexWord(sex),
      foaled: foaled ? String(foaled) : null,
      foaled_in: null,
      sire: subject.sire ?? sire?.name ?? null,
      dam: subject.dam ?? dam?.name ?? null,
      damsire: subject.damsire ?? damsire?.name ?? null,
      starts: null,
      highlight: null,
    },
    ancestors: parsed.ancestors,
    inbreeding: parsed.inbreeding ?? [],
    inbreeding_text: parsed.inbreedingText ?? null,
    breeder: null,
  };
}

/* ------------------------------------------------------------- the fetch */

const bareKey = (s) => normaliseName(splitName(s).name);

/**
 * Which of the horses Arion listed is the one asked for.
 *
 * Arion's own narrowing (`best`) is taken when it made one. Otherwise the
 * name must match, and her year, country and sire must agree where both
 * sides know them; one left is hers, none or several is not a guess to make.
 * A row's cells are name, country, year, sire, dam, sex.
 */
export function chooseCandidate(candidates = [], { name = "", year = null, country = null, sire = null, dam = null } = {}) {
  const wantKey = bareKey(name);
  const wantSire = sire ? bareKey(sire) : null;
  const wantDam = dam ? bareKey(dam) : null;
  const fits = (c, { y = null, cc = null, parents = true } = {}) => {
    const cells = c?.cells ?? [];
    if (bareKey(cells[0] ?? c?.label ?? "") !== wantKey) return false;
    const got = Number(cells[2]);
    if (y && got > 1700 && got !== y) return false;
    const gotCc = String(cells[1] ?? "").trim().toUpperCase();
    if (cc && gotCc && gotCc !== cc) return false;
    if (!parents) return true;
    const s = cells[3] ? bareKey(cells[3]) : null;
    if (wantSire && s && s !== wantSire) return false;
    const d = cells[4] ? bareKey(cells[4]) : null;
    if (wantDam && d && d !== wantDam) return false;
    return true;
  };
  const want = { y: Number(year) > 1700 ? Number(year) : null, cc: country ? String(country).trim().toUpperCase() : null };
  // Arion's own best match is taken only when her sire and dam agree with it:
  // asked for a 2021 Araminta it named Araminta (FR) by French Fifteen, and
  // the mare meant was Araminta (IRE) 2020 by Gleneagles (17 November 2026)
  const best = candidates.find((c) => c?.best && fits(c, want));
  if (best) return { one: best, among: candidates };
  const among = candidates.filter((c) => fits(c, want));
  if (among.length === 1) return { one: among[0], among };
  // a row's year or country can be wrong: her sire and dam together, with
  // neither, still name her when only one horse of the name has both
  if (!among.length && wantSire && wantDam) {
    const byParents = candidates.filter((c) => fits(c, {}) && (c?.cells ?? [])[3] && (c?.cells ?? [])[4]);
    if (byParents.length === 1) return { one: byParents[0], among: byParents, byParents: true };
  }
  return { one: null, among };
}

/** A candidate as the mare pages list a namesake: the shape Equineline's matches take. */
export const asMatch = (c) => {
  const cells = c?.cells ?? [];
  return {
    name: withCountry({ name: splitName(cells[0] ?? c?.label ?? "").name, country: cells[1] ? String(cells[1]).toUpperCase() : null }),
    foaling_year: Number(cells[2]) > 1700 ? Number(cells[2]) : null,
    sex: sexWord(cells[5]),
    sire: cells[3] || null,
    dam: cells[4] || null,
    reference_number: null,
    arion: c?.label ?? null,
  };
};

/**
 * The fetcher. `loadArion` hands back `{ client }`, the Arion client the
 * server already runs (one browser session, one queue); nothing here talks
 * to Arion on its own.
 */
export function createGridFetcher({ loadArion, log = console }) {
  async function fetchGrid({ name, year = null, country = null, sire = null, dam = null, userId = null, generations = 5, keep = true } = {}) {
    const reportId = GRID_REPORTS[generations];
    if (!reportId) throw new Error(`Arion's grids are 4x4 to 7x7, not ${generations}`);
    if (!String(name ?? "").trim()) throw new Error("a name is needed to ask Arion for a pedigree");
    const { client } = await loadArion();
    if (typeof client.configured === "function" && !client.configured()) {
      const err = new Error("Arion is not configured on this server (ARION_USERNAME and ARION_PASSWORD)");
      err.unconfigured = true;
      throw err;
    }
    const found = await client.search({ kind: "named", name, year: year ?? null, country: country ?? "" });
    if (!found?.found || !found.candidates?.length) {
      const err = new Error(found?.text || `Arion holds no horse called ${name}`);
      err.notFound = true;
      throw err;
    }
    const pick = chooseCandidate(found.candidates, { name, year, country, sire, dam });
    if (!pick.one) {
      const err = new Error(
        pick.among.length
          ? `Arion lists ${pick.among.length} horses called ${name}${year ? ` foaled ${year}` : ""}; her country or sire would tell them apart`
          : `Arion lists no ${name}${year ? ` foaled ${year}` : ""}${country ? ` in ${country}` : ""}; ${found.candidates.length} other horse${found.candidates.length === 1 ? "" : "s"} of the name`,
      );
      err.ambiguous = pick.among.length > 1;
      err.notFound = pick.among.length === 0;
      err.count = pick.among.length;
      err.matches = pick.among.map(asMatch);
      throw err;
    }
    const out = await client.report({ token: pick.one.token, reportId, userId, keep });
    const page = (out?.files ?? []).find((f) => f.kind === "html");
    if (!page) throw new Error(out?.note || `Arion built the ${generations}x${generations} grid but handed over no page for it`);
    const got = await client.file(page.id);
    const html = typeof got?.body === "string" ? got.body : decodeHtml(got?.body ?? Buffer.alloc(0), got?.type ?? "");
    const parsed = parseGrid(html, { generations });
    if (parsed.subject?.name && normaliseName(parsed.subject.name) !== bareKey(name)) {
      throw new Error(`Arion's grid is for ${parsed.subject.name}, not ${name}`);
    }
    log.log?.(`[arion] ${generations}x${generations} grid read for ${pick.one.label}: ${parsed.ancestors.length} ancestors`);
    // found by her parents: the year and country are the candidate's, not the row's
    const cells = pick.one.cells ?? [];
    const asFound = pick.byParents ? { year: Number(cells[2]) > 1700 ? Number(cells[2]) : null, country: cells[1] ? String(cells[1]).toUpperCase() : null } : { year, country };
    return payloadFor(parsed, { name, ...asFound, sex: cells[5] ?? null, generations });
  }
  return { fetchGrid, chooseCandidate };
}
