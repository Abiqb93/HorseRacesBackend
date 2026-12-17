import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { asMatch, chooseCandidate, createGridFetcher, inbreedingOf, parseGrid, parseSubject, pathOf, payloadFor, referenceFor, splitName } from "./pedigreeGrid.mjs";
import * as store from "../pedigree/store.mjs";

/* Arion's 5x5 grid for Prudenzia (IRE) 2005, as the page came back on 22 October 2026. */
const PAGE = readFileSync(new URL("./fixtures/prudenzia-5x5.html", import.meta.url), "utf8");

test("the page reads as five full generations, in the cache's order", () => {
  const { ancestors } = parseGrid(PAGE);
  assert.equal(ancestors.length, 62);
  const at = (path) => ancestors.find((a) => a.path === path);
  assert.equal(at("S").name, "Dansili (GB)");
  assert.equal(at("D").name, "Platonic (GB)");
  assert.equal(at("SS").name, "Danehill");
  assert.equal(at("SD").name, "Hasili");
  assert.equal(at("DS").name, "Zafonic");
  assert.equal(at("DD").name, "Puce");
  assert.equal(at("SDS").name, "Kahyasi");
  assert.equal(at("SSSS").name, "Northern Dancer");
  assert.equal(at("SSSSS").name, "Nearctic");
  assert.equal(at("SSSSD").name, "Natalma");
  assert.equal(at("DDDDD").name, ancestors[61].name, "the last of the fifth generation is the dam line's end");
  // every position of every generation, once
  for (let g = 1; g <= 5; g++) {
    const gen = ancestors.filter((a) => a.generation === g).map((a) => a.position).sort((a, b) => a - b);
    assert.deepEqual(gen, [...Array(2 ** g).keys()], `generation ${g}`);
  }
});

test("the first three generations carry colour and year; the last two are names only", () => {
  const { ancestors } = parseGrid(PAGE);
  const at = (path) => ancestors.find((a) => a.path === path);
  assert.deepEqual([at("S").color, at("S").foaling_year, at("S").year_short], ["b", 1996, "96"]);
  assert.deepEqual([at("SDD").color, at("SDD").foaling_year], ["ch", 1984]);
  assert.equal(at("S").record, "GW 5 wins");
  assert.deepEqual(at("S").progeny, { foals: 1487, runners: 1262, winners: 909, stakes_winners: 154 });
  assert.equal(at("SSSS").foaling_year, null);
  assert.equal(at("SSSS").color, null);
  assert.equal(at("SSSSS").reference_number, null);
  assert.equal(at("SSSSS").on_file, false);
});

test("the subject, her parents and Arion's inbreeding lines are read from around the grid", () => {
  const parsed = parseGrid(PAGE);
  assert.deepEqual(parsed.subject, { name: "Prudenzia", country: "IRE", year: 2005, colour: "Bay", sex: "filly", sire: "Dansili", dam: "Platonic", damsire: "Zafonic" });
  assert.equal(parsed.inbreeding[0].ancestor, "Northern Dancer (CAN) 1961");
  assert.equal(parsed.inbreeding[0].crosses_text, "4m x 5m");
  assert.match(parsed.inbreedingText, /Natalma \(USA\) 1957: 5m 5f x/);
});

test("a page that is not a full grid is refused rather than filed", () => {
  assert.throws(() => parseGrid(PAGE.replace("<td>Nearctic</td>", "<td></td>")), /61 ancestors/);
  assert.throws(() => parseGrid("<html><body><p>Arion Report</p></body></html>"), /0 ancestors/);
});

test("names are read as the page writes them, less the shouting", () => {
  assert.deepEqual(splitName("DANSILI (GB)"), { name: "Dansili", country: "GB" });
  assert.deepEqual(splitName("Pas de Nom"), { name: "Pas de Nom", country: null });
  assert.deepEqual(splitName("ADMIRAL'S VOYAGE"), { name: "Admiral's Voyage", country: null });
  assert.equal(pathOf(1, 1), "D");
  assert.equal(pathOf(3, 2), "SDS");
  assert.equal(pathOf(5, 31), "DDDDD");
});

test("the payload is the cache's shape, keyed by a reference of our own that is stable and fits", () => {
  const payload = payloadFor(parseGrid(PAGE), { name: "Prudenzia", year: 2005, country: "IRE", sex: "M" });
  assert.equal(payload.source, "arion");
  assert.equal(payload.horse.name, "Prudenzia (IRE)");
  assert.equal(payload.horse.sex, "Filly");
  assert.equal(payload.horse.foaled, "2005");
  assert.deepEqual([payload.horse.sire, payload.horse.dam, payload.horse.damsire], ["Dansili", "Platonic", "Zafonic"]);
  assert.equal(payload.ancestors.length, 62);
  const ref = payload.horse.reference_number;
  assert.match(ref, /^arion:[0-9a-f]{24}$/);
  assert.ok(ref.length <= 32, "fits the cache's reference column");
  assert.equal(ref, referenceFor({ name: "PRUDENZIA (IRE)", year: 2005 }), "the same horse keys the same");
  assert.notEqual(ref, referenceFor({ name: "Prudenzia (IRE)", year: 1987 }), "a namesake of another year does not");
  const row = store.rowFor(payload);
  assert.equal(row.reference, ref);
  assert.equal(row.name_key, "prudenzia");
  assert.equal(row.foaling_year, 2005);
  assert.equal(row.sex, "Filly");
  assert.equal(JSON.parse(row.payload).ancestors.length, 62);
});

/* --------------------------------------------------------- choosing hers */

const PRUDENZIAS = [
  { token: "a", label: "Prudenzia (IRE) 2005", cells: ["Prudenzia", "IRE", "2005", "Dansili", "Platonic", "M"] },
  { token: "b", label: "Prudenzio (FR) 1987", cells: ["Prudenzio", "FR", "1987", "Miller's Mate", "Piastrella", ""] },
  { token: "c", label: "Prudenzia (USA) 2005", cells: ["Prudenzia", "USA", "2005", "Storm Cat", "Prudence", "M"] },
];

test("Arion's own pick is taken; otherwise her year, country and sire decide, and a tie is not guessed at", () => {
  assert.equal(chooseCandidate(PRUDENZIAS.map((c, i) => ({ ...c, best: i === 2 })), { name: "Prudenzia" }).one.token, "c");
  assert.equal(chooseCandidate(PRUDENZIAS, { name: "Prudenzia", year: 2005, country: "IRE" }).one.token, "a");
  assert.equal(chooseCandidate(PRUDENZIAS, { name: "Prudenzia", sire: "Storm Cat" }).one.token, "c");
  const tie = chooseCandidate(PRUDENZIAS, { name: "Prudenzia", year: 2005 });
  assert.equal(tie.one, null);
  assert.equal(tie.among.length, 2);
  assert.equal(chooseCandidate(PRUDENZIAS, { name: "Prudenzia", year: 1999 }).among.length, 0, "the wrong year matches nobody");
  assert.deepEqual(asMatch(PRUDENZIAS[0]), { name: "Prudenzia (IRE)", foaling_year: 2005, sex: "Mare", sire: "Dansili", dam: "Platonic", reference_number: null, arion: "Prudenzia (IRE) 2005" });
});

/* ------------------------------------------------------------- the fetch */

/** An Arion client as the fetcher sees it, with every call recorded. */
function fakeArion({ candidates = PRUDENZIAS, page = PAGE, configured = true } = {}) {
  const calls = [];
  const client = {
    configured: () => configured,
    search: async (q) => (calls.push(["search", q]), candidates.length ? { found: true, candidates } : { found: false, candidates: [], text: "Arion holds no horse by that name." }),
    report: async (q) => (calls.push(["report", q]), { files: [{ id: "pdf1", kind: "pdf" }, { id: "html1", kind: "html" }] }),
    file: async (id) => (calls.push(["file", id]), { type: "text/html; charset=ISO-8859-1", body: Buffer.from(page, "latin1") }),
  };
  return { calls, loadArion: async () => ({ client }) };
}

test("a mare is searched, her 5x5 made, the page read, and the payload is hers", async () => {
  const { calls, loadArion } = fakeArion();
  const f = createGridFetcher({ loadArion, log: { log: () => {} } });
  const payload = await f.fetchGrid({ name: "Prudenzia", year: 2005, country: "IRE", userId: "desk" });
  assert.equal(payload.horse.name, "Prudenzia (IRE)");
  assert.equal(payload.horse.sex, "Filly");
  assert.equal(payload.ancestors.length, 62);
  assert.deepEqual(calls.map((c) => c[0]), ["search", "report", "file"]);
  assert.deepEqual(calls[1][1], { token: "a", reportId: "grid-5", userId: "desk", keep: true });
  assert.equal(calls[2][1], "html1");
});

test("a horse Arion does not hold, a tie it cannot break, and a server without Arion each say so", async () => {
  await assert.rejects(createGridFetcher({ loadArion: fakeArion({ candidates: [] }).loadArion }).fetchGrid({ name: "Nobody" }), (e) => e.notFound && /no horse/.test(e.message));
  await assert.rejects(createGridFetcher({ loadArion: fakeArion().loadArion }).fetchGrid({ name: "Prudenzia", year: 2005 }), (e) => e.ambiguous && e.count === 2 && e.matches.length === 2);
  await assert.rejects(createGridFetcher({ loadArion: fakeArion().loadArion }).fetchGrid({ name: "Prudenzia", year: 1999 }), (e) => e.notFound && /lists no Prudenzia foaled 1999/.test(e.message));
  await assert.rejects(createGridFetcher({ loadArion: fakeArion({ configured: false }).loadArion }).fetchGrid({ name: "Prudenzia" }), (e) => e.unconfigured);
});

test("a page for another horse is never filed under hers", async () => {
  const other = PAGE.replace("<b>PRUDENZIA (IRE) 2005 Bay filly</b>", "<b>PRUDENZIO (FR) 1987 Bay horse</b>");
  await assert.rejects(
    createGridFetcher({ loadArion: fakeArion({ page: other, candidates: [{ ...PRUDENZIAS[0], best: true }] }).loadArion }).fetchGrid({ name: "Prudenzia", year: 2005 }),
    /grid is for Prudenzio, not Prudenzia/,
  );
});

test("the heading is optional: a grid without one still reads, named from the search", () => {
  const headless = PAGE.replace(/<p style="text-align: center; font-size: large">[\s\S]*?<\/p>/, "");
  assert.equal(parseSubject(headless), null);
  const payload = payloadFor(parseGrid(headless), { name: "Prudenzia", year: 2005, country: "IRE", sex: "M" });
  assert.equal(payload.horse.name, "Prudenzia (IRE)");
  assert.equal(payload.horse.sex, "Mare");
  assert.equal(payload.horse.sire, "Dansili (GB)");
});

test("Arion's best match is not taken against her sire and dam; with the year wrong, her parents choose (Araminta, 17 November)", () => {
  const cands = [
    { token: "fr", best: true, cells: ["Araminta", "FR", "2021", "French Fifteen", "Eaux Fortes", "R"] },
    { token: "aus", cells: ["Araminta", "AUS", "2020", "Spirit of Boom", "Jessamin", "R"] },
    { token: "ire", cells: ["Araminta", "IRE", "2020", "Gleneagles", "Mince", "R"] },
  ];
  const pick = chooseCandidate(cands, { name: "ARAMINTA", year: 2021, country: "USA", sire: "GLENEAGLES", dam: "MINCE" });
  assert.equal(pick.one?.token, "ire");
  assert.equal(pick.byParents, true);
  assert.equal(chooseCandidate(cands, { name: "ARAMINTA", year: 2021, sire: "GLENEAGLES" }).one, null, "her sire alone does not overrule the year");
  assert.equal(chooseCandidate(cands, { name: "Araminta", year: 2021 }).one.token, "fr", "with nothing against it, the best match stands");
});

test("a seven-generation grid reads all 254 ancestors (24 November 2026, deep linebreeding)", async () => {
  const fs = await import("node:fs");
  const { parseGrid, GRID_REPORTS, ancestorCount, byRowspan } = await import("./pedigreeGrid.mjs");
  assert.equal(ancestorCount(7), 254);
  assert.deepEqual(byRowspan(5), { 16: 1, 8: 2, 4: 3, 2: 4, 1: 5 });
  assert.equal(GRID_REPORTS[6], "grid-6");
  const g = parseGrid(fs.readFileSync(new URL("./fixtures/frankel-7x7.html", import.meta.url), "utf8"), { generations: 7 });
  assert.equal(g.subject.name, "Frankel");
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => g.ancestors.filter((a) => a.generation === n).length), [2, 4, 8, 16, 32, 64, 128]);
  assert.equal(g.ancestors.find((a) => a.path === "SSS").name, "Northern Dancer");
  assert.equal(g.inbreeding.length, 16);
  assert.throws(() => parseGrid(fs.readFileSync(new URL("./fixtures/frankel-7x7.html", import.meta.url), "utf8")), /five-generation grid/, "a 7x7 is not a 5x5");
});

test("a study's grid is made without being kept under My Reports", async () => {
  const { calls, loadArion } = fakeArion();
  const f = createGridFetcher({ loadArion, log: { log: () => {} } });
  await f.fetchGrid({ name: "Prudenzia", year: 2005, country: "IRE", userId: "linebreeding-study", keep: false }).catch(() => {});
  const report = calls.find((c) => c[0] === "report");
  assert.equal(report[1].keep, false);
});

test("a name of more than one word is read whole from the heading (26 November 2026)", () => {
  const page = (head) => `<html><b>${head}</b><br/>by Hard Spun - Some Dam, by A Sire<table></table></html>`;
  assert.equal(parseSubject(page("ALLEGHENY CREEK (USA) 2010 Bay mare")).name, "Allegheny Creek");
  assert.equal(parseSubject(page("ALLEGHENY CREEK (USA) 2010 Bay mare")).year, 2010);
  assert.equal(parseSubject(page("SEA THE STARS (IRE) 2006 Bay colt")).name, "Sea The Stars");
  assert.equal(parseSubject(page("ALL FOR LAURA 2011 Bay mare")).name, "All For Laura");
  assert.equal(parseSubject(page("LOPE DE VEGA (IRE)")).name, "Lope De Vega");
  assert.equal(parseSubject(page("FRANKEL (GB) 2008 Bay colt")).name, "Frankel");
});

test("a cell with a name in it after the grid is not one more ancestor", () => {
  const html = fs.readFileSync(new URL("./fixtures/frankel-7x7.html", import.meta.url), "utf8");
  const extra = html.replace(/<\/table>/i, "</table><table><tr><td>Northern Dancer (CAN) 1961</td></tr></table>");
  assert.equal(parseGrid(extra, { generations: 7 }).ancestors.length, 254);
});

/* ------------------------------------------------ the new site's grid */

const NEW_GRID = readFileSync(new URL("./fixtures/new-grid-4x4-mating.html", import.meta.url), "utf8");

test("the new site's grid reads as every ancestor in its place, from the row each starts on", () => {
  // Starspangledbanner (AUS) 2006 x Circios (IRE) 2022, 4x4, bought 17 December 2026
  const p = parseGrid(NEW_GRID, { generations: 4 });
  assert.equal(p.ancestors.length, 30);
  const at = (path) => p.ancestors.find((a) => a.path === path);
  assert.equal(at("S").name, "Starspangledbanner");
  assert.equal(at("S").foaling_year, 2006);
  assert.equal(at("S").color, "ch");
  assert.equal(at("S").record, "GW 7 wins");
  assert.deepEqual(at("S").progeny, { foals: 1168, runners: 1029, winners: 110, stakes_winners: 68 });
  assert.equal(at("D").name, "Circios");
  assert.equal(at("DS").name, "Kingman");
  assert.equal(at("DD").name, "Could it be Love");
  // Danehill Dancer is by Danehill out of Mira Adonde; War Front by Danzig out of Starry Dreamer
  assert.equal(at("SSS").name, "Danehill Dancer");
  assert.equal(at("SSSS").name, "Danehill");
  assert.equal(at("SSSD").name, "Mira Adonde");
  assert.equal(at("DDS").name, "War Front");
  assert.equal(at("DDSS").name, "Danzig");
  assert.equal(at("DDSD").name, "Starry Dreamer");
  // the family numbers beside the last generation are not names
  assert.ok(p.ancestors.every((a) => /[A-Za-z]/.test(a.name)));
  // a mating names no one horse
  assert.equal(p.subject, null);
  assert.deepEqual(p.inbreeding, []);
});

test("the new site's grid names its horse from the subtitle the client keeps", () => {
  const named = NEW_GRID.replace("Starspangledbanner (AUS) 2006 × Circios (IRE) 2022", "Frankel (GB) 2008");
  assert.deepEqual(
    { ...parseGrid(named, { generations: 4 }).subject },
    { name: "Frankel", country: "GB", year: 2008, colour: null, sex: null, sire: null, dam: null, damsire: null },
  );
});

test("a new grid cut short is refused, as the old one was", () => {
  const cut = NEW_GRID.slice(0, NEW_GRID.lastIndexOf('<div class="pg-cell"'));
  assert.throws(() => parseGrid(cut, { generations: 4 }), /four-generation grid \(29 ancestors/);
});

test("a new grid's inbreeding is worked out from its ancestors, in Equineline's shape", () => {
  // Circios (IRE) 2022, 5x5 bought 17 December 2026: her sire line and her damsire both go back to Danzig
  const at = (path, name, foaling_year = null) => ({ path, name, foaling_year });
  const ancestors = [
    at("S", "Kingman"), at("SS", "Invincible Spirit"), at("SSS", "Green Desert"), at("SSSS", "Danzig", 1977), at("SSSSS", "Northern Dancer", 1961),
    at("D", "Could it be Love"), at("DS", "War Front"), at("DSS", "Danzig", 1977), at("DSSS", "Northern Dancer", 1961),
    at("DD", "Playa Maya"), at("DDSSS", "Danzig", 1977), at("DDS", "Arch"),
    at("SD", "Zenda"), at("DDD", "Danzig", 1950),
  ];
  const lines = inbreedingOf(ancestors);
  assert.deepEqual(lines.map((l) => `${l.ancestor}: ${l.crosses_text}`), ["Danzig: 4S X 3D X 5D", "Northern Dancer: 5S X 4D"]);
  assert.deepEqual(lines[0].crosses, [{ generation: 4, side: "S" }, { generation: 3, side: "D" }, { generation: 5, side: "D" }]);
  assert.deepEqual(inbreedingOf([at("S", "Frankel"), at("D", "Kind")]), []);
});

test("the mating fixture's grid gives its inbreeding as lines, none of them blank", () => {
  const p = parseGrid(readFileSync(new URL("./fixtures/new-grid-4x4-mating.html", import.meta.url), "utf8"), { generations: 4 });
  assert.ok(Array.isArray(p.inbreeding));
  for (const l of p.inbreeding) assert.match(l.crosses_text, /^\d[SD]( X \d[SD])+$/);
});
