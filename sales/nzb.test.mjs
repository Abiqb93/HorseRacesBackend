import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanNzb, isNzb, nzFactor } from "./nzb.mjs";
import { lastResort } from "./metrics.mjs";
import { convert } from "./fx.mjs";

const lot = (o) => ({ source: "aus-nz-master", company: "NZB", sale_key: "NZB-B1", sale_name: "NZB Karaka Book 1", region: "NZ", year: 2024, sale_month: null, sale_type: "yearling", lot: "51", sire: "A SIRE", sire_key: "A SIRE", dam_key: "A DAM", sex: null, foaling_year: 2022, vendor: "A Stud", buyer: "A Buyer", status: "sold", price: 217500, bid: null, currency: "NZD", price_gbp: 1, ...o });
const post = (o) => lot({ source: "parsebot", company: "KARAKA", sale_key: "K-MIX", sale_name: "Karaka", sex: "colt", sale_month: "2024-01", price: 250000, ...o });
const bh = (o) => lot({ source: "bloodhorse", company: "New Zealand Bloodstock", sale_key: "BH-NZBKAR", sex: "colt", sale_month: "2024-01", price: 152000, currency: "USD", ...o });

test("a Karaka lot held three times is one lot, at the hammer, with what the copies add", () => {
  const rows = [post(), lot(), bh()], out = cleanNzb(rows);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].sale_key, out[0].price, out[0].currency, out[0].sex, out[0].sale_month], ["NZB-B1", 250000, "NZD", "colt", "2024-01"]);
  assert.equal(out[0].price_gbp, Math.round(convert(250000, "NZD", "GBP", "2024-01")));
  assert.equal(rows[1].price, 217500, "the row handed in is left as it was");
});

test("a dam spelt two ways is one horse by its sire and vendor, and another horse at the same lot number stays", () => {
  assert.equal(cleanNzb([lot({ dam_key: "DAME MARIE" }), post({ dam_key: "DAMEMARIEE" })]).length, 1);
  assert.equal(cleanNzb([lot(), post({ dam_key: "OTHER", vendor: "B Farm" })]).length, 2);
  assert.equal(cleanNzb([lot(), post({ lot: "52" })]).length, 2);
});

test("the workbook's price is 0.9 of the hammer to 2023 and 0.87 from 2024", () => {
  assert.deepEqual([nzFactor(2023), nzFactor(2024)], [0.9, 0.87]);
  assert.equal(cleanNzb([lot({ year: 2019, price: 90000 })])[0].price, 100000);
});

test("a lot bought back in the workbook and sold in the copy is sold at the copy's price", () => {
  const [l] = cleanNzb([lot({ status: "rna", price: null, price_gbp: null, buyer: null }), post({ price_gbp: 120000 })]);
  assert.deepEqual([l.status, l.price, l.price_gbp, l.buyer], ["sold", 250000, 120000, "A Buyer"]);
});

test("a lot the workbook calls unsold is bought back only where a copy says so", () => {
  assert.equal(cleanNzb([lot({ status: "unsold", price: null }), bh({ status: "rna", price: null })])[0].status, "rna");
  assert.equal(cleanNzb([lot({ status: "unsold", price: null })])[0].status, "withdrawn");
});

test("the 2015-2017 lots under an Inglis name give way to BloodHorse's, or stand as NZB's in NZ$", () => {
  const w = lot({ company: "Inglis", sale_key: "ING-PREMIER", region: "AUS", year: 2016, price: 90000, currency: "AUD" });
  const one = cleanNzb([w, bh({ sale_key: "BH-NZBPRE", year: 2016 })]);
  assert.deepEqual(one.map((l) => [l.source, l.region]), [["bloodhorse", "NZ"]]);
  const [alone] = cleanNzb([w]);
  assert.deepEqual([alone.region, alone.currency, alone.sale_key, alone.price], ["NZ", "NZD", "BH-NZBPRE", 100000]);
});

test("Inglis's own lots, the workbook's from 2018 and every other country's are left as they came", () => {
  const rows = [lot({ source: "inglis", sale_key: "ING-PREMIER", region: "AUS", year: 2016, currency: "AUD" }), lot({ sale_key: "ING-PREMIER", region: "AUS", year: 2020, currency: "AUD" }), lot({ source: "tattersalls", region: "EU", sale_key: "TATT-OCT-1" })];
  const out = cleanNzb(rows);
  assert.ok(out.length === 3 && out.every((l, i) => l === rows[i]));
});

test("the 2023 Ready to Run lots typed in training are two-year-olds", () => {
  assert.equal(cleanNzb([post({ year: 2023, sale_type: "hit", foaling_year: 2021 })])[0].sale_type, "2yo");
  assert.equal(cleanNzb([post({ year: 2023, sale_type: "hit", foaling_year: 2018 })])[0].sale_type, "hit");
});

test("a two-year-old BloodHorse alone holds is kept though the house has the horse as a yearling that year", () => {
  const rows = cleanNzb([lot(), bh({ sale_key: "BH-NZBR2R", sale_type: "2yo", lot: "9", sale_month: "2024-11" })]);
  assert.equal(lastResort(rows, new Set(["bloodhorse"]), { settled: isNzb }).lots.length, 2);
});
