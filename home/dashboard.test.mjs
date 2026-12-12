import test from "node:test";
import assert from "node:assert/strict";
import { buildAux, buildDash, normHorseKey, RACE_FEED_NAMES } from "./dashboard.mjs";

// Midday on 30 October on this machine's clock, as the builder sets it.
const NOW = new Date("2026-10-30T12:00:00");

/** The six feeds, in the page's order, with rows only where given. */
const feeds = (by = {}) => RACE_FEED_NAMES.map((name) => ({ data: by[name] || [] }));

const card = (over) => ({
  Horse: "FRANKEL (GB)", RaceTitle: "Dewhurst Stakes", FixtureTrack: "Newmarket", RaceTime: "2.30pm",
  FixtureDate: "2026-10-30", Rider: "Tom Queally", Owner: "Juddmonte", Trainer: "John & Thady Gosden", ...over,
});

test("a horse is marked by every reason it is on the list, and filed today or upcoming", () => {
  const f = feeds({
    RacesAndEntries: [
      card({}),
      card({ Horse: "KINGMAN", FixtureDate: "2026-11-02", Rider: "James Doyle", Owner: "Someone Else" }),
      card({ Horse: "YESTERDAY'S HORSE", FixtureDate: "2026-10-29" }),
    ],
  });
  const aux = buildAux({
    userId: "Tom", feeds: f, reviewed: [], shares: [], sires: [{ sireName: "Galileo" }], dams: [], owners: [],
    jockeys: [{ jockeyFullName: "James Doyle" }], sireHorses: { Galileo: ["FRANKEL"] }, damHorses: {}, now: NOW,
  });
  const dash = buildDash({
    trackingRows: [{ horseName: "Frankel", TrackingType: "Prospect", trackingDate: "2026-10-01", silkCode: "123" }],
    feeds: f, results: [], aux, now: NOW,
  });
  const today = dash.groupedNotifications.RaceUpdates.today;
  const upcoming = dash.groupedNotifications.RaceUpdates.upcoming;
  assert.deepEqual(today.map((n) => [n.rawHorseName, n.sources]), [["FRANKEL (GB)", ["DIRECT", "SIRE"]]]);
  assert.deepEqual(upcoming.map((n) => [n.rawHorseName, n.sources, n.dayDiff]), [["KINGMAN", ["JOCKEY"], 3]]);
  assert.equal(today[0].raceDateISO, "2026-10-30T00:00:00.000Z");
  assert.equal(today[0].silkCode, 123);
  assert.deepEqual(aux.sireUpdates.map((r) => [r.horseName, r.sireName]), [["FRANKEL (GB)", "Galileo"]]);
  assert.deepEqual(aux.jockeyUpdates.map((r) => r.horseName), ["KINGMAN"]);
  assert.deepEqual(dash.trackedHorses, ["frankel"]);
});

test("an owner's horse counts only while the row still names that owner, or names nobody", () => {
  const f = feeds({
    RacesAndEntries: [
      card({ Horse: "FORTIFICATION", Owner: "Spring Cottage Syndicate" }),
      card({ Horse: "STILL OURS", Owner: "WATHNAN RACING" }),
    ],
    FranceRaceRecords: [{ Horse: "FRENCH ONE", Date: "2026-10-31", Race: "Prix X", Racecourse: "Chantilly" }],
  });
  const aux = buildAux({
    userId: "Tom", feeds: f, reviewed: [], shares: [], sires: [], dams: [], jockeys: [],
    owners: [{ ownerFullName: "Wathnan Racing", correspondingHorses: JSON.stringify(["Fortification", "Still Ours", "French One"]) }],
    sireHorses: {}, damHorses: {}, now: NOW,
  });
  assert.deepEqual(aux.ownerUpdates.map((r) => [r.horseName, r.ownerName, r.source]), [
    ["STILL OURS", "WATHNAN RACING", "RacesAndEntries"],
    ["FRENCH ONE", "Wathnan Racing", "FranceRaceRecords"],
  ]);
});

test("a horse whose latest tracking says Stopped, or that has only notes, is not counted as tracked", () => {
  const rows = [
    { horseName: "Stopped One", TrackingType: "Prospect", trackingDate: "2026-09-01" },
    { horseName: "Stopped One", TrackingType: "Stopped", trackingDate: "2026-10-01" },
    { horseName: "Notes Only", TrackingType: "Private Note", trackingDate: "2026-10-01" },
    { horseName: "Live One (IRE)", TrackingType: "Purchase", trackingDate: "2026-10-01" },
  ];
  const aux = buildAux({ userId: "Tom", feeds: feeds(), reviewed: [], shares: [], sires: [], dams: [], owners: [], jockeys: [], sireHorses: {}, damHorses: {}, now: NOW });
  const dash = buildDash({ trackingRows: rows, feeds: feeds(), results: [], aux, now: NOW });
  assert.deepEqual(dash.trackedHorses, ["live one"]);
  assert.deepEqual(Object.keys(dash.trackingCache).sort(), ["live one", "notes only", "stopped one"]);
});

test("a result is one row per horse per race, with every reason it is there", () => {
  const record = {
    horseName: "FRANKEL", raceTitle: "Juddmonte International", meetingDate: "2026-10-29T00:00:00.000Z",
    scheduledTimeOfRaceLocal: "2026-10-29T15:35:00.000Z", courseName: "YORK", positionOfficial: 1, jockeyFullName: "Tom Queally",
    ownerFullName: "Juddmonte", silkCode: 77,
  };
  const aux = buildAux({
    userId: "Tom", feeds: feeds(), reviewed: [{ horse_name: "Frankel", race_title: "Juddmonte International" }], shares: [],
    sires: [{ sireName: "Galileo" }], dams: [], owners: [], jockeys: [{ jockeyFullName: "Tom Queally" }],
    sireHorses: { Galileo: ["FRANKEL"] }, damHorses: {}, now: NOW,
  });
  const dash = buildDash({
    trackingRows: [{ horseName: "Frankel", TrackingType: "Prospect" }], feeds: feeds(),
    results: [{ date: "2026-10-29", records: [record, { ...record }] }], aux, now: NOW,
  });
  assert.equal(dash.resultsData.length, 1);
  const r = dash.resultsData[0];
  assert.deepEqual(r.sources, ["DIRECT", "SIRE", "JOCKEY"]);
  assert.equal(r.date, "2026-10-29");
  assert.equal(r.time, "03:35 pm");
  assert.equal(r.reviewKey, "frankel-juddmonte international");
  assert.deepEqual(aux.reviewedResultsKeys, ["frankel-juddmonte international"]);
  assert.equal(dash.silkCodeByHorse.frankel, 77);
});

test("names are compared the way the page compares them", () => {
  assert.equal(normHorseKey("  D'Or Et Diamant (FR) "), "dor et diamant");
  assert.equal(normHorseKey("Galileo’s Gold"), "galileos gold");
});

// King's Gambit (foaled 2021, Wathnan Racing) and KINGS GAMBIT (the South
// African gelding foaled 2004, Mrs Fitri Hay) share a name key (12 December
// 2026: "This has King's Gambit with the wrong connections").
const KG_TRACKED = {
  horseName: "KING'S GAMBIT", TrackingType: "Purchase", trackingDate: "2025-07-08",
  sireName: "SAXON WARRIOR", damName: "PURE SYMMETRY", ownerFullName: "Wathnan Racing",
  trainerFullName: "Harry Charlton", jockeyName: "Jamie Spencer", silkCode: "11",
};
const noAux = (f, over = {}) =>
  buildAux({ userId: "richardbrown1", feeds: f, reviewed: [], shares: [], sires: [], dams: [], owners: [], jockeys: [],
    sireHorses: {}, damHorses: {}, now: NOW, ...over });

test("an entry's trainer is read off the card, and its jockey is never borrowed from the tracker", () => {
  const f = feeds({ RacesAndEntries: [card({ Horse: "KING'S GAMBIT", Trainer: "Hamad Al Jehani", Owner: "Wathnan Racing", Rider: "" })] });
  const dash = buildDash({ trackingRows: [KG_TRACKED], feeds: f, results: [], aux: noAux(f), now: NOW });
  const [n] = dash.groupedNotifications.RaceUpdates.today;
  assert.equal(n.trainerFullName, "Hamad Al Jehani");
  assert.equal(n.jockeyName, "");
});

test("a run whose pedigree differs from the tracked horse's is another horse of the name", () => {
  const f = feeds({ RacesAndEntries: [card({ Horse: "KINGS GAMBIT", Sire: "SILVANO", Dam: "LADY BROMPTON" })] });
  const result = {
    horseName: "KINGS GAMBIT", raceTitle: "Handicap", meetingDate: "2026-10-29T00:00:00.000Z", courseName: "GOODWOOD",
    sireName: "SILVANO", damName: "LADY BROMPTON", ownerFullName: "Mrs Fitri Hay", trainerFullName: "Tom Tate",
  };
  const dash = buildDash({ trackingRows: [KG_TRACKED], feeds: f, results: [{ date: "2026-10-29", records: [result] }], aux: noAux(f), now: NOW });
  assert.deepEqual(dash.groupedNotifications.RaceUpdates.today, []);
  assert.deepEqual(dash.resultsData, []);
});

test("a tracked sire's foal is named by its own row, and a namesake by another sire is left out", () => {
  const f = feeds({
    RacesAndEntries: [
      card({ Horse: "CITY OF GOLD", sireName: "WOOTTON BASSETT" }),
      card({ Horse: "CITY OF GOLD", sireName: "SEA THE STARS", RaceTitle: "Prix X" }),
      card({ Horse: "UNNAMED SIRE ROW", RaceTitle: "Prix Y" }),
    ],
  });
  const aux = noAux(f, {
    sires: [{ sireName: "Wootton Bassett" }],
    sireHorses: { "Wootton Bassett": ["City Of Gold", "Unnamed Sire Row"] },
  });
  assert.deepEqual(aux.sireUpdates.map((r) => [r.horseName, r.title, r.sireName]), [
    ["CITY OF GOLD", "Dewhurst Stakes", "WOOTTON BASSETT"],
    ["UNNAMED SIRE ROW", "Prix Y", "Wootton Bassett"],
  ]);
  const dash = buildDash({ trackingRows: [], feeds: f, results: [], aux, now: NOW });
  assert.deepEqual(
    dash.groupedNotifications.RaceUpdates.today.map((n) => [n.raceTitle, n.sources]),
    [["Dewhurst Stakes", ["SIRE"]], ["Prix Y", ["SIRE"]]],
  );
});
