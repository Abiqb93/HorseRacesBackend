import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { asListedReport, asSuggestion, embeddedReport, priceOn, reportIdsIn } from "./site.mjs";
import { parseGrid } from "./pedigreeGrid.mjs";
import { pickCandidate, pickSire } from "./browser.mjs";

// What the live site listed, 17 December 2026.
const FRANKELS = ["Frankel (TUN) 2012", "Frankel (GB) 2008", "Frankel (USA) 2001", "Frankel (NZ ) 1993", "Frankel (JPN) 1957", "Frankel Al Maury (FR) 2015"];

test("a horse Arion lists reads as name, country and year, with its padded country tidied", () => {
  const h = asSuggestion("Frankel (NZ ) 1993");
  assert.equal(h.name, "Frankel");
  assert.equal(h.country, "NZ");
  assert.equal(h.year, 1993);
  assert.equal(h.label, "Frankel (NZ) 1993");
  // what is clicked is Arion's own text
  assert.equal(h.shown, "Frankel (NZ ) 1993");
  // the old dialog's columns, with what the new list does not give left empty
  assert.deepEqual(h.cells, ["Frankel", "NZ", "1993", "", "", ""]);
  assert.equal(asSuggestion("  "), null);
});

test("a search by dam's name lists her foals with their sire and dam, named or not", () => {
  const h = asSuggestion("Circios (IRE) 2022 (Kingman - Could it be Love)");
  assert.equal(h.label, "Circios (IRE) 2022");
  assert.equal(h.sire, "Kingman");
  assert.equal(h.dam, "Could it be Love");
  assert.deepEqual(h.cells, ["Circios", "IRE", "2022", "Kingman", "Could it be Love", ""]);
  const foal = asSuggestion("Un-named (USA) 2026 (Gun Runner - Could it be Love)");
  assert.equal(foal.label, "Un-named (USA) 2026");
  assert.equal(foal.sire, "Gun Runner");
});

test("of five Frankels, the year and the country find the one meant, and the name alone does not guess", () => {
  const listed = FRANKELS.map(asSuggestion);
  assert.equal(pickCandidate(listed, { name: "Frankel", year: 2008 }).one.label, "Frankel (GB) 2008");
  assert.equal(pickCandidate(listed, { name: "Frankel", country: "NZ" }).one.label, "Frankel (NZ) 1993");
  const name = pickCandidate(listed, { name: "Frankel" });
  assert.equal(name.one, null);
  assert.equal(name.among.length, 5, "Frankel Al Maury is another horse");
});

test("a mating's sire is taken when Arion lists one horse of the name", () => {
  const sires = ["Starspangledbanner (AUS) 2006", "Star Spangled Banner (GB ) 1947"].map(asSuggestion);
  assert.equal(pickSire(sires, { name: "Starspangledbanner" }).one.label, "Starspangledbanner (AUS) 2006");
});

test("the price Purchase Report states is read, and a button with none reads as none", () => {
  assert.equal(priceOn("Purchase Report 1 Credits"), 1);
  assert.equal(priceOn("Purchase Report\n60 Credits"), 60);
  assert.equal(priceOn("Purchase Report 0 Credits"), 0);
  assert.equal(priceOn("Purchase Report"), null);
});

test("report ids are read from the links, once each, newest first", () => {
  assert.deepEqual(reportIdsIn(["Reports/Open/19180", "/help", "Reports/Open/19685", "Reports/Open/19180", null]), [19685, 19180]);
});

test("an entry of the account's list reads as the old list's row", () => {
  assert.deepEqual(asListedReport("Reports/Open/19180", ["Swift Force (AUS) 2022", "Catalogue Style Pedigree", "Magic Millions style.", "Created", "17/12/2026"]), {
    id: 19180,
    horse: "Swift Force (AUS) 2022",
    type: "Catalogue Style Pedigree",
    style: "Magic Millions style",
    expires: "17/12/2026",
    link: null,
    label: "Swift Force (AUS) 2022 · Catalogue Style Pedigree · Magic Millions style",
  });
  const mating = asListedReport("Reports/Open/19685", ["Starspangledbanner (AUS) 2006 x Circios (IRE) 2022", "NEW", "4x4 Pedigree", "Four generation pedigree grid. Theoretical pedigree.", "17/12/2026"]);
  assert.equal(mating.horse, "Starspangledbanner (AUS) 2006 x Circios (IRE) 2022");
  assert.equal(mating.type, "4x4 Pedigree");
  assert.equal(asListedReport("/help", ["x"]), null);
});

test("a grid's page gives up the pedigree it embeds, with its subject kept for the reader", () => {
  const inner = readFileSync(new URL("./fixtures/new-grid-4x4-mating.html", import.meta.url), "utf8").replace(/<meta name="arion-[^>]*>/g, "");
  const page = `<!DOCTYPE html><html><head></head><body><header class="hero"><div class="eyebrow">4x4 Pedigree Grid</div><h1>THEORETICAL HORSE</h1>
    <div class="subtitle">Frankel (GB) 2008</div></header><iframe id="pedigreeFrame"></iframe>
    <script>(function(){ const encoded = '${Buffer.from(inner, "utf8").toString("base64")}'; })();</script></body></html>`;
  const got = embeddedReport(page);
  assert.match(got, /<meta name="arion-subject" content="Frankel \(GB\) 2008">/);
  assert.match(got, /<meta name="arion-report" content="4x4 Pedigree Grid">/);
  const p = parseGrid(got, { generations: 4 });
  assert.equal(p.ancestors.length, 30);
  assert.equal(p.subject.name, "Frankel");
  assert.equal(embeddedReport("<html><body>no report</body></html>"), null);
});

test("a named horse's grid page gives its subject in its heading", () => {
  const inner = readFileSync(new URL("./fixtures/new-grid-4x4-mating.html", import.meta.url), "utf8").replace(/<meta name="arion-[^>]*>/g, "");
  // the page's head as Arion served it for report 19762, 18 December 2026
  const page = `<!doctype html><html><head></head><body><header class="hero"><div class="wrap"><div class="eyebrow">4x4 Pedigree Grid</div>
    <h1 class="serif">CIRCIOS (IRE) 2022</h1><div class="meta-row"><div class="meta-line">Compiled <strong>18 December 2026</strong></div></div></div></header>
    <script>(function(){ const encoded = '${Buffer.from(inner, "utf8").toString("base64")}'; })();</script></body></html>`;
  const got = embeddedReport(page);
  assert.match(got, /<meta name="arion-subject" content="CIRCIOS \(IRE\) 2022">/);
  const p = parseGrid(got, { generations: 4 });
  assert.deepEqual([p.subject.name, p.subject.country, p.subject.year], ["Circios", "IRE", 2022]);
});
