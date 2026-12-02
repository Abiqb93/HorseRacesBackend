import test from "node:test";
import assert from "node:assert/strict";
import { isHorseCode, validateEntry, validateStage } from "./validate.mjs";

test("care log entry: date, kind and text", () => {
  assert.deepEqual(validateEntry({ at: "2026-12-01", kind: "Vet", text: " Scoped clean " }).value, { at: "2026-12-01", kind: "vet", text: "Scoped clean" });
  assert.equal(validateEntry({ at: "1 Dec", kind: "vet", text: "x" }).errors.length, 1);
  assert.equal(validateEntry({ at: "2026-12-01", kind: "dentist", text: "x" }).errors.length, 1);
  assert.equal(validateEntry({ at: "2026-12-01", kind: "vet", text: "  " }).errors.length, 1);
  assert.equal(validateEntry({}).errors.length, 3);
});

test("stage: a known stage or none, and the name", () => {
  assert.deepEqual(validateStage({ horse_name: "Angel Capital", stage: "Spelling" }).value, { horse_name: "Angel Capital", stage: "spelling" });
  assert.equal(validateStage({ horse_name: "Angel Capital", stage: "" }).value.stage, null);
  assert.ok(validateStage({ horse_name: "Angel Capital", stage: "resting" }).errors);
  assert.ok(validateStage({ stage: "racing" }).errors);
});

test("horse codes are Timeform's numbers", () => {
  assert.ok(isHorseCode("616999"));
  assert.ok(!isHorseCode("616999; DROP TABLE"));
  assert.ok(!isHorseCode(""));
});
