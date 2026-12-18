// Editing and deleting a comment the user saved on a horse_tracking row.
// A row carries a comment when its note is set. A category row with no note
// is what the site reads as "tracked", so a note is never blanked on a
// category row (it would turn into a tracking row); the comment row is
// removed instead. A reviewed row keeps the review: only its comment goes.

export const REVIEWED_MARKER = "__REVIEWED__";

const REVIEW_NOTE = /^(Review comment:\s*)(.*?)(\s*\|\s*Marked reviewed on\b.*)?$/is;

const typeOf = (row) => String(row?.TrackingType ?? row?.trackingType ?? "").trim().toLowerCase();

// Why a row's comment cannot be changed, or null when it can.
export function noteRefusal(row) {
  if (!row) return "No such comment for this user.";
  const note = String(row.note ?? "").trim();
  if (!note || note === REVIEWED_MARKER) return "That record holds no comment.";
  if (typeOf(row) === "stopped") return "A stopped-tracking record is not a comment.";
  return null;
}

// The note to store when the comment is changed to `text`.
export function editedNote(row, text) {
  const comment = String(text ?? "").trim();
  if (typeOf(row) !== "reviewed") return comment;
  const note = String(row.note ?? "").trim();
  const m = note.match(REVIEW_NOTE);
  if (m) return `${m[1]}${comment}${m[3] || ""}`;
  return `Review comment: ${comment}`;
}

// What deleting the comment does: a reviewed row keeps the review and loses
// the comment; any other comment row is removed.
export function deleteAction(row) {
  if (typeOf(row) === "reviewed") return { kind: "update", note: REVIEWED_MARKER };
  return { kind: "delete" };
}
