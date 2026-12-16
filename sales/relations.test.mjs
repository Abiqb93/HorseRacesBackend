import { test } from "node:test";
import assert from "node:assert/strict";
import { createSalesService } from "./service.mjs";
import { lotLink } from "./links.mjs";

test("lotLink: the lot page at the houses whose code we hold, null elsewhere", () => {
  assert.equal(lotLink({ source: "tattersalls", sale_label: "DEF25", lot: "1001" }).url, "https://secure.tattersalls.com/4DCGI/Entry/Lot/DEF25/1001");
  assert.equal(lotLink({ source: "tattersallsireland", sale_label: "BFS26", lot: "12" }).url, "https://secure.tattersalls.ie/4DCGI/Entry/Lot/BFS26/12");
  assert.deepEqual(lotLink({ source: "arqana", sale_label: "ARQ416", lot: "7" }), { url: "https://www.arqana.com/upload/pedigrees/vente416/fra/7.pdf", kind: "pedigree", house: "Arqana" });
  assert.equal(lotLink({ source: "magicmillions", sale_label: "26GCY", lot: "1122" }).url, "https://catalogue.magicmillions.com.au/sale/26GCY/lot/1122");
  assert.equal(lotLink({ source: "keeneland", sale_label: "KEE-202703", lot: "10" }), null);
  assert.equal(lotLink({ source: "tattersalls", sale_label: "DEF25", lot: "" }), null);
  assert.equal(lotLink({ source: "tattersalls", sale_label: "", lot: "1" }), null);
  assert.equal(lotLink({ source: "tattersalls", sale_label: "../x", lot: "1" }), null);
});

test("relations: one row a lot, the house's row first, newest first, each with its link", async () => {
  const calls = [];
  const rows = [
    { source: "xlsx", company: "Tattersalls", sale_key: "TAT-DEF", sale_label: "December Foal", year: 2024, sale_month: "2024-12", sale_type: "foal", lot: "900", horse: null, sire: "Frankel", dam: "Some Dam", dam_key: "SOME DAM", status: "sold", price: "100000" },
    { source: "tattersalls", company: "Tattersalls", sale_key: "TAT-DEF", sale_label: "DEF24", year: 2024, sale_month: "2024-12", sale_type: "foal", lot: "900", horse: null, sire: "Frankel", dam: "Some Dam", dam_key: "SOME DAM", status: "sold", price: "105000", after_sale: 0 },
    { source: "keeneland", company: "Keeneland", sale_key: "KEE-SEPT", sale_label: "KEE-202509", year: 2025, sale_month: "2025-09", sale_type: "yearling", lot: "44", horse: null, sire: "Into Mischief", dam: "Some Dam", dam_key: "SOME DAM", status: "rna", price: null, bid: "80000" },
  ];
  const svc = createSalesService({ runQuery: async (sql, params) => (calls.push({ sql, params }), rows), log: {} });
  const out = await svc.relations("Some Dam (IRE)");
  assert.deepEqual(calls[0].params, ["SOME DAM"]);
  assert.equal(out.total, 2);
  assert.deepEqual(out.lots.map((l) => [l.year, l.lot, l.price, l.link?.url ?? null]), [
    [2025, "44", null, null],
    [2024, "900", 105000, "https://secure.tattersalls.com/4DCGI/Entry/Lot/DEF24/900"],
  ]);
  assert.equal(out.lots[0].bid, 80000);
});

test("relations: no dam, no query", async () => {
  const svc = createSalesService({ runQuery: async () => { throw new Error("should not run"); }, log: {} });
  assert.deepEqual(await svc.relations(""), { damKey: "", total: 0, lots: [] });
});

test("relations: the dam's country comes through from the lots table", async () => {
  const svc = createSalesService({ runQuery: async () => [{ source: "tattersalls", sale_key: "TAT-SOM", sale_label: "SOM26", year: 2026, sale_type: "yearling", lot: "187", dam: "Aretha", dam_key: "ARETHA", dam_country: "IRE", status: "sold", price: "15000" }], log: {} });
  const out = await svc.relations("Aretha");
  assert.equal(out.lots[0].damCountry, "IRE");
});
