/**
 * The one example a list (the owner, 2 December 2026: "I want no sample data apart from 1 example per line").
 * Every name starts "Example" so it cannot be taken for a real record, every row is marked is_example and
 * left out of every total, and the team deletes each one once they have their own.
 *
 * The stallion and fee in the example deal are real (Oscar Performance, $60,000 for 2027 on the Blandford
 * stallion roster); the client, mare and dates are not.
 */
export function EXAMPLES(today) {
  const plusDays = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
  return {
    client: {
      name: "Example Client", company: "Example Farm", segment: "breeder", stage: "engaged", country: "USA", region: "Kentucky",
      source: "Example: how a lead is recorded", tags: ["example"],
      prefs: { stallions: ["427993"], budgetMin: null, budgetMax: null, surfaces: ["turf"], distances: ["mile"], mareTypes: [], sales: [], notes: null },
      demographics: { ageBand: null, nationality: null, languages: [], yearsInBreeding: null, maresOwned: null },
      notes: "An example record. Delete it once the team has added its own clients.",
    },
    interaction: { at: today, kind: "call", direction: "out", summary: "Example: called about a 2027 season to Oscar Performance", stallion_id: "427993" },
    mare: {
      name: "Example Mare", status: "in_foal", covered_by: "427993", cover_date: plusDays(-210), due_date: plusDays(130),
      location: "Example paddock", boarding_rate: null, notes: "An example record. Delete it once the farm's own mares are in.",
    },
    deal: {
      title: "Example: 2027 season to Oscar Performance", type: "season", stallion_id: "427993", mare_name: "Example Mare",
      season: Number(today.slice(0, 4)) + 1, stage: "proposal", value: 60000, probability: null, expected_close: plusDays(45),
      notes: "An example record. It is left out of every total and the forecast.",
    },
    task: { title: "Example: send the Oscar Performance stallion card", due_at: plusDays(3), done: 0 },
    campaign: { name: "Example: Oscar Performance 2027 season", channel: "email", stallion_id: "427993", status: "planned", goal: "An example record." },
    content: { title: "Example: Oscar Performance stallion reel", kind: "video", channel: "instagram", stallion_id: "427993", notes: "An example record." },
  };
}
