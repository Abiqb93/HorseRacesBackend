import test from "node:test";
import assert from "node:assert/strict";
import { noteRefusal, editedNote, deleteAction, REVIEWED_MARKER } from "./trackerNotes.mjs";

test("a comment row can be edited; a stopped row or an empty note cannot", () => {
  assert.equal(noteRefusal({ TrackingType: "Private Note", note: "Nice walker" }), null);
  assert.equal(noteRefusal({ TrackingType: "Prospect", note: "Liked him" }), null);
  assert.match(noteRefusal({ TrackingType: "Stopped", note: "Stopped tracking" }), /stopped/);
  assert.match(noteRefusal({ TrackingType: "Prospect", note: null }), /no comment/);
  assert.match(noteRefusal({ TrackingType: "Reviewed", note: REVIEWED_MARKER }), /no comment/);
  assert.match(noteRefusal(undefined), /No such/);
});

test("an edit keeps the review wording around a review comment", () => {
  assert.equal(editedNote({ TrackingType: "Private Note", note: "old" }, "  new  "), "new");
  assert.equal(
    editedNote({ TrackingType: "Reviewed", note: "Review comment: old | Marked reviewed on 12/12/2026" }, "new"),
    "Review comment: new | Marked reviewed on 12/12/2026",
  );
  assert.equal(editedNote({ TrackingType: "Reviewed", note: "plain" }, "new"), "Review comment: new");
});

test("deleting a review comment keeps the review; any other comment row goes", () => {
  assert.deepEqual(deleteAction({ TrackingType: "Reviewed", note: "Review comment: x" }), { kind: "update", note: REVIEWED_MARKER });
  assert.deepEqual(deleteAction({ TrackingType: "Prospect", note: "x" }), { kind: "delete" });
  assert.deepEqual(deleteAction({ TrackingType: "Private Note", note: "x" }), { kind: "delete" });
});
