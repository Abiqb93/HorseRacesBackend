/** What the Yulong team may write: a horse's stage, and care log entries. */
export const STAGES = ["pre_training", "in_work", "racing", "spelling", "retired", "sold"];
export const KINDS = ["note", "vet", "farrier", "spell", "gear", "trial", "plan"];

const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? "")) && !Number.isNaN(Date.parse(s));
export const isHorseCode = (s) => /^\d{1,12}$/.test(String(s ?? ""));

export function validateEntry(body) {
  const errors = [];
  const at = String(body?.at ?? "").trim();
  const kind = String(body?.kind ?? "").trim().toLowerCase();
  const text = String(body?.text ?? "").trim();
  if (!isDay(at)) errors.push("at must be a date, YYYY-MM-DD");
  if (!KINDS.includes(kind)) errors.push(`kind must be one of ${KINDS.join(", ")}`);
  if (!text) errors.push("text is required");
  if (text.length > 4000) errors.push("text is at most 4000 characters");
  return errors.length ? { errors } : { value: { at, kind, text } };
}

export function validateStage(body) {
  const stage = body?.stage === null || body?.stage === "" ? null : String(body?.stage ?? "").trim().toLowerCase();
  const name = String(body?.horse_name ?? "").trim();
  const errors = [];
  if (stage !== null && !STAGES.includes(stage)) errors.push(`stage must be one of ${STAGES.join(", ")}`);
  if (!name) errors.push("horse_name is required");
  if (name.length > 120) errors.push("horse_name is at most 120 characters");
  return errors.length ? { errors } : { value: { stage, horse_name: name } };
}
