/**
 * Arion's new site (www.arion.co.nz, 17 December 2026), driven as a person
 * drives it: the report subject, the search boxes that list horses as you
 * type, the report menu, and Purchase Report.
 *
 * What the live site showed, signed in:
 *
 *   - The pedigrees page is a Blazor app. It is drawn on the server first and
 *     only answers clicks once its live connection is up, so a click on the
 *     subject is repeated until the boxes it shows are there.
 *   - The subject is a radio: horse, dam (Dam's Name) or theo (Theoretical
 *     Horse). Each search box lists up to 20 horses as "Frankel (GB) 2008",
 *     exact names first, and lists nothing for a name Arion does not hold.
 *   - The report menu (.ped-product-menu) lists each report by Arion's name
 *     with its price. Purchase Report says the price again ("Purchase Report
 *     1 Credits"), and is pressed once, only when that price is the one the
 *     user was shown.
 *   - A purchase answers "Purchase Successful! Your report is being
 *     created" and the report joins Recent reports as Reports/Open/<id>.
 *     Opened with the session, a catalogue style comes back as its PDF and a
 *     grid as a page whose pedigree is embedded in it, base64 in a script.
 *   - View all lists the account's reports on the same page, 15 to a page.
 *
 * The functions keep the names and answers of the old browser flow
 * (browser.mjs), so the client, the routes and the site are unchanged by
 * the move.
 */

import { ArionError } from "./client.mjs";
import { REPORTS_PATH, SITE, pickCandidate, pickSire, printed, sameHorse, warmSession, withSession } from "./browser.mjs";

export { pickCandidate, warmSession };

/** The search box each subject shows, by its placeholder. */
export const BOXES = {
  horse: "Search for a Horse...",
  dam: "Search using a Dam's name...",
  sire: "Search for a Sire...",
  mare: "Search for a Dam...",
};

/** The subject radio for each kind of search, and the box that says it took. */
export const SUBJECTS = {
  named: { value: "horse", box: BOXES.horse },
  dam: { value: "dam", box: BOXES.dam },
  theoretical: { value: "theo", box: BOXES.sire },
};

const SUGGESTION = ".dropdown-menu.show a.b-is-autocomplete-suggestion";

/**
 * "Frankel (GB) 2008" as a horse. Arion pads two-letter countries ("(NZ )"),
 * so the label is rebuilt from its parts; `shown` keeps Arion's own text,
 * which is what is clicked. The cells are the old dialog's columns (name,
 * country, year, sire, dam, sex): the new list gives no sire, dam or sex.
 */
export function asSuggestion(text) {
  const shown = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!shown) return null;
  // a search by dam's name adds the parents: "Circios (IRE) 2022 (Kingman - Could it be Love)"
  const parents = shown.match(/\s\(([^()]+?)\s+-\s+([^()]+?)\)$/);
  const head = parents ? shown.slice(0, parents.index).trim() : shown;
  const m = head.match(/^(.*?)\s*\(\s*([A-Za-z]{1,4})\s*\)\s*(\d{4})?$/);
  const name = (m ? m[1] : head).trim();
  const country = m ? m[2].toUpperCase() : null;
  const year = m?.[3] ? Number(m[3]) : null;
  return {
    name,
    country,
    year,
    sire: parents ? parents[1].trim() : null,
    dam: parents ? parents[2].trim() : null,
    sex: null,
    link: null,
    shown,
    label: [name, country ? `(${country})` : null, year].filter(Boolean).join(" "),
    cells: [name, country ?? "", year ? String(year) : "", parents ? parents[1].trim() : "", parents ? parents[2].trim() : "", ""],
  };
}

/** The price a Purchase Report button states: "Purchase Report 60 Credits" → 60. */
export const priceOn = (text) => {
  const m = String(text ?? "").replace(/\s+/g, " ").match(/purchase report\s+(\d+)\s+credits?/i);
  return m ? Number(m[1]) : null;
};

/** The report ids a page links to (Reports/Open/<id>), newest first. */
export const reportIdsIn = (hrefs = []) =>
  [...new Set(hrefs.map((h) => Number(String(h ?? "").match(/Reports\/Open\/(\d+)/i)?.[1])).filter((n) => n > 0))].sort((a, b) => b - a);

/**
 * The pedigree a grid's page embeds: the page fills its frame by script from
 * `const encoded = '<base64>'`. Returns the document, with the subject from
 * the page's subtitle (or, for a named horse, its heading) set in a meta tag so the grid reader can tell whose it
 * is, or null when the page holds no such script.
 */
export function embeddedReport(html) {
  const page = String(html ?? "");
  const m = page.match(/const\s+encoded\s*=\s*'([A-Za-z0-9+/=]+)'/);
  if (!m) return null;
  const inner = Buffer.from(m[1], "base64").toString("utf8");
  const textIn = (re) => page.match(re)?.[1]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || null;
  // A mating's page heads itself THEORETICAL HORSE with the pair in its
  // subtitle; a named horse's page has no subtitle and heads itself with the horse.
  const heading = textIn(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const subtitle = textIn(/<div class="subtitle">([\s\S]*?)<\/div>/i) ?? (heading && !/^theoretical horse$/i.test(heading) ? heading : null);
  const report = textIn(/<div class="eyebrow">([\s\S]*?)<\/div>/i);
  const metas = [
    subtitle ? `<meta name="arion-subject" content="${subtitle.replace(/"/g, "&quot;")}">` : "",
    report ? `<meta name="arion-report" content="${report.replace(/"/g, "&quot;")}">` : "",
  ].join("");
  return /<head>/i.test(inner) ? inner.replace(/<head>/i, `<head>${metas}`) : `${metas}${inner}`;
}

const fileName = (s) =>
  String(s ?? "").replace(/×/g, "x").replace(/[^A-Za-z0-9 ().-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "arion-report";

/* ------------------------------------------------------------ the page */

/** Turn away the cookie banner, which sits over the report menu. */
async function noBanner(page) {
  const reject = page.getByRole("button", { name: "Reject analytics" });
  if (await reject.isVisible().catch(() => false)) {
    await reject.click({ force: true }).catch(() => {});
    await page.waitForTimeout(400);
  }
}

/**
 * Choose the report subject. The radio is clicked by script, again each
 * second, until its search box is on screen: a click before the page's live
 * connection is up does nothing.
 */
export async function chooseSubject(page, kind) {
  const how = SUBJECTS[kind];
  if (!how) throw new ArionError(`Unknown search: ${kind}`, { status: 400, code: "input" });
  await noBanner(page);
  for (let i = 0; i < 25; i += 1) {
    if (await page.getByPlaceholder(how.box).first().isVisible().catch(() => false)) return;
    await page.evaluate((v) => document.querySelector(`input[type=radio][value="${v}"]`)?.click(), how.value).catch(() => {});
    await page.waitForTimeout(1000);
  }
  throw new ArionError("Arion's pedigree page did not answer choosing the report subject; try again", { status: 502, code: "page" });
}

/**
 * Type into a search box and read the horses Arion lists. The list is read
 * until two looks agree, so a list still filling is not taken; a name Arion
 * does not hold lists nothing, and answers [].
 */
export async function suggestions(page, box, text, { wait = 9000 } = {}) {
  const typed = String(text ?? "").trim();
  if (!typed || typed.length > 60) throw new ArionError("Give the horse's name", { status: 400, code: "input" });
  const input = page.getByPlaceholder(box).first();
  await input.click({ force: true });
  await input.fill("");
  await input.pressSequentially(typed, { delay: 45 });
  const read = () => page.locator(SUGGESTION).allInnerTexts().catch(() => []);
  const until = Date.now() + wait;
  let last = null;
  while (Date.now() < until) {
    await page.waitForTimeout(600);
    const now = await read();
    if (now.length && last && now.join("|") === last.join("|")) return now.map(asSuggestion).filter(Boolean);
    last = now;
  }
  return (last ?? []).map(asSuggestion).filter(Boolean);
}

/**
 * Search a box and choose one horse from its list: the one with this name,
 * year and country. Arion not listing it is said, never guessed around.
 */
export async function chooseHorse(page, box, typed, horse) {
  const listed = await suggestions(page, box, typed);
  const at = listed.findIndex((h) => sameHorse(h, horse));
  if (at < 0) {
    throw new ArionError(`Arion no longer lists ${horse.label} for "${typed}"; search again`, { status: 409, code: "session" });
  }
  await page.locator(SUGGESTION).nth(at).click({ force: true });
  // the chosen horse is shown in its own box, with its sire and dam
  await page.waitForFunction((name) => (document.querySelector("main")?.innerText ?? "").includes(name), horse.name, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(600);
}

/* --------------------------------------------------------------- search */

/**
 * Search Arion and say which horses it lists, in the old flow's answer:
 * `{ stage, candidates, sire, sires }`. A mating lists its sires first; when
 * one sire of that name is listed, or `sireIs` names the one the user chose,
 * the dams are listed for it (stage "dam"), otherwise the sires are handed
 * back for the user to choose (stage "sire"). Searching is free and orders
 * nothing.
 */
export const searchHorses = ({ env = process.env, launch, kind = "named", name = "", sire = "", dam = "", sireIs = null } = {}) =>
  withSession(async (page) => {
    await chooseSubject(page, kind);
    if (kind === "named") return { stage: "horse", candidates: await suggestions(page, BOXES.horse, name) };
    if (kind === "dam") return { stage: "horse", candidates: await suggestions(page, BOXES.dam, dam) };
    let sires = [];
    let chosen = sireIs;
    let among = [];
    if (!chosen) {
      sires = await suggestions(page, BOXES.sire, sire);
      if (!sires.length) return { stage: "sire", candidates: [] };
      const picked = pickSire(sires, { name: sire });
      chosen = picked.one;
      among = picked.among;
      if (!chosen) return { stage: "sire", candidates: picked.among.length ? picked.among : sires };
    }
    return { stage: "dam", sire: chosen, sires: among, candidates: await suggestions(page, BOXES.mare, dam) };
  }, { env, ...(launch ? { launch } : {}) });

/**
 * A look at the site for the diagnostic routes, free: sign in and run one
 * search, and with a report given, choose the horse found and that report and
 * read the price Purchase Report states. It never presses Purchase Report.
 */
export async function siteCheck({ env = process.env, launch, kind = "named", name = "", sire = "", dam = "", year = null, report = null } = {}) {
  const at = Date.now();
  const found = await searchHorses({ env, launch, kind, name, sire, dam });
  const out = { ok: true, stage: found.stage, candidates: found.candidates.map((c) => c.label), sire: found.sire?.label ?? null, took: { search: Date.now() - at } };
  if (!report) return out;
  const horse = found.stage === "sire" ? null : (year && found.candidates.find((c) => c.year === Number(year))) || found.candidates[0];
  if (!horse) return { ...out, ok: false, stage: "menu", why: "Arion listed no horse to choose the report for" };
  const menuAt = Date.now();
  const price = await withSession(async (page) => {
    await chooseSubject(page, kind);
    if (kind === "theoretical") {
      await chooseHorse(page, BOXES.sire, sire || found.sire.name, found.sire);
      await chooseHorse(page, BOXES.mare, dam || horse.name, horse);
    } else {
      await chooseHorse(page, kind === "dam" ? BOXES.dam : BOXES.horse, (kind === "dam" ? dam : name) || horse.name, horse);
    }
    return (await chooseReport(page, report.arion ?? report.label)).price;
  }, { env, ...(launch ? { launch } : {}) });
  return { ...out, horse: horse.label, report: report.label, price, listed: report.credits ?? null, took: { ...out.took, menu: Date.now() - menuAt } };
}

/* ------------------------------------------------------------ a report */

/** The report ids the page links to now. */
const idsOnPage = async (page) => reportIdsIn(await page.locator('a[href*="Reports/Open/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href"))).catch(() => []));

/** Choose a report in the menu by Arion's name for it, and read the price Purchase Report then states. */
export async function chooseReport(page, arionName) {
  await noBanner(page);
  const toggle = page.locator(".ped-product-menu").locator("xpath=preceding-sibling::*[1]").first();
  const opened = async () => page.locator(".ped-product-menu.show").first().isVisible().catch(() => false);
  if (!(await opened())) await page.getByRole("button", { name: "Select a Report" }).first().click({ force: true }).catch(() => {});
  if (!(await opened())) await toggle.click({ force: true }).catch(() => {});
  await page.waitForTimeout(800);
  const option = page
    .locator(".ped-product-menu button.ped-product-option")
    .filter({ has: page.locator(".ped-product-name", { hasText: new RegExp(`^\\s*${arionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") }) })
    .first();
  if (!(await option.count())) {
    const offered = await page.locator(".ped-product-menu .ped-product-name").allInnerTexts().catch(() => []);
    throw new ArionError(`Arion's menu offers no "${arionName}"${offered.length ? ` (it offers ${offered.join(", ")})` : ""}; nothing was bought`, { status: 409, code: "menu" });
  }
  await option.click({ force: true });
  await page.waitForTimeout(1200);
  const button = page.getByRole("button", { name: /Purchase Report/i }).first();
  return { button, price: priceOn(await button.innerText().catch(() => "")) };
}

/** What a box on screen says, if one is open: the purchase's answer. */
const modalText = (page) =>
  page.evaluate(() => {
    const m = [...document.querySelectorAll(".modal.show, [role=dialog]")]
      .filter((e) => e.getBoundingClientRect().width > 0 && !/flyout/.test(String(e.className)))
      .pop();
    return m ? m.innerText.replace(/\s+/g, " ").trim().slice(0, 400) : null;
  });

/**
 * A report the account has, fetched with the session: the PDF a catalogue
 * style comes as, or a grid's page with the pedigree taken out of it and the
 * page printed to PDF beside it. Waits while Arion is still building it.
 */
export async function reportFiles(page, id, { label = "arion-report", wait = 120000, poll = 3000 } = {}) {
  const ctx = page.context();
  const until = Date.now() + wait;
  let last = null;
  for (;;) {
    const r = await ctx.request.get(`${SITE}/Reports/Open/${id}`, { timeout: 60000 }).catch((err) => ({ failed: err }));
    if (!r.failed) {
      const type = r.headers()["content-type"] ?? "";
      const url = r.url().split("#")[0];
      const body = await r.body();
      last = `${r.status()} ${type.split(";")[0]} ${body.length} bytes`;
      if (r.status() === 200 && /pdf/i.test(type) && body.subarray(0, 5).toString("latin1") === "%PDF-") {
        return [{ kind: "pdf", name: `${fileName(label)}.pdf`, url, type: "application/pdf", body }];
      }
      if (r.status() === 200 && /html/i.test(type)) {
        const html = body.toString("utf8");
        const inner = embeddedReport(html);
        if (inner) {
          const files = [{ kind: "html", name: `${fileName(label)}.html`, url, type: "text/html; charset=utf-8", body: Buffer.from(inner, "utf8") }];
          const pdf = await printView(page, url, label);
          return pdf ? [pdf, ...files] : files;
        }
      }
    }
    if (Date.now() >= until) {
      throw new ArionError(`Arion has not handed over report ${id} yet (${last ?? "no answer"}); open it from the list in a minute`, { status: 504, code: "building" });
    }
    await page.waitForTimeout(poll);
  }
}

/** Arion's own page for a report, as drawn in the browser, printed to PDF. */
async function printView(page, url, label) {
  const p = await page.context().newPage();
  try {
    await p.goto(url, { waitUntil: "networkidle", timeout: 45000 });
    await p.waitForTimeout(1500);
    // the nav and the print button are Arion's page furniture, not the report
    await p.addStyleTag({ content: ".report-nav,.print-btn{display:none!important}" }).catch(() => {});
    return await printed(p, { name: fileName(label), url });
  } catch {
    return null;
  } finally {
    await p.close().catch(() => {});
  }
}

/**
 * Make one report: the horse (or the sire and dam) chosen again from Arion's
 * own lists, the report chosen by Arion's name, and Purchase Report pressed
 * once, only when it states the price the user was shown. Then the report
 * is waited for in Recent reports and fetched. A changed price buys nothing
 * and says the new price.
 */
export async function makeReport({ env = process.env, launch, values = {}, horse = {}, sire = null, label = "", arionName = "", credits = null } = {}) {
  return withSession(async (page) => {
    const spent = {};
    let t = Date.now();
    const lap = (k) => {
      spent[k] = Date.now() - t;
      t = Date.now();
    };
    const kind = values.kind ?? "named";
    await chooseSubject(page, kind);
    if (kind === "theoretical") {
      if (!sire) throw new ArionError("A mating needs its sire chosen first", { status: 400, code: "stage" });
      await chooseHorse(page, BOXES.sire, values.sire || sire.name, sire);
      await chooseHorse(page, BOXES.mare, values.dam || horse.name, horse);
    } else {
      await chooseHorse(page, kind === "dam" ? BOXES.dam : BOXES.horse, (kind === "dam" ? values.dam : values.name) || horse.name, horse);
    }
    lap("choose");

    const { button, price } = await chooseReport(page, arionName || label);
    if (price === null) throw new ArionError("Arion's Purchase Report button states no price, so nothing was bought", { status: 502, code: "price" });
    if (credits !== null && price !== Number(credits)) {
      throw Object.assign(
        new ArionError(`Arion now asks ${price} credit${price === 1 ? "" : "s"} for ${label}, not ${credits}; nothing was bought. Choose it again at the new price.`, { status: 409, code: "price" }),
        { credits: price },
      );
    }
    const before = new Set(await idsOnPage(page));
    lap("menu");

    await button.click({ force: true });
    // Arion's answer: success, or why not (no credits, a lapsed account)
    let said = null;
    for (let i = 0; i < 40 && !said; i += 1) {
      await page.waitForTimeout(500);
      said = await modalText(page);
    }
    if (!said || !/purchase successful/i.test(said)) {
      throw new ArionError(`Arion did not confirm the purchase${said ? `: "${said}"` : ""}. Check Recent reports on Arion before trying again.`, { status: 502, code: "purchase" });
    }
    await page.getByRole("button", { name: /^OK$/ }).first().click({ force: true }).catch(() => {});
    lap("purchase");

    // the new report in Recent reports: its id is the one that was not there
    let id = null;
    const until = Date.now() + 90000;
    while (!id && Date.now() < until) {
      id = (await idsOnPage(page)).find((x) => !before.has(x)) ?? null;
      if (!id) await page.waitForTimeout(2000);
    }
    if (!id) {
      await page.reload({ waitUntil: "networkidle", timeout: 45000 }).catch(() => {});
      id = (await idsOnPage(page)).find((x) => !before.has(x)) ?? null;
    }
    if (!id) throw new ArionError("Arion took the purchase but the report has not appeared in Recent reports yet; open My Reports in a minute", { status: 504, code: "building" });
    lap("listed");

    const subject = sire ? `${sire.label} x ${horse.label}` : horse.label ?? horse.name;
    const files = await reportFiles(page, id, { label: `${subject} - ${label}` });
    lap("files");
    return { chose: { chosen: true }, tabs: [], horseId: null, arionId: id, files, reused: false, steps: spent, menu: { price }, seen: { arionId: id } };
  }, { env, ...(launch ? { launch } : {}) });
}

/* ---------------------------------------------------------- the account */

/** The reports on the page now, as the old list's rows: horse, type, style, created. */
async function listedOnPage(page) {
  const rows = await page
    .locator('a[href*="Reports/Open/"]')
    .evaluateAll((as) =>
      as.map((a) => {
        let el = a;
        // up to the entry that holds the report's words, not just its icon
        for (let i = 0; i < 6 && el.parentElement && !/\d{2}\/\d{2}\/\d{4}/.test(el.innerText ?? ""); i += 1) el = el.parentElement;
        return { href: a.getAttribute("href"), lines: (el.innerText ?? "").split("\n").map((s) => s.trim()).filter(Boolean) };
      }),
    )
    .catch(() => []);
  return rows.map((r) => asListedReport(r.href, r.lines)).filter(Boolean);
}

/** One entry of the list: "Swift Force (AUS) 2022", "Catalogue Style Pedigree", "Magic Millions style.", "17/12/2026". */
export function asListedReport(href, lines = []) {
  const id = reportIdsIn([href])[0];
  if (!id) return null;
  const words = lines.filter((l) => !/^(new|created|open report)$/i.test(l));
  const created = words.find((l) => /^\d{2}\/\d{2}\/\d{4}$/.test(l)) ?? null;
  const [horse, type, style] = words.filter((l) => l !== created);
  if (!horse) return null;
  return {
    id,
    horse,
    type: type ?? null,
    style: style ? style.replace(/\.$/, "") : null,
    expires: created,
    link: null,
    label: [horse, type, style ? style.replace(/\.$/, "") : null].filter(Boolean).join(" · "),
  };
}

/**
 * Every report on the account, from View all, page by page. A page that
 * does not turn ends the walk, and `read` against `pages` says whether the
 * list is whole.
 */
export async function myReportsOn(page, { maxPages = 40 } = {}) {
  await noBanner(page);
  await page.getByText(/^\s*View all\s*$/).first().click({ force: true }).catch(() => {});
  await page.waitForFunction(() => /your pedigree reports/i.test(document.querySelector("main")?.innerText ?? ""), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  const rows = [];
  const seen = new Set();
  let read = 0;
  let whole = false;
  for (let i = 0; i < maxPages; i += 1) {
    const here = await listedOnPage(page);
    read += 1;
    for (const r of here) if (!seen.has(r.id)) (seen.add(r.id), rows.push(r));
    const next = page.getByText(/^\s*Next\s*$/).first();
    const disabled = await next.evaluate((el) => el.closest("li")?.classList.contains("disabled") || el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true").catch(() => true);
    if (disabled) {
      whole = true;
      break;
    }
    const first = here[0]?.id ?? null;
    await next.click({ force: true }).catch(() => {});
    let moved = false;
    for (let w = 0; w < 20 && !moved; w += 1) {
      await page.waitForTimeout(400);
      moved = ((await listedOnPage(page))[0]?.id ?? null) !== first;
    }
    if (!moved) {
      whole = true; // the last page: Next goes nowhere
      break;
    }
  }
  return { rows, pages: whole ? read : read + 1, read };
}

export const listMyReports = ({ env = process.env, launch } = {}) => withSession((page) => myReportsOn(page), { env, ...(launch ? { launch } : {}) });

/** Open a report the account already has, by its id. Nothing is bought. */
export const openSavedReport = ({ env = process.env, launch, report = {} } = {}) =>
  withSession(async (page) => {
    if (!report.id) throw new ArionError(`${report.label ?? report.horse ?? "That report"} has no Arion id; open the list again`, { status: 409, code: "session" });
    return { files: await reportFiles(page, report.id, { label: report.label ?? report.horse, wait: 30000 }), tabs: [] };
  }, { env, ...(launch ? { launch } : {}) });

export { REPORTS_PATH, SITE };
