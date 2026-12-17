import test from "node:test";
import assert from "node:assert/strict";
import { createMareDocs, docKey, kindOf, savedFor } from "./mareDocs.mjs";

const LIST = [
  { label: "Theoretical-Kingman-Spring Leaf · Catalogue Style Unedited · Tatts style", cells: ["Theoretical-Kingman-Spring Leaf", "Catalogue Style Unedited", "Tatts style", "30/12/2026"], open: { token: "t0" } },
  { label: "Tajriba · Research Document", cells: ["Tajriba", "Research Document", "30/12/2026"], open: { token: "t1" } },
  { label: "Spring Leaf · Research Document", cells: ["Spring Leaf", "Research Document", "30/12/2026"], open: { token: "t2" } },
  { label: "Spring Leaf · Catalogue Style Unedited · Tatts style", cells: ["Spring Leaf", "Catalogue Style Unedited", "Tatts style", "29/12/2026"], open: { token: "t3" } },
  { label: "Spring Leaf · Research Document", cells: ["Spring Leaf", "Research Document", "01/12/2026"], open: { token: "t4" } },
  { label: "Spring Leaf · Standard pedigree", cells: ["Spring Leaf", "Standard pedigree", "01/12/2026"], open: { token: "t5" } },
];

test("her name matches Arion's list without country, year or case", () => {
  assert.equal(docKey("SPRING LEAF (FR) 2014"), "spring leaf");
  assert.equal(docKey("Lacey's Lane"), "laceys lane");
  assert.equal(kindOf(["X", "Research Document"]), "research");
  assert.equal(kindOf(["X", "Catalogue Style Unedited", "Tatts style"]), "tatts");
  assert.equal(kindOf(["X", "Standard pedigree"]), null);
});

test("her rows: her own name only, never a theoretical mating, the first of each kind", () => {
  assert.deepEqual(savedFor(LIST, "Spring Leaf (FR)"), [
    { kind: "research", label: "Spring Leaf · Research Document", expires: "30/12/2026", token: "t2" },
    { kind: "tatts", label: "Spring Leaf · Catalogue Style Unedited · Tatts style", expires: "29/12/2026", token: "t3" },
  ]);
  assert.deepEqual(savedFor(LIST, "Kingman"), []);
  assert.deepEqual(savedFor(LIST, ""), []);
});

test("the new site's list: Tattersalls style is her Tatts page, and a mating that names her is not hers", () => {
  // as Arion's new list words them, 17 December 2026
  assert.equal(kindOf(["Carolina Jetstream (GB) 2022", "Catalogue Style Pedigree", "Tattersalls style", "17/12/2026"]), "tatts");
  const listed = [
    { label: "Kingman (GB) 2011 x Carolina Jetstream (GB) 2022 · Catalogue Style Pedigree · Tattersalls style", cells: ["Kingman (GB) 2011 x Carolina Jetstream (GB) 2022", "Catalogue Style Pedigree", "Tattersalls style", "17/12/2026"], open: { token: "m" } },
    { label: "Carolina Jetstream (GB) 2022 · Catalogue Style Pedigree · Tattersalls style", cells: ["Carolina Jetstream (GB) 2022", "Catalogue Style Pedigree", "Tattersalls style", "17/12/2026"], open: { token: "c" } },
  ];
  assert.deepEqual(savedFor(listed, "Carolina Jetstream"), [
    { kind: "tatts", label: "Carolina Jetstream (GB) 2022 · Catalogue Style Pedigree · Tattersalls style", expires: "17/12/2026", token: "c" },
  ]);
});

function fake() {
  const rows = new Map();
  const runQuery = async (sql, p) => {
    if (/^CREATE TABLE/.test(sql)) return {};
    if (/^SELECT \* FROM mare_arion_docs WHERE name_key = \? AND kind = \?/.test(sql)) return [rows.get(`${p[0]}|${p[1]}`)].filter(Boolean);
    if (/^SELECT \* FROM mare_arion_docs WHERE name_key = \?/.test(sql)) return [...rows.values()].filter((r) => r.name_key === p[0]);
    if (/^INSERT INTO mare_arion_docs/.test(sql)) {
      const [name_key, kind, label, pdf_file_id, html_file_id, opened_at] = p;
      rows.set(`${name_key}|${kind}`, { name_key, kind, label, pdf_file_id, html_file_id, opened_at });
      return {};
    }
    throw new Error(`unexpected ${sql}`);
  };
  const opened = [];
  const client = {
    configured: () => true,
    myReports: async ({ cached } = {}) => (cached ? { reports: LIST } : { reports: LIST }),
    openSaved: async (t) => (opened.push(t), { files: [{ id: `f-${t}`, kind: "pdf" }] }),
  };
  return { runQuery, loadArion: async () => ({ client }), opened };
}

test("a document on Arion's list is opened once, then kept against her name", async () => {
  const f = fake();
  const d = createMareDocs(f);
  const first = await d.list("Spring Leaf");
  assert.deepEqual(first.docs.map((x) => [x.kind, x.pdfId, x.token]), [["research", null, "t2"], ["tatts", null, "t3"]]);
  const got = await d.open("Spring Leaf", { token: "t2", kind: "research", label: "Spring Leaf · Research Document" });
  assert.equal(got.pdfId, "f-t2");
  const again = await d.list("SPRING LEAF (FR)");
  assert.equal(again.docs[0].pdfId, "f-t2", "kept, so shown at once");
  assert.deepEqual(f.opened, ["t2"]);
  await assert.rejects(() => d.open("Spring Leaf", { token: "t9", kind: "nonsense" }), /kind/);
});
