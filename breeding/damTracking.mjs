/**
 * A mare added to My mares is tracked as a dam, so her progeny reach the
 * user's home page and Tracked Dams as they run (19 December 2026, for Richard
 * Brown: "Please could you link any mare I have in 'my mares' in the breeding
 * tab to the tracker as Dam so I can follow their progeny"; and asked whether
 * a mare added from now on should be tracked so: "Yes").
 *
 * The home page finds a tracked dam's runners by her name every time it builds
 * (results/offspring.mjs), so the row starts with no horses and a mare with no
 * runners yet is followed all the same. A dam the user already tracks, under
 * any casing or punctuation of her name, is not added twice.
 */

/** The name as the dam tables hold it: no country, and words in title case where it came in capitals. */
export function damNameOf(horseName) {
  const bare = String(horseName ?? "").replace(/\s*\([A-Z]{2,3}\)\s*$/i, "").replace(/\s+/g, " ").trim();
  if (!bare || bare !== bare.toUpperCase()) return bare;
  const small = new Set(["of", "the", "in", "de", "la", "le", "du", "and"]);
  return bare
    .toLowerCase()
    .split(" ")
    .map((w, i) => (i && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

/** Two names of one dam: case, accents, apostrophes and other punctuation do not count. */
export const damKey = (name) =>
  String(name ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Track the mare as a dam for the user, once. Resolves to "added", "held" (the
 * user already tracks her) or "skipped" (no user or no name).
 */
export async function trackMareAsDam({ runQuery, userId, horseName }) {
  const user = String(userId ?? "").trim();
  const damName = damNameOf(horseName);
  if (!user || !damName) return "skipped";
  const rows = await runQuery("SELECT damName FROM dam_tracking WHERE user_id = ?", [user]);
  const key = damKey(damName);
  if ((rows || []).some((r) => damKey(r.damName) === key)) return "held";
  await runQuery("INSERT INTO dam_tracking (damName, correspondingHorses, user_id) VALUES (?, ?, ?)", [damName, "[]", user]);
  return "added";
}
