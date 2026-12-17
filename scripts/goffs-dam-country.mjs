/**
 * The dam's country for every Goffs foal, yearling and breeze-up lot, as a seed part for POST /api/sales/seed.
 *
 *   node scripts/goffs-dam-country.mjs <goffs-results.ndjson.gz> <out.ndjson.gz>
 *
 * The input is the site repository's data/foals/goffs-results.ndjson.gz (scripts/bms/foal/goffs-history.mjs, read
 * off goffs.com through the parse.bot Goffs scraper), whose dams carry their country ("Rasan (GB)"). The Racing Post
 * feed that fills the Goffs sales here gives the dam without one. Each lot is filed by sales/goffs.mjs as the backend
 * files it; one line a lot: { sale_key, year, lot, dam_key, dam_country }. The output's fingerprint goes in
 * sales/seed-manifest.json as kind "dam-country", company "GOFFS", and the route fills only lots without a country.
 */
import fs from "node:fs";
import zlib from "node:zlib";
import { fromScraperResults } from "../sales/goffs.mjs";

export function damCountryRows(sales) {
  const rows = new Map();
  let lots = 0;
  let without = 0;
  for (const sale of sales) {
    for (const l of fromScraperResults(sale)) {
      lots += 1;
      if (!l.dam_country || !l.dam_key || !l.lot) { without += 1; continue; }
      rows.set(`${l.sale_key}|${l.year}|${l.lot}`, { sale_key: l.sale_key, year: l.year, lot: l.lot, dam_key: l.dam_key, dam_country: l.dam_country });
    }
  }
  return { lots, without, rows: [...rows.values()] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [inp, out] = process.argv.slice(2);
  if (!inp || !out) throw new Error("usage: node scripts/goffs-dam-country.mjs <goffs-results.ndjson.gz> <out.ndjson.gz>");
  const sales = zlib.gunzipSync(fs.readFileSync(inp)).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const got = damCountryRows(sales);
  const buf = zlib.gzipSync(got.rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  fs.writeFileSync(out, buf);
  const sha256 = (await import("node:crypto")).createHash("sha256").update(buf).digest("hex");
  console.log(JSON.stringify({ sales: sales.length, lots: got.lots, without: got.without, rows: got.rows.length, bytes: buf.length, sha256 }));
}
