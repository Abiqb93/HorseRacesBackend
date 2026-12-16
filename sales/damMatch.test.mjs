import { test } from "node:test";
import assert from "node:assert/strict";
import { matchLots, herMare, lotFoalYear, countryKey, nameCountry } from "./damMatch.mjs";

// Arion's groups for a name two mares share (breeding/damFoals.mjs shape)
const foal = (name, year, sire) => ({ name, key: name.toLowerCase(), year, sire, unnamed: /^00/.test(name) });
const ire = { name: "Some Dam", country: "IRE", year: 2018, foals: [foal("Test Star", 2024, "Starman (GB)"), foal("Test Sister", 2023, "Starman (GB)"), foal("00 Some Dam 25", 2025, "Phoenix Of Spain (IRE)")] };
const nz = { name: "Some Dam", country: "NZ", year: 2009, foals: [foal("Kiwi One", 2021, "Pierro (AUS)"), foal("Kiwi Two", 2019, "So You Think (NZ)")] };
const view = { groups: [ire, nz], capped: false };

const lots = [
  { year: 2026, sale: "Tattersalls Somerville", type: "yearling", lot: "187", sire: "Phoenix of Spain", foaled: 2025 },
  { year: 2026, sale: "Tattersalls Craven Breeze-Up", type: "2yo", lot: "136", sire: "Starman", foaled: 2024 },
  { year: 2024, sale: "Tattersalls Ireland September Yearlings", type: "yearling", lot: "447", sire: "Starman", foaled: null },
  { year: 2023, sale: "NZB Karaka Book 1", type: "yearling", lot: "41", sire: "Pierro", foaled: null },
  { year: 2021, sale: "Magic Millions Gold Coast", type: "yearling", lot: "167", sire: "So You Think", foaled: null },
  { year: 2016, sale: "Magic Millions Perth Mixed", type: "breeding", lot: "80", sire: "Zeditave", foaled: null },
  { year: 2026, sale: "Goffs November Foals", type: "foal", lot: "12", sire: "Mehmas", foaled: 2026 },
];

test("her mare: the group with the horse in it, by name, else by sire and year", () => {
  assert.equal(herMare(view.groups, { horse: "TEST STAR", foaled: "2024-04-12" }), ire);
  assert.equal(herMare(view.groups, { sire: "Starman (GB)", foaled: "2024" }), ire);
  assert.equal(herMare(view.groups, { horse: "Nobody", sire: "Frankel", foaled: "2024" }), null);
});

test("lots: hers confirmed, the namesake's dropped, a recent foal Arion may not hold left unconfirmed", () => {
  const m = matchLots(lots, view, { horse: "Test Star", sire: "Starman", foaled: "2024-04-12" }, );
  assert.equal(m.mare, "Some Dam (IRE) 2018");
  assert.deepEqual(m.lots.map((l) => [l.lot, l.damMatch]), [
    ["187", "confirmed"],
    ["136", "confirmed"],
    ["447", "confirmed"], // yearling of 2024: foaled 2023, by Starman
    ["41", "other"], // southern yearling of 2023: foaled 2021, by Pierro, the NZ mare's
    ["167", "other"], // So You Think 2019
    ["80", "other"], // sold in 2016, before a mare foaled in 2018 could have a foal
    ["12", "unconfirmed"], // a foal of 2026, too young for Arion's list
  ]);
});

test("a capped list: what it does not hold stays unconfirmed", () => {
  const extra = [...lots, { year: 2025, sale: "Tattersalls July", type: "yearling", lot: "9", sire: "Mehmas", foaled: 2022 }];
  assert.equal(matchLots(extra, view, { horse: "Test Star" }).lots.find((l) => l.lot === "9").damMatch, "other");
  const m = matchLots(extra, { ...view, capped: true }, { horse: "Test Star", foaled: "2024" });
  assert.equal(m.lots.find((l) => l.lot === "9").damMatch, "unconfirmed");
  assert.equal(m.lots.find((l) => l.lot === "41").damMatch, "other");
});

test("no Arion, or no mare holding the horse: every lot unconfirmed, with the reason", () => {
  const a = matchLots(lots, null, { horse: "Test Star" });
  assert.ok(a.lots.every((l) => l.damMatch === "unconfirmed"));
  assert.match(a.reason, /Arion did not answer/);
  const b = matchLots(lots, view, { horse: "Nobody", foaled: "2020" });
  assert.equal(b.mare, null);
  assert.ok(b.lots.every((l) => l.damMatch === "unconfirmed"));
});

test("foal year: the house's own, else from the kind of sale and hemisphere", () => {
  assert.equal(lotFoalYear({ year: 2025, type: "yearling", sale: "Tattersalls October Book 1" }), 2024);
  assert.equal(lotFoalYear({ year: 2025, type: "yearling", sale: "Magic Millions Gold Coast" }), 2023);
  assert.equal(lotFoalYear({ year: 2025, type: "hit", sale: "Tattersalls July" }), null);
  assert.equal(lotFoalYear({ year: 2025, type: "hit", foaled: 2021 }), 2021);
});

test("country of origin: a lot whose dam carries another country is out, whatever else agrees", () => {
  const withNames = [
    { year: 2026, sale: "NZB Karaka", type: "yearling", lot: "5", sire: "Starman", foaled: 2024, dam: "Some Dam (NZ)" },
    { year: 2026, sale: "Goffs Orby", type: "yearling", lot: "6", sire: "Kodiac", foaled: 2025, dam: "Some Dam (IRE)" },
    { year: 2026, sale: "Tattersalls Somerville", type: "yearling", lot: "187", sire: "Phoenix of Spain", foaled: 2025, dam: "Some Dam" },
  ];
  const m = matchLots(withNames, view, { horse: "Test Star", foaled: "2024", damCountry: "IRE" });
  assert.deepEqual(m.lots.map((l) => [l.lot, l.damMatch]), [["5", "other"], ["6", "confirmed"], ["187", "confirmed"]]);
  // only her country's mare can be her: an NZ horse's dam is not the IRE mare
  assert.equal(matchLots(withNames, view, { horse: "Test Star", damCountry: "NZ" }).mare, null);
  // no Arion: name and country decide where the lot carries a country, the rest unconfirmed
  const n = matchLots(withNames, null, { damCountry: "IRE" });
  assert.deepEqual(n.lots.map((l) => [l.lot, l.damMatch]), [["5", "other"], ["6", "confirmed"], ["187", "unconfirmed"]]);
});

test("country keys: the stud books' spellings agree", () => {
  assert.equal(countryKey("GBR"), "GB");
  assert.equal(countryKey("gb"), "GB");
  assert.equal(countryKey("ZAF"), "SAF");
  assert.equal(nameCountry("Aretha (NZ)"), "NZ");
  assert.equal(nameCountry("Aretha"), null);
});

test("the dam's country stored on the lot counts where her name no longer carries it", () => {
  const stored = [
    { year: 2026, sale: "Tattersalls Somerville", type: "yearling", lot: "187", sire: "Phoenix of Spain", foaled: 2025, dam: "Some Dam", damCountry: "IRE" },
    { year: 2025, sale: "Inglis Easter", type: "yearling", lot: "283", sire: "So You Think", foaled: 2023, dam: "Some Dam", damCountry: "AUS" },
  ];
  const n = matchLots(stored, null, { damCountry: "IRE" });
  assert.deepEqual(n.lots.map((l) => [l.lot, l.damMatch]), [["187", "confirmed"], ["283", "other"]]);
});
