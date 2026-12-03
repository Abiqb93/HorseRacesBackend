import { test } from "node:test";
import assert from "node:assert/strict";
import { createSalesService } from "./service.mjs";

test("sireLots: one row a lot, the house's own results first, newest sale first then the top price", async () => {
  const calls = [];
  const rows = [
    { source: "bloodhorse", sale_key: "KEE-SEPT", year: 2026, sale_month: "2026-09", lot: "1459", dam_key: "LAURAS PLEASURE", horse: null, price: "390000" },
    { source: "keeneland", sale_key: "KEE-SEPT", year: 2026, sale_month: "2026-09", lot: "1459", dam_key: "LAURAS PLEASURE", horse: null, price: "400000" },
    { source: "obs", sale_key: "OBS-SPRING", year: 2026, sale_month: "2026-04", lot: "851", dam_key: "GOING DAY", horse: null, price: "675000" },
    { source: "keeneland", sale_key: "KEE-NOV", year: 2026, sale_month: "2026-11", lot: "10", dam_key: "A", horse: null, price: null },
    { source: "keeneland", sale_key: "KEE-SEPT", year: 2026, sale_month: "2026-09", lot: "20", dam_key: "B", horse: null, price: "500000" },
  ];
  const svc = createSalesService({ runQuery: async (sql, params) => (calls.push({ sql, params }), rows), log: {} });
  const out = await svc.sireLots("Oscar Performance", { region: "US", from: 2024 });
  assert.equal(out.sireKey, "OSCAR PERFORMANCE");
  assert.deepEqual(calls[0].params, ["OSCAR PERFORMANCE", "US", 2024]);
  assert.equal(out.total, 4);
  assert.deepEqual(out.lots.map((l) => [l.lot, l.price]), [["10", null], ["20", 500000], ["1459", 400000], ["851", 675000]]);
});
