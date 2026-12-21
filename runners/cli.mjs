/**
 * node runners/cli.mjs dry            merge from the database (DB_* env), count, write nothing
 * node runners/cli.mjs dry --api URL  the same, reading the tables through the API's own routes
 * node runners/cli.mjs build          build runners_merged in the database
 */
import { TABLES, mergeTables } from "./sameRunner.mjs";

const [cmd = "dry", ...rest] = process.argv.slice(2);
const api = rest[rest.indexOf("--api") + 1];

const print = (c) => {
  for (const [t, v] of Object.entries(c.tables)) console.log(`${t.padEnd(22)} rows ${String(v.rows).padStart(6)}  kept ${String(v.kept).padStart(6)}`);
  console.log(`rows in ${c.rowsIn} | no horse or day ${c.noHorseOrDay} | records ${c.records} | runners out ${c.runners} | merged from 2+ records ${c.mergedRunners} | across tables ${c.acrossTables} | records folded ${c.recordsFolded}`);
};

if (cmd === "dry" && rest.includes("--api")) {
  const rows = {};
  for (const t of TABLES) rows[t] = (await (await fetch(`${api.replace(/\/$/, "")}/api/${t}`)).json()).data || [];
  const { runners, counts } = mergeTables(rows);
  print(counts);
  if (rest.includes("--json")) console.log(JSON.stringify(runners.filter((r) => r.records > 1).slice(0, 5), null, 1));
} else {
  const mysql = (await import("mysql")).default;
  const db = mysql.createPool({ host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, port: Number(process.env.DB_PORT || 3306), connectionLimit: 2 });
  const { buildMergedRunners } = await import("./build.mjs");
  const r = await buildMergedRunners(db, { dryRun: cmd !== "build" });
  print(r);
  console.log(r.dryRun ? "dry run: nothing written" : `written ${r.written} rows to runners_merged in ${r.ms} ms`, r.missing.length ? `| missing: ${r.missing.join("; ")}` : "");
  db.end();
}
