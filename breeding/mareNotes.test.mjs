import test from "node:test";
import assert from "node:assert/strict";
import { mareKey, seasonOf, readSave, saveNote, listNotes, notesOwner, MAX_NOTE } from "./mareNotes.mjs";

test("a mare's key is her name without its country, and her foaling year", () => {
  assert.equal(mareKey("Angel Vision (IRE)", 2012), "angel vision|2012");
  assert.equal(mareKey("angel vision", "2012"), "angel vision|2012");
  assert.equal(mareKey("Angel Vision"), "angel vision");
  assert.equal(mareKey("", 2012), null);
});

test("a season is a year from 2000 to 2100", () => {
  assert.equal(seasonOf("2027"), 2027);
  assert.equal(seasonOf(1999), null);
  assert.equal(seasonOf("next"), null);
});

test("a save is refused without a mare, a season, or over the length", () => {
  assert.throws(() => readSave({ season: 2027, body: "x" }), /mare/);
  assert.throws(() => readSave({ mare: "Integral", season: 27 }), /season/);
  assert.throws(() => readSave({ mare: "Integral", season: 2027, body: "x".repeat(MAX_NOTE + 1) }), /characters/);
  assert.deepEqual(readSave({ mare: "Integral (GB)", year: 2010, season: 2027, body: "Kind of Blue?\r\nCall Cheveley" }), {
    key: "integral|2010", name: "Integral (GB)", season: 2027, body: "Kind of Blue?\nCall Cheveley",
  });
});

test("every account shares the one set of notes, the matings team's", () => {
  for (const u of ["TomWilson", "richardbrown1", "KatieRichards", "TomBiggs", "katierichards"]) assert.equal(notesOwner(u), "team:matings", u);
  // every account shares the one set (2 January 2027: "ensure any notes, descriptions, pictures of mares are shared across all accounts")
  assert.equal(notesOwner("StuartBoman"), "team:matings");
});

/** A fake database holding the two tables in memory. */
function fakeDb() {
  const notes = new Map(); const history = [];
  const k = (...p) => p.join("|");
  const run = async (sql, p) => {
    if (sql.startsWith("SELECT body, updated_by")) { const r = notes.get(k(...p)); return r ? [{ body: r.body, updated_by: r.updated_by }] : []; }
    if (sql.startsWith("INSERT INTO mare_mating_note_history")) { history.push(p); return {}; }
    if (sql.startsWith("INSERT INTO mare_mating_notes")) { notes.set(k(p[0], p[1], p[3]), { season: p[3], body: p[4], updated_by: p[5], updated_at: "2026-11-30T12:00:00Z" }); return {}; }
    if (sql.includes("AND n.season = ?")) { const r = notes.get(k(...p)); return r ? [r] : []; }
    if (sql.startsWith("SELECT n.season")) return [...notes.entries()].filter(([key]) => key.startsWith(`${p[0]}|${p[1]}|`)).map(([, v]) => v).sort((a, b) => b.season - a.season);
    throw new Error(`unexpected ${sql}`);
  };
  return { run, history };
}

test("saving keeps the replaced text in the history, and lists newest season first", async () => {
  const { run, history } = fakeDb();
  const m = { key: "integral|2010", name: "Integral", body: "" };
  await saveNote(run, "StuartBoman", { ...m, season: 2026, body: "Went to Vandeek" });
  await saveNote(run, "StuartBoman", { ...m, season: 2027, body: "Try Kind of Blue" });
  assert.equal(history.length, 0);
  await saveNote(run, "StuartBoman", { ...m, season: 2027, body: "Booked to Kind of Blue" });
  await saveNote(run, "StuartBoman", { ...m, season: 2027, body: "Booked to Kind of Blue" });
  assert.equal(history.length, 1, "the same text saved twice adds no history");
  assert.equal(history[0][3], "Try Kind of Blue");
  const list = await listNotes(run, "StuartBoman", "integral|2010");
  assert.deepEqual(list.map((n) => [n.season, n.body]), [[2027, "Booked to Kind of Blue"], [2026, "Went to Vandeek"]]);
  // every account reads the one set (2 January 2027: "ensure any notes, descriptions, pictures of mares are shared across all accounts")
  assert.deepEqual((await listNotes(run, "eleanorniel", "integral|2010")).map((n) => n.season), [2027, 2026]);
});

test("a note saved by one account is read by every other, with who saved it", async () => {
  const { run } = fakeDb();
  const m = { key: "integral|2010", name: "Integral" };
  // Katie, working in Richard's profile, saves a note
  const saved = await saveNote(run, "richardbrown1", { ...m, season: 2027, body: "Call Cheveley", by: "KatieRichards" });
  assert.equal(saved.updatedBy, "KatieRichards");
  for (const u of ["TomWilson", "TomBiggs", "richardbrown1", "KatieRichards"]) {
    const list = await listNotes(run, u, "integral|2010");
    assert.deepEqual(list.map((n) => [n.season, n.body, n.updatedBy]), [[2027, "Call Cheveley", "KatieRichards"]], u);
  }
  assert.deepEqual((await listNotes(run, "StuartBoman", "integral|2010")).map((n) => n.updatedBy), ["KatieRichards"]);
});

test("a note filed under her name alone shows with her year, her own note winning a season", async () => {
  const { run } = fakeDb();
  await saveNote(run, "TomBiggs", { key: "mohana", name: "MOHANA", season: 2027, body: "imported, no year", by: "TomBiggs" });
  await saveNote(run, "TomBiggs", { key: "mohana", name: "MOHANA", season: 2026, body: "old, no year", by: "TomBiggs" });
  await saveNote(run, "TomBiggs", { key: "mohana|2016", name: "Mohana", season: 2026, body: "her own", by: "TomBiggs" });
  const list = await listNotes(run, "richardbrown1", "mohana|2016");
  assert.deepEqual(list.map((n) => [n.season, n.body]), [[2027, "imported, no year"], [2026, "her own"]]);
});
