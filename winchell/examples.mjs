/**
 * Winchell's one example a list (the Mill Ridge rule carried over, 2 December 2026: "I want no sample data apart from 1
 * example per line"). Every name starts "Example", every row is marked is_example and left out of every total. No
 * stallion, price or fee is named: Winchell holds no stallion list in the CRM yet, and a figure here would read as real.
 */
export function EXAMPLES(today) {
  const plusDays = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
  return {
    client: {
      name: "Example Partner", company: "Example Racing LLC", segment: "owner", stage: "engaged", country: "USA", region: "Kentucky",
      source: "Example: how a co-owner is recorded", tags: ["example"],
      prefs: { stallions: [], budgetMin: null, budgetMax: null, surfaces: [], distances: [], mareTypes: [], sales: [], notes: null },
      demographics: { ageBand: null, nationality: null, languages: [], yearsInBreeding: null, maresOwned: null },
      notes: "An example record. Delete it once the team has added its own partners, co-owners and trainers.",
    },
    interaction: { at: today, kind: "call", direction: "out", summary: "Example: called a co-owner after a run", stallion_id: null },
    mare: {
      name: "Example Mare", status: "maiden", covered_by: null, cover_date: null, due_date: null,
      location: "Example paddock", boarding_rate: null, notes: "An example record. Delete it once Winchell's own mares are in.",
    },
    deal: {
      title: "Example: a share in a yearling", type: "syndicate", stallion_id: null, mare_name: null,
      season: null, stage: "lead", value: null, probability: null, expected_close: plusDays(45),
      notes: "An example record. It is left out of every total.",
    },
    task: { title: "Example: send a co-owner the race replay", due_at: plusDays(3), done: 0 },
    campaign: { name: "Example campaign", channel: "email", stallion_id: null, status: "planned", goal: "An example record." },
    content: { title: "Example post", kind: "post", channel: "instagram", stallion_id: null, notes: "An example record." },
  };
}
