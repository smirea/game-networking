import { expect, test } from "bun:test";
import { applyPatches, diff } from "./patch.ts";

test("patches cover sets, deletions, growth, shrinkage and items leaving the front, without touching the original", () => {
  const before = {
    a: 1,
    gone: true,
    list: [1, 2, 3, 4],
    queue: [{ id: 1 }, { id: 2 }, { id: 3 }],
    nested: { keep: "x", deep: [{ id: 1 }] },
  };
  const after = {
    a: 2,
    list: [1, 9],
    queue: [{ id: 3 }, { id: 4 }],
    nested: { keep: "x", deep: [{ id: 1 }, { id: 2 }] },
    added: null,
  };
  const original = JSON.stringify(before);
  const overTheWire = JSON.parse(JSON.stringify(diff(before, after)));
  expect(applyPatches<unknown>(before, overTheWire)).toEqual(after);
  expect(JSON.stringify(before)).toBe(original);
});

test("applying a change keeps every untouched part of the state as the object it was", () => {
  const before = { hands: { ada: [1, 2], bob: [3] }, board: { cities: [{ cubes: 1 }, { cubes: 2 }] } };
  const after = { hands: { ada: [1, 2], bob: [3, 4] }, board: before.board };
  const next = applyPatches(before, diff(before, after));
  expect(next.board).toBe(before.board);
  expect(next.hands.ada).toBe(before.hands.ada);
  expect(next.hands.bob).not.toBe(before.hands.bob);
});
