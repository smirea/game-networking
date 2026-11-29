/**
 * One change to a JSON value. `v` sets the value at the path, `del` removes the key, `len` cuts an
 * array to that length, and `shift` drops that many items from the front of an array.
 */
export type Patch = {
  p: (string | number)[];
  v?: unknown;
  del?: true;
  len?: number;
  shift?: number;
};

type Json = Record<string, unknown> | unknown[];

const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null;

/** The keys JSON would write: a key whose value is undefined is a key that is not there. */
const keysOf = (value: Record<string, unknown>) =>
  Object.keys(value).filter((key) => value[key] !== undefined);

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isJson(a) || !isJson(b) || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, index) => equal(item, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = keysOf(left);
  return (
    keys.length === keysOf(right).length &&
    keys.every((key) => right[key] !== undefined && equal(left[key], right[key]))
  );
}

/** How many items left the front of `before`, when what remains is how `after` begins. Zero when that is not what happened. */
function shifted(before: unknown[], after: unknown[]): number {
  if (before.length < 2 || after.length === 0 || equal(before[0], after[0])) return 0;
  for (let dropped = 1; dropped < before.length; dropped++) {
    const kept = before.length - dropped;
    if (kept > after.length || !equal(before[dropped], after[0])) continue;
    let same = true;
    for (let index = 1; index < kept && same; index++)
      same = equal(before[dropped + index], after[index]);
    if (same) return dropped;
  }
  return 0;
}

function walk(before: unknown, after: unknown, path: (string | number)[], out: Patch[]) {
  if (before === after) return;
  if (!isJson(before) || !isJson(after) || Array.isArray(before) !== Array.isArray(after)) {
    if (!equal(before, after)) out.push({ p: path, v: after });
    return;
  }
  if (Array.isArray(before)) {
    const next = after as unknown[];
    const dropped = shifted(before, next);
    const base = dropped ? before.slice(dropped) : before;
    const changes: Patch[] = [];
    if (dropped) changes.push({ p: path, shift: dropped });
    const shared = Math.min(base.length, next.length);
    for (let index = 0; index < shared; index++)
      walk(base[index], next[index], [...path, index], changes);
    for (let index = shared; index < next.length; index++)
      changes.push({ p: [...path, index], v: next[index] });
    if (next.length < base.length) changes.push({ p: path, len: next.length });
    // A card taken out of the middle of a sorted pile moves every card after it, one patch each. A list of plain
    // values is then shorter sent whole.
    const whole: Patch = { p: path, v: next };
    const plain =
      changes.length > 1 && next.every((item) => typeof item !== "object" || item === null);
    if (plain && JSON.stringify(whole).length < JSON.stringify(changes).length) out.push(whole);
    else out.push(...changes);
    return;
  }
  const left = before as Record<string, unknown>;
  const right = after as Record<string, unknown>;
  const keys = keysOf(right);
  const kept = keysOf(left).filter((key) => right[key] !== undefined);
  // Patching keeps the keys that stay in the order they had and adds the new ones after them. When `after` lists
  // them any other way, only the whole object carries its order.
  if (!kept.every((key, index) => keys[index] === key)) {
    out.push({ p: path, v: after });
    return;
  }
  for (const key of keysOf(left))
    if (right[key] === undefined) out.push({ p: [...path, key], del: true });
  for (const key of keys) {
    if (left[key] !== undefined) walk(left[key], right[key], [...path, key], out);
    else out.push({ p: [...path, key], v: right[key] });
  }
}

/** The changes that turn `before` into `after`. Both are plain JSON values. */
export function diff(before: unknown, after: unknown): Patch[] {
  const out: Patch[] = [];
  walk(before, after, [], out);
  return out;
}

function applyOne(value: unknown, patch: Patch, depth: number): unknown {
  if (depth === patch.p.length) {
    if (patch.shift !== undefined) return (value as unknown[]).slice(patch.shift);
    if (patch.len !== undefined) return (value as unknown[]).slice(0, patch.len);
    return patch.v;
  }
  const key = patch.p[depth]!;
  const last = depth === patch.p.length - 1;
  if (Array.isArray(value)) {
    const copy = [...value];
    copy[key as number] = applyOne(copy[key as number], patch, depth + 1);
    return copy;
  }
  const copy = { ...(value as Record<string, unknown>) };
  if (last && patch.del) delete copy[key];
  else copy[key] = applyOne(copy[key], patch, depth + 1);
  return copy;
}

/** Applies patches without touching `state`. Untouched branches are shared with it. */
export function applyPatches<T>(state: T, patches: Patch[]): T {
  let next: unknown = state;
  for (const patch of patches) next = applyOne(next, patch, 0);
  return next as T;
}

/**
 * `value` with every object in it frozen. A branch already frozen is taken as frozen all the way down, so freezing a
 * state built from one before it costs only what changed. What reads a state may then keep answers by the identity of
 * its parts.
 */
export function frozen<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) frozen(child);
  return Object.freeze(value);
}
