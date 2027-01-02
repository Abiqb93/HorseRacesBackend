import test from "node:test";
import assert from "node:assert/strict";

import { MAX_PHYSICAL, createProfiles, readHeight, readPhoto, readPhysical, stallionIdOk } from "./profiles.mjs";

/** The two tables and the mares, in memory, as the module sees them. */
function fakeDb({ mares = [{ id: 104, user_id: "richardbrown1", name_key: "ALL OF ME", foaling_year: 2014 }] } = {}) {
  const stallions = new Map();
  const photos = new Map();
  const gallery = [];
  let nextId = 1;
  const inList = (sql, args) => {
    // the ids of an "IN (?, ?, ...)" clause, after any leading arguments before it
    const before = (sql.split(" IN (")[0].match(/\?/g) || []).length;
    const n = (sql.split(" IN (")[1].split(")")[0].match(/\?/g) || []).length;
    return args.slice(before, before + n);
  };
  const runQuery = async (sql, args = []) => {
    // every account's row for one mare (sharedMares.siblingRows)
    if (/^SELECT id, user_id, name_key, foaling_year FROM my_mares WHERE id = \?/.test(sql)) return mares.filter((m) => m.id === args[0]);
    if (/^SELECT id, user_id, foaling_year FROM my_mares WHERE name_key = \?/.test(sql)) return mares.filter((m) => m.name_key === args[0]);
    if (/^SELECT mare_id, updated_at FROM mare_photos WHERE mare_id IN/.test(sql)) { const ids = inList(sql, args); return [...photos.values()].filter((p) => ids.includes(p.mare_id)); }
    if (/^SELECT id, mare_id, added_at, added_by FROM mare_gallery WHERE mare_id IN/.test(sql)) { const ids = inList(sql, args); return gallery.filter((g) => ids.includes(g.mare_id)); }
    if (/^SELECT type, content, updated_at FROM mare_photos WHERE mare_id IN/.test(sql)) { const ids = inList(sql, args); return [...photos.values()].filter((p) => ids.includes(p.mare_id)).slice(0, 1); }
    if (/^SELECT type, content, updated_at FROM mare_photos WHERE mare_id = \? LIMIT 1/.test(sql)) return [...photos.values()].filter((p) => p.mare_id === args[0]);
    if (/^SELECT type, content, added_at FROM mare_gallery WHERE id = \? AND mare_id IN/.test(sql)) { const ids = inList(sql, args); return gallery.filter((g) => g.id === args[0] && ids.includes(g.mare_id)); }
    if (/^DELETE FROM mare_gallery WHERE id = \? AND mare_id IN/.test(sql)) {
      const ids = inList(sql, args);
      const i = gallery.findIndex((g) => g.id === args[0] && ids.includes(g.mare_id));
      if (i >= 0) gallery.splice(i, 1);
      return {};
    }
    if (/FROM my_mares m\s+JOIN my_mares s/.test(sql)) {
      return mares.filter((m) => m.user_id === args[0]).flatMap((m) => mares.filter((s) => s.name_key === m.name_key)
        .flatMap((s) => [...photos.values()].filter((p) => p.mare_id === s.id).map((p) => ({ mare_id: m.id, my_year: m.foaling_year, their_year: s.foaling_year, owner: s.user_id, updated_at: p.updated_at }))));
    }
    if (/^SELECT updated_at FROM mare_photos/.test(sql)) return [...photos.values()].filter((p) => p.mare_id === args[0] && p.user_id === args[1]);
    if (/^SELECT id, added_at, added_by FROM mare_gallery/.test(sql)) return gallery.filter((g) => g.mare_id === args[0] && g.user_id === args[1]);
    if (/^SELECT type, content, added_at FROM mare_gallery/.test(sql)) return gallery.filter((g) => g.id === args[0] && g.mare_id === args[1] && g.user_id === args[2]);
    if (/^SELECT id, type, bytes, content FROM mare_gallery/.test(sql)) return gallery.filter((g) => g.mare_id === args[0] && g.user_id === args[1]).slice(0, 1);
    if (/^INSERT INTO mare_gallery/.test(sql)) {
      const [mare_id, user_id, type, bytes, content, added_at, added_by] = args;
      gallery.push({ id: nextId++, mare_id, user_id, type, bytes, content, added_at, added_by });
      return {};
    }
    if (/^DELETE FROM mare_gallery WHERE id = \? AND/.test(sql)) {
      const i = gallery.findIndex((g) => g.id === args[0] && g.mare_id === args[1] && g.user_id === args[2]);
      if (i >= 0) gallery.splice(i, 1);
      return {};
    }
    if (/^DELETE FROM mare_gallery WHERE id = \?$/.test(sql)) {
      const i = gallery.findIndex((g) => g.id === args[0]);
      if (i >= 0) gallery.splice(i, 1);
      return {};
    }
    if (/^UPDATE mare_photos SET/.test(sql)) {
      const [type, bytes, content, updated_at, mare_id, user_id] = args;
      const p = photos.get(mare_id);
      if (p && p.user_id === user_id) Object.assign(p, { type, bytes, content, updated_at });
      return {};
    }
    if (/^CREATE TABLE/.test(sql)) return {};
    if (/^ALTER TABLE stallion_profiles (ADD|MODIFY) COLUMN/.test(sql)) return {};
    if (/^SELECT stallion_id[\s\S]*WHERE stallion_id = \?/.test(sql)) return [stallions.get(args[0])].filter(Boolean);
    if (/^SELECT stallion_id/.test(sql)) return [...stallions.values()].filter((r) => r.physical !== null || r.height_in !== null);
    if (/^INSERT INTO stallion_profiles/.test(sql)) {
      const [stallion_id, stallion_name, physical, height_in, appraiser, appraised, updated_by, updated_at] = args;
      const old = stallions.get(stallion_id);
      const kept = (col, v) => (old && new RegExp(`${col} = ${col}\\b`).test(sql) ? old[col] : v);
      stallions.set(stallion_id, {
        stallion_id,
        stallion_name: stallion_name ?? old?.stallion_name ?? null,
        physical: kept("physical", physical),
        height_in: kept("height_in", height_in),
        appraiser: kept("appraiser", appraiser),
        appraised: kept("appraised", appraised),
        updated_by,
        updated_at,
      });
      return {};
    }
    if (/^DELETE FROM stallion_profiles/.test(sql)) {
      const r = stallions.get(args[0]);
      if (r && r.physical === null && r.height_in === null) stallions.delete(args[0]);
      return {};
    }
    if (/^SELECT id FROM my_mares/.test(sql)) return mares.filter((m) => m.id === args[0] && m.user_id === args[1]);
    if (/^INSERT INTO mare_photos/.test(sql)) {
      const [mare_id, user_id, type, bytes, content, updated_at] = args;
      photos.set(mare_id, { mare_id, user_id, type, bytes, content, updated_at });
      return {};
    }
    if (/^SELECT type, content/.test(sql)) return [...photos.values()].filter((p) => p.mare_id === args[0] && p.user_id === args[1]);
    if (/^DELETE FROM mare_photos/.test(sql)) {
      const p = photos.get(args[0]);
      if (p && p.user_id === args[1]) photos.delete(args[0]);
      return {};
    }
    if (/^SELECT mare_id, updated_at/.test(sql)) return [...photos.values()].filter((p) => p.user_id === args[0]);
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  };
  return { runQuery, stallions, photos, gallery };
}

const JPEG = `data:image/jpeg;base64,${Buffer.from("not really a jpeg").toString("base64")}`;

test("a description is trimmed, cleared when empty, and refused when it is a document", () => {
  assert.deepEqual(readPhysical("  16.2, deep girth  "), { value: "16.2, deep girth" });
  assert.deepEqual(readPhysical(""), { value: null });
  assert.deepEqual(readPhysical(null), { value: null });
  assert.match(readPhysical(undefined).error, /required/);
  assert.match(readPhysical("x".repeat(MAX_PHYSICAL + 1)).error, /at most/);
});

test("a picture is a JPEG, PNG or WebP data URL of a sensible size", () => {
  const ok = readPhoto(JPEG);
  assert.equal(ok.type, "image/jpeg");
  assert.equal(ok.body.toString(), "not really a jpeg");
  assert.match(readPhoto("https://example.com/a.jpg").error, /data URL/);
  assert.match(readPhoto("data:image/gif;base64,R0lG").error, /JPEG, PNG or WebP/);
  assert.match(readPhoto(`data:image/png;base64,${Buffer.alloc(3.5 * 1024 * 1024).toString("base64")}`).error, /at most 3 MB/);
});

test("stallion ids are the roster's, and nothing else gets near the query", () => {
  assert.ok(stallionIdOk("427637"));
  assert.ok(stallionIdOk("add-powerful-glory-2022"));
  assert.ok(!stallionIdOk("1; DROP TABLE"));
  assert.ok(!stallionIdOk(""));
});

test("a stallion's description is shared, says who wrote it, and an empty one clears it", async () => {
  const db = fakeDb();
  const p = createProfiles(db);
  const saved = await p.saveStallion({ id: "425259", name: "Belardo", physical: "Strong, 15.3½, good bone", userId: "richardbrown1" });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.updatedBy, "richardbrown1");
  const all = await p.stallionProfiles();
  assert.deepEqual(Object.keys(all), ["425259"]);
  assert.equal(all["425259"].physical, "Strong, 15.3½, good bone");
  assert.equal(all["425259"].name, "Belardo");
  // another user's edit replaces it, and the name is kept when not sent
  await p.saveStallion({ id: "425259", physical: "Strong; plain head", userId: "TomWilson" });
  const again = await p.stallionProfiles();
  assert.equal(again["425259"].updatedBy, "TomWilson");
  assert.equal(again["425259"].name, "Belardo");
  await p.saveStallion({ id: "425259", physical: "", userId: "TomWilson" });
  assert.deepEqual(await p.stallionProfiles(), {});
  assert.equal((await p.saveStallion({ id: "bad id!", physical: "x", userId: "u" })).status, 400);
  assert.equal((await p.saveStallion({ id: "1", physical: "x" })).status, 400, "who wrote it is required");
});

test("a mare's picture is hers: saved, read and deleted only by her owner", async () => {
  const db = fakeDb();
  const p = createProfiles(db);
  assert.equal((await p.saveMarePhoto({ userId: "TomWilson", mareId: 104, data: JPEG })).status, 404, "not his mare");
  const saved = await p.saveMarePhoto({ userId: "richardbrown1", mareId: 104, data: JPEG });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.type, "image/jpeg");
  assert.equal((await p.marePhoto({ userId: "richardbrown1", mareId: 104 })).body.toString(), "not really a jpeg");
  assert.equal(await p.marePhoto({ userId: "TomWilson", mareId: 104 }), null);
  assert.deepEqual([...(await p.photoTimes("richardbrown1")).keys()], [104]);
  await p.deleteMarePhoto({ userId: "TomWilson", mareId: 104 });
  assert.ok(await p.marePhoto({ userId: "richardbrown1", mareId: 104 }), "another user cannot delete it");
  await p.deleteMarePhoto({ userId: "richardbrown1", mareId: 104 });
  assert.equal(await p.marePhoto({ userId: "richardbrown1", mareId: 104 }), null);
  assert.equal((await p.saveMarePhoto({ userId: "richardbrown1", mareId: 104, data: "nope" })).status, 400);
});

test("a height is read in hands or inches, and refused outside a stallion's range", () => {
  assert.deepEqual(readHeight("16.1"), { value: 65 });
  assert.deepEqual(readHeight("16.1hh"), { value: 65 });
  assert.deepEqual(readHeight("16 hh"), { value: 64 });
  assert.deepEqual(readHeight(65), { value: 65 });
  assert.deepEqual(readHeight(""), { value: null });
  assert.deepEqual(readHeight(undefined), { leave: true });
  assert.ok(readHeight("16.5").error, "there is no fifth inch to a hand");
  // half inches, as the appraisals of 20 November 2026 give them
  assert.deepEqual(readHeight("15.2½"), { value: 62.5 });
  assert.deepEqual(readHeight("15.3 1/2"), { value: 63.5 });
  assert.deepEqual(readHeight("16.1 ½ HH"), { value: 65.5 });
  assert.deepEqual(readHeight("16.0"), { value: 64 });
  assert.deepEqual(readHeight(62.5), { value: 62.5 });
  assert.ok(readHeight(62.3).error, "a whole or half inch");
  assert.ok(readHeight("12.2").error);
  assert.ok(readHeight("tall").error);
});

test("a stallion's height is set by hand beside his description, each kept when the other changes (18 November)", async () => {
  const db = fakeDb();
  const p = createProfiles(db);
  const h = await p.saveStallion({ id: "428164", name: "Dubawi", height: "15.3", userId: "richardbrown1" });
  assert.equal(h.status, 200);
  assert.equal(h.body.height, 63);
  assert.equal(h.body.physical, null);
  await p.saveStallion({ id: "428164", physical: "Compact, powerful", userId: "TomWilson" });
  let all = await p.stallionProfiles();
  assert.equal(all["428164"].height, 63, "his height kept when the description is written");
  assert.equal(all["428164"].physical, "Compact, powerful");
  await p.saveStallion({ id: "428164", physical: "", userId: "TomWilson" });
  all = await p.stallionProfiles();
  assert.equal(all["428164"].height, 63, "clearing the description leaves the height");
  await p.saveStallion({ id: "428164", height: "", userId: "TomWilson" });
  assert.deepEqual(await p.stallionProfiles(), {}, "nothing left: the row goes");
  assert.equal((await p.saveStallion({ id: "428164", height: "19.0", userId: "u" })).status, 400);
  assert.equal((await p.saveStallion({ id: "428164", userId: "u" })).status, 400, "something to save");
});

test("an appraisal: who saw him and when ride with the description, and go when it is cleared (20 November)", async () => {
  const db = fakeDb();
  const p = createProfiles(db);
  const saved = await p.saveStallion({
    id: "428161",
    name: "Notable Speech",
    physical: "16 HH. Quality. Good head.",
    height: "16.0",
    appraiser: "RB",
    appraised: "Nov 2026",
    userId: "TomWilson",
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.appraiser, "RB");
  assert.equal(saved.body.appraised, "Nov 2026");
  assert.equal(saved.body.height, 64);
  // a new height keeps the appraisal
  await p.saveStallion({ id: "428161", height: "15.3½", userId: "TomWilson" });
  let all = await p.stallionProfiles();
  assert.equal(all["428161"].height, 63.5);
  assert.equal(all["428161"].appraiser, "RB");
  // clearing the description clears who wrote it, the height stays
  await p.saveStallion({ id: "428161", physical: "", userId: "TomWilson" });
  all = await p.stallionProfiles();
  assert.equal(all["428161"].appraiser, null);
  assert.equal(all["428161"].appraised, null);
  assert.equal(all["428161"].height, 63.5);
  assert.equal((await p.saveStallion({ id: "428161", appraiser: "x".repeat(65), userId: "u" })).status, 400);
});

const jpeg = (t) => `data:image/jpeg;base64,${Buffer.from(t).toString("base64")}`;

test("her pictures: the first is the main one, more follow, and taking the main one off promotes the next", async () => {
  const db = fakeDb();
  const p = createProfiles(db);
  const u = { userId: "richardbrown1", mareId: 104 };
  assert.deepEqual(await p.gallery(u), []);
  await p.addGalleryPhoto({ ...u, data: jpeg("one") });
  const two = await p.addGalleryPhoto({ ...u, data: jpeg("two"), by: "KatieRichards" });
  await p.addGalleryPhoto({ ...u, data: jpeg("three") });
  const list = two.body.photos;
  assert.deepEqual(list.map((x) => [x.id, x.by]), [["main", null], ["1", "KatieRichards"]]);
  assert.equal((await p.galleryPhoto({ ...u, photoId: "main" })).body.toString(), "one");
  assert.equal((await p.galleryPhoto({ ...u, photoId: "1" })).body.toString(), "two");
  assert.equal(await p.galleryPhoto({ userId: "TomWilson", mareId: 104, photoId: "1" }), null, "another user's mare is not read");
  const after = await p.deleteGalleryPhoto({ ...u, photoId: "main" });
  assert.deepEqual(after.body.photos.map((x) => x.id), ["main", "2"]);
  assert.equal((await p.galleryPhoto({ ...u, photoId: "main" })).body.toString(), "two", "the next picture became the main one");
  await p.deleteGalleryPhoto({ ...u, photoId: "2" });
  await p.deleteGalleryPhoto({ ...u, photoId: "main" });
  assert.deepEqual(await p.gallery(u), []);
  assert.equal((await p.addGalleryPhoto({ userId: "TomWilson", mareId: 104, data: jpeg("x") })).status, 404, "not his mare");
});

// 2 January 2027: "ensure any notes, descriptions, pictures of mares are shared across all accounts"
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64")}`;
const TWO = [
  { id: 104, user_id: "TomBiggs", name_key: "SERONA", foaling_year: 2015 },
  { id: 205, user_id: "richardbrown1", name_key: "SERONA", foaling_year: 2015 },
  { id: 306, user_id: "StuartBoman", name_key: "SERONA", foaling_year: 2009 },
];

test("a picture one account adds shows for every account with the same mare, and not for another mare of the name", async () => {
  const db = fakeDb({ mares: TWO });
  const p = createProfiles({ runQuery: db.runQuery });
  const added = await p.addGalleryPhoto({ userId: "TomBiggs", mareId: 104, data: PNG });
  assert.equal(added.status, 200);
  const rb = await p.gallery({ userId: "richardbrown1", mareId: 205 });
  assert.deepEqual(rb.map((x) => [x.id, x.by, x.shared]), [["main-104", "TomBiggs", true]]);
  assert.ok(await p.galleryPhoto({ userId: "richardbrown1", mareId: 205, photoId: "main-104" }));
  assert.ok(await p.marePhoto({ userId: "richardbrown1", mareId: 205 }), "her main picture falls back to the shared one");
  assert.ok((await p.photoTimes("richardbrown1")).get(205), "the list marks her as pictured");
  // a mare of the same name foaled in another year is another mare
  assert.deepEqual(await p.gallery({ userId: "StuartBoman", mareId: 306 }), []);
  assert.equal(await p.galleryPhoto({ userId: "StuartBoman", mareId: 306, photoId: "main-104" }), null);
  // a second picture from the other account joins the same gallery, and either account can take a picture off
  await p.addGalleryPhoto({ userId: "richardbrown1", mareId: 205, data: PNG });
  assert.equal((await p.gallery({ userId: "TomBiggs", mareId: 104 })).length, 2);
  await p.deleteGalleryPhoto({ userId: "richardbrown1", mareId: 205, photoId: "main-104" });
  assert.deepEqual((await p.gallery({ userId: "TomBiggs", mareId: 104 })).map((x) => x.id), ["main-205"]);
  // a mare not on the asking account's list gives nothing
  assert.deepEqual(await p.gallery({ userId: "richardbrown1", mareId: 104 }), []);
});
