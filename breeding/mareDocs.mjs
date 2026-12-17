/**
 * A mare's Arion documents on her page (30 November 2026: "pull through the
 * 'Research document' from Arion as well as the Tatts style pedigree
 * please"): the Research Documents and Tatts-style pages the team has bought
 * on Arion, found on Arion's own My Reports list by her name and opened from
 * there, which spends nothing. An opened document's files are kept, so her
 * page shows it at once the next time; `mare_arion_docs` points her name at
 * them.
 */

export const TABLE = `CREATE TABLE IF NOT EXISTS mare_arion_docs (
  name_key VARCHAR(191) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  label VARCHAR(255) NULL,
  pdf_file_id VARCHAR(40) NULL,
  html_file_id VARCHAR(40) NULL,
  opened_at DATETIME NULL,
  PRIMARY KEY (name_key, kind)
)`;

/** Her name as Arion's list writes it, for matching: no country, no year, lower case, single spaces. */
export const docKey = (name) =>
  String(name ?? "")
    .replace(/^[*=$]+/, "")
    .replace(/\s*\([A-Za-z]{2,4}\)\s*/g, " ")
    .replace(/\b(19|20)\d\d\b/g, " ")
    .toLowerCase()
    .replace(/['’`´]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** What a row of Arion's list is: a Research Document, a Tatts-style page, or neither. */
export function kindOf(cells = []) {
  const t = cells.slice(1).join(" ").toLowerCase();
  if (/research document/.test(t)) return "research";
  // the new site says "Catalogue Style Pedigree · Tattersalls style"
  if (/tatts|tattersalls/.test(t)) return "tatts";
  return null;
}

/** The rows of Arion's list that are hers: her own name, not a theoretical mating, one per kind (the first listed). */
export function savedFor(reports = [], name) {
  const k = docKey(name);
  if (!k) return [];
  const out = new Map();
  for (const r of reports ?? []) {
    const horse = String(r.cells?.[0] ?? "");
    // a mating: "Theoretical" on the old list, "Sire (AUS) 2006 x Dam (IRE) 2022" on the new
    if (/^theoretical/i.test(horse) || /\)\s*\d{4}\s+[x×]\s/i.test(horse) || docKey(horse) !== k) continue;
    const kind = kindOf(r.cells);
    if (!kind || out.has(kind)) continue;
    out.set(kind, { kind, label: r.label ?? null, expires: r.cells?.[r.cells.length - 1] ?? null, token: r.open?.token ?? null });
  }
  return [...out.values()];
}

const shape = (r) => ({
  kind: r.kind,
  label: r.label ?? null,
  pdfId: r.pdf_file_id ?? null,
  htmlId: r.html_file_id ?? null,
  openedAt: r.opened_at ? new Date(r.opened_at).toISOString() : null,
});

export function createMareDocs({ runQuery, loadArion, now = () => Date.now() }) {
  let ready = null;
  const ensure = () => (ready = ready ?? runQuery(TABLE, []).catch((e) => ((ready = null), Promise.reject(e))));

  /**
   * Her documents: those kept, and those on Arion's list not yet opened. `walk` reads Arion's list when none is held
   * (a minute or so); without it only the list already held is used.
   */
  async function list(name, { walk = false } = {}) {
    await ensure();
    const k = docKey(name);
    if (!k) return { docs: [], listed: false };
    const kept = (await runQuery("SELECT * FROM mare_arion_docs WHERE name_key = ?", [k])) ?? [];
    const { client } = await loadArion();
    let listed = null;
    if (typeof client.configured !== "function" || client.configured()) {
      listed = await client.myReports({ cached: true });
      if (!listed?.reports && walk) listed = await client.myReports({});
    }
    const saved = savedFor(listed?.reports ?? [], name);
    const docs = kept.map(shape);
    for (const s of saved) {
      const have = docs.find((d) => d.kind === s.kind);
      if (have) Object.assign(have, { token: s.token, expires: s.expires });
      else docs.push({ kind: s.kind, label: s.label, pdfId: null, htmlId: null, openedAt: null, token: s.token, expires: s.expires });
    }
    return { docs: docs.sort((a, b) => (a.kind === "research" ? -1 : 1) - (b.kind === "research" ? -1 : 1)), listed: Boolean(listed?.reports) };
  }

  /** Open one from Arion's list and keep its files against her name. */
  async function open(name, { token, kind, label = null }) {
    await ensure();
    const k = docKey(name);
    if (!k || !token || !["research", "tatts"].includes(kind)) throw Object.assign(new Error("her name, the document's token and its kind (research or tatts) are needed"), { status: 400 });
    const { client } = await loadArion();
    const out = await client.openSaved(token);
    const pdf = (out?.files ?? []).find((f) => f.kind === "pdf");
    const html = (out?.files ?? []).find((f) => f.kind === "html");
    if (!pdf && !html) throw Object.assign(new Error("Arion opened the document but handed over no file for it"), { status: 502 });
    await runQuery(
      `INSERT INTO mare_arion_docs (name_key, kind, label, pdf_file_id, html_file_id, opened_at) VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE label = VALUES(label), pdf_file_id = VALUES(pdf_file_id), html_file_id = VALUES(html_file_id), opened_at = VALUES(opened_at)`,
      [k, kind, label ? String(label).slice(0, 255) : null, pdf?.id ?? null, html?.id ?? null, new Date(now())],
    );
    const rows = await runQuery("SELECT * FROM mare_arion_docs WHERE name_key = ? AND kind = ?", [k, kind]);
    return rows?.[0] ? shape(rows[0]) : null;
  }

  return { list, open };
}
