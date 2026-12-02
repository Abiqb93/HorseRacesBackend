/**
 * The Mill Ridge forecast, from the team's own records only (deals and farm mares). Example rows never
 * count. Pure: rows in, figures out.
 *
 *   actuals    won deals by the month they closed and their type
 *   forecast   open deals by the month they are expected to close (an overdue one counts this month), each
 *              at its value x probability (base), at full value (upside), or only from negotiation on (conservative)
 *   boarding   each mare on the farm (not sold) at her day rate x the days in each coming month
 */
import { STAGE_PROBABILITY } from "./validate.mjs";

const month = (d) => String(d ?? "").slice(0, 7);
const addMonths = (ym, n) => {
  const [y, m] = ym.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return t.toISOString().slice(0, 7);
};
const daysIn = (ym) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

export const probabilityOf = (d) => (d.probability ?? STAGE_PROBABILITY[d.stage] ?? 0);
export const isOpen = (d) => d.stage !== "won" && d.stage !== "lost";

export function forecast({ deals = [], mares = [], today, months = 12 }) {
  const now = month(today);
  const real = deals.filter((d) => !d.is_example);
  const horizon = Array.from({ length: months }, (_, i) => addMonths(now, i));
  const back = Array.from({ length: 12 }, (_, i) => addMonths(now, i - 11));

  const actuals = back.map((m) => {
    const won = real.filter((d) => d.stage === "won" && month(d.closed_at) === m);
    const byType = {};
    for (const d of won) byType[d.type] = (byType[d.type] ?? 0) + (d.value ?? 0);
    return { month: m, value: won.reduce((a, d) => a + (d.value ?? 0), 0), deals: won.length, byType };
  });

  const open = real.filter(isOpen);
  const slot = (d) => {
    const m = month(d.expected_close);
    return !m || m < now ? now : m;
  };
  const ahead = horizon.map((m) => {
    const here = open.filter((d) => slot(d) === m);
    const sum = (f) => Math.round(here.reduce((a, d) => a + f(d), 0));
    return {
      month: m,
      deals: here.length,
      base: sum((d) => ((d.value ?? 0) * probabilityOf(d)) / 100),
      upside: sum((d) => d.value ?? 0),
      conservative: sum((d) => (d.stage === "negotiation" ? ((d.value ?? 0) * probabilityOf(d)) / 100 : 0)),
    };
  });

  const boarders = mares.filter((m) => !m.is_example && m.status !== "sold" && m.boarding_rate);
  const dayRate = boarders.reduce((a, m) => a + m.boarding_rate, 0);
  const boarding = horizon.map((m) => ({ month: m, value: dayRate * daysIn(m) }));

  const unvalued = open.filter((d) => d.value == null).length;
  const byType = {};
  for (const d of open) {
    const t = (byType[d.type] ??= { type: d.type, deals: 0, base: 0, upside: 0 });
    t.deals += 1;
    t.base += Math.round(((d.value ?? 0) * probabilityOf(d)) / 100);
    t.upside += d.value ?? 0;
  }
  return {
    from: now,
    actuals,
    forecast: ahead,
    boarding,
    byType: Object.values(byType),
    totals: {
      won12: actuals.reduce((a, x) => a + x.value, 0),
      base: ahead.reduce((a, x) => a + x.base, 0),
      upside: ahead.reduce((a, x) => a + x.upside, 0),
      conservative: ahead.reduce((a, x) => a + x.conservative, 0),
      boarding: boarding.reduce((a, x) => a + x.value, 0),
      boardingDayRate: dayRate,
      boarders: boarders.length,
      openDeals: open.length,
      unvalued,
    },
  };
}
