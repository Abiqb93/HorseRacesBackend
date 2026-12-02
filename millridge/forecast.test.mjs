import { test } from "node:test";
import assert from "node:assert/strict";
import { forecast, probabilityOf } from "./forecast.mjs";

const deal = (o) => ({ type: "season", stage: "proposal", value: 10000, probability: null, is_example: 0, ...o });

test("open deals: base is value x chance, overdue lands this month, examples ignored", () => {
  const f = forecast({
    today: "2026-12-02",
    deals: [
      deal({ expected_close: "2026-10-01" }), // overdue: this month at 50%
      deal({ stage: "negotiation", expected_close: "2027-02-10" }), // 75%
      deal({ probability: 90, expected_close: "2027-02-20" }),
      deal({ is_example: 1, value: 999999, expected_close: "2026-12-20" }),
      deal({ stage: "won", closed_at: "2026-11-15", value: 25000 }),
      deal({ stage: "lost", closed_at: "2026-11-15", value: 5000 }),
    ],
  });
  assert.equal(f.forecast[0].month, "2026-12");
  assert.equal(f.forecast[0].base, 5000);
  assert.equal(f.forecast[2].base, 7500 + 9000);
  assert.equal(f.forecast[2].conservative, 7500);
  assert.equal(f.totals.upside, 30000);
  assert.equal(f.totals.won12, 25000);
  assert.equal(f.actuals.at(-2).month, "2026-11");
  assert.equal(f.actuals.at(-2).byType.season, 25000);
  assert.equal(f.totals.openDeals, 3);
});

test("boarding: day rate x days in each month, sold and example mares out", () => {
  const f = forecast({ today: "2027-02-01", mares: [{ boarding_rate: 40, status: "in_foal" }, { boarding_rate: 40, status: "sold" }, { boarding_rate: 99, status: "open", is_example: 1 }] });
  assert.equal(f.boarding[0].value, 40 * 28);
  assert.equal(f.totals.boardingDayRate, 40);
});

test("chance defaults to the stage's", () => {
  assert.equal(probabilityOf({ stage: "lead" }), 10);
  assert.equal(probabilityOf({ stage: "lead", probability: 40 }), 40);
  assert.equal(probabilityOf({ stage: "won" }), 100);
});
