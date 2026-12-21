import { test } from "node:test";
import assert from "node:assert/strict";
import { dayOf, horseKey, courseKey, timeOf, normalise, mergeTables } from "./sameRunner.mjs";

test("dayOf: the tables' date forms", () => {
  assert.equal(dayOf("Monday 21  December 2026"), "2026-12-21");
  assert.equal(dayOf("2026-12-21"), "2026-12-21");
  assert.equal(dayOf("21/12/2026"), "2026-12-21");
  assert.equal(dayOf(new Date("2026-12-21T00:00:00Z")), "2026-12-21");
  assert.equal(dayOf("YORK /Thursday 20 August 2026"), "2026-08-20");
  assert.equal(dayOf(""), "");
});

test("horseKey and courseKey: one name however a table writes it", () => {
  assert.equal(horseKey("MORROPHORE (FR)"), horseKey("Morrophore"));
  assert.equal(courseKey("HIPPODROME MARSEILLE PONT DE VIVAUX"), courseKey("MARSEILLE"));
  assert.equal(courseKey("LA TESTE DE BUCH"), courseKey("TESTE DE BUCH"));
  assert.equal(courseKey("St Cloud"), courseKey("SAINT-CLOUD"));
  assert.equal(courseKey("Wolverhampton (AW)"), "wolverhampton");
  assert.notEqual(courseKey("Saint-Cloud"), courseKey("Saint-Malo"));
});

test("timeOf: 7.30pm, 7.30 pm and 19:30 are one time", () => {
  assert.equal(timeOf("7.30pm"), "19:30");
  assert.equal(timeOf("7.30 pm"), "19:30");
  assert.equal(timeOf("19:30"), "19:30");
  assert.equal(timeOf("12.15pm"), "12:15");
  assert.equal(timeOf("Thursday 20 August"), "");
});

test("normalise: France's Sire/Dam column and a scratched rider", () => {
  const f = normalise("FranceRaceRecords", { Date: "2026-12-21", Racecourse: "DEAUVILLE", Start: "18:37", Horse: "MA MOME", "Sire/Dam": "SEAHENGE / SIMONE ANGEL", Jockey: "D SANTIAGO" });
  assert.equal(f.sire, "SEAHENGE");
  assert.equal(f.dam, "SIMONE ANGEL");
  assert.equal(f.jockey, "D SANTIAGO");
  const c = normalise("ClosingEntries", { Horse: "Dolce d'Oro", Rider: "Scratched", track: "REDCAR", date: "Saturday 4  October 2025" });
  assert.equal(c.jockey, "");
  assert.equal(normalise("EntriesTracking", { Horse: null, Date: "YORK /Thursday 20 August 2026" }), null);
});

test("mergeTables: one runner off two tables, blanks filled, the race card leads", () => {
  const { runners, counts } = mergeTables({
    RacesAndEntries: [{ Horse: "Morrophore", FixtureTrack: "MARSEILLE", FixtureDate: "Monday 21  December 2026", RaceTime: "6.00pm", Rider: "", Trainer: "J Smith" }],
    FranceRaceRecords: [
      { Horse: "MORROPHORE", Racecourse: "HIPPODROME MARSEILLE PONT DE VIVAUX", Date: "2026-12-21", Start: "19:00", Jockey: "M Guyon", "Sire/Dam": "SIRE / DAM" },
      { Horse: "OTHER", Racecourse: "DEAUVILLE", Date: "2026-12-21", Start: "18:37" },
    ],
    EntriesTracking: [{ Horse: null, Date: "YORK /Thursday 20 August 2026" }],
  });
  assert.equal(counts.rowsIn, 4);
  assert.equal(counts.noHorseOrDay, 1);
  assert.equal(counts.runners, 2);
  assert.equal(counts.acrossTables, 1);
  const m = runners.find((r) => r.horse_key === "MORROPHORE");
  assert.equal(m.horse, "Morrophore");
  assert.equal(m.time, "18:00");
  assert.equal(m.jockey, "M Guyon");
  assert.equal(m.trainer, "J Smith");
  assert.equal(m.sire, "SIRE");
  assert.equal(m.lead_table, "RacesAndEntries");
  assert.equal(m.merged_from, "RacesAndEntries,FranceRaceRecords");
  assert.equal(m.records, 2);
});

test("mergeTables: the same horse on one day at two courses stays two runners", () => {
  const { counts } = mergeTables({
    RacesAndEntries: [
      { Horse: "Twice", FixtureTrack: "HUNTINGDON", FixtureDate: "2026-12-21", RaceTime: "1.00pm" },
      { Horse: "Twice", FixtureTrack: "TAUNTON", FixtureDate: "2026-12-21", RaceTime: "3.00pm" },
    ],
  });
  assert.equal(counts.runners, 2);
});

test("mergeTables: raw keeps the lead table's own row, blanks filled by column name", () => {
  const { runners } = mergeTables({
    RacesAndEntries: [{ Horse: "Morrophore", FixtureTrack: "DEAUVILLE", FixtureDate: "Monday 21  December 2026", RaceTime: "6.00pm", Rider: "", source: "France" }],
    FranceRaceRecords: [{ Horse: "MORROPHORE", Racecourse: "DEAUVILLE", Date: "2026-12-21", Start: "19:00", Jockey: "T. Bachelot", Rider: "T Bachelot" }],
  });
  const raw = runners[0].raw;
  assert.equal(raw.Horse, "Morrophore");
  assert.equal(raw.RaceTime, "6.00pm");
  assert.equal(raw.Rider, "T Bachelot");
  assert.equal(raw.Jockey, "T. Bachelot");
  assert.equal(raw.source, "France");
  assert.deepEqual(raw.mergedFrom, ["RacesAndEntries", "FranceRaceRecords"]);
  assert.equal(Object.keys(runners[0]).includes("raw"), false);
});
