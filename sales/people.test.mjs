import { test } from "node:test";
import assert from "node:assert/strict";
import { isParty, lotPage, partyKey, partyRecord, partyTable, saleTable } from "./people.mjs";

const lot = (o) => ({ region: "US", year: 2026, sale_key: "KEE-NOV", sale_name: "Keeneland November", sale_type: "bms", status: "sold", price: 100000, price_gbp: 75000, currency: "USD", ...o });

test("vendor names group without their agency number", () => {
  assert.equal(partyKey("Mill Ridge Sales, Agent XVI"), "mill ridge sales");
  assert.equal(partyKey("Mill Ridge Sales, Agent I"), "mill ridge sales");
  assert.equal(partyKey("Taylor Made Sales Agency, Agent LXXXII"), "taylor made sales agency");
  assert.equal(partyKey("Lane's End (Agent)"), "lane's end");
  assert.equal(partyKey("Hill 'n' Dale"), "hill 'n' dale");
  assert.ok(!isParty("RNA"));
  assert.ok(!isParty(" - "));
  assert.ok(isParty("Spendthrift Farm LLC"));
});

test("the vendor table adds up its own lots", () => {
  const lots = [
    lot({ vendor: "Mill Ridge Sales, Agent I", buyer: "A", price: 200000 }),
    lot({ vendor: "Mill Ridge Sales, Agent XVI", buyer: "B", price: 100000 }),
    lot({ vendor: "Mill Ridge Sales, Agent XVI", status: "rna", price: null, bid: 50000 }),
    lot({ vendor: "Mill Ridge Sales, Agent I", status: "withdrawn", price: null }),
    lot({ vendor: "Other", buyer: "A", price: 10000 }),
    lot({ vendor: "Other", buyer: "A", price: 999999, region: "EU" }),
  ].filter((l) => l.region === "US");
  const t = partyTable(lots, { role: "vendor", region: "US" });
  const mr = t.rows.find((r) => r.key === "mill ridge sales");
  assert.equal(mr.name, "Mill Ridge Sales");
  assert.equal(mr.agencies, 2);
  assert.deepEqual([mr.lots, mr.sold, mr.rna, mr.withdrawn, mr.gross, mr.median], [4, 2, 1, 1, 300000, 150000]);
  assert.equal(mr.clearance, 0.667);
  assert.equal(mr.top.price, 200000);
  assert.equal(t.rows[0].key, "mill ridge sales");
  const b = partyTable(lots, { role: "buyer", region: "US" });
  assert.equal(b.rows.find((r) => r.key === "a").gross, 210000);
});

test("a vendor's record: by year, kind, buyers, lots", () => {
  const lots = [lot({ vendor: "V, Agent I", buyer: "A", year: 2025 }), lot({ vendor: "V, Agent II", buyer: "A", year: 2026, price: 300000 }), lot({ vendor: "W", buyer: "A" })];
  const r = partyRecord(lots, "v", { role: "vendor", region: "US" });
  assert.equal(r.byYear.length, 2);
  assert.equal(r.counterparties[0].name, "A");
  assert.equal(r.counterparties[0].lots, 2);
  assert.equal(r.lots[0].price, 300000);
  assert.equal(partyRecord(lots, "nobody", {}), null);
});

test("lots page and sale table", () => {
  const lots = [lot({ vendor: "V", sire: "Oscar Performance", lot: "2" }), lot({ vendor: "V", sire: "Tapit", lot: "1", year: 2025 })];
  assert.equal(lotPage(lots, { sire: "oscar", region: "US" }).total, 1);
  assert.equal(lotPage(lots, { vendor: "v", region: "US" }).rows[0].year, 2026);
  const s = saleTable(lots);
  assert.equal(s.length, 2);
  assert.equal(s[0].gross, 100000);
});

test("a lot row names the horse and its dam where the house gives them", () => {
  const l = { year: 2026, sale_name: "Keeneland November", sale_key: "KEE-NOV", sale_type: "breeding", lot: "851", horse: "Example Mare", sire: "Street Sense",
    dam: "Example Dam", sex: "filly", foaling_year: 2021, vendor: "V", buyer: "Winchell Thoroughbreds LLC", status: "sold", price: 500000, currency: "USD", region: "US" };
  const r = lotPage([l], { region: "US" }).rows[0];
  assert.equal(r.horse, "Example Mare");
  assert.equal(r.dam, "Example Dam");
  assert.equal(lotPage([{ ...l, horse: undefined, dam: undefined }], { region: "US" }).rows[0].horse, null);
});
