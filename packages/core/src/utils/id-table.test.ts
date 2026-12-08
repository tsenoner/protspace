import { describe, expect, it } from 'vitest';
import { buildIdTable, findId, indexIds, rememberIdTable, rememberedIdTable } from './id-table';

/** Two ids with one 32-bit FNV-1a hash, so they share a home slot and every hash bit. */
const COLLIDING = ['P165zx', 'P1dpcd'] as const;

/** Deterministic ids: `count` draws from `pool` distinct values. */
const draws = (count: number, pool: number, seed: number) => {
  let state = seed;
  return Array.from({ length: count }, () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return `Q${state % pool}`;
  });
};

/** The index each id has, looked up in `table`, and -1 for each of `absent`. */
const lookups = (table: Int32Array, ids: readonly string[], absent: readonly string[]) =>
  [...ids, ...absent].map((id) => findId(table, ids, id));

describe('protein id table', () => {
  it('shares its hash with FNV-1a for the colliding test pair', () => {
    const [a, b] = COLLIDING;
    const fnv = (id: string) => {
      let h = 0x811c9dc5;
      for (let k = 0; k < id.length; k++) h = Math.imul(h ^ id.charCodeAt(k), 0x01000193);
      return h;
    };
    expect(fnv(a)).toBe(fnv(b));
  });

  it.each([
    ['few', ['A1', 'B2', 'C3']],
    ['colliding hashes', [...COLLIDING, 'P0', 'P1']],
    ['many shared slots', draws(3_000, 2 ** 32, 11)],
    ['none', []],
  ])('finds every id at its index, and none it does not hold (%s)', (_label, ids) => {
    const table = buildIdTable(ids)!;
    const absent = ['nope', 'Q-1', ...COLLIDING.filter((id) => !ids.includes(id))];
    expect(lookups(table, ids, absent)).toEqual([...ids.map((_, i) => i), ...absent.map(() => -1)]);
  });

  it('tells apart ids whose whole hash is the same', () => {
    const table = buildIdTable([COLLIDING[0]])!;
    expect(findId(table, [COLLIDING[0]], COLLIDING[1])).toBe(-1);
    expect(indexIds([...COLLIDING]).repeated).toBeNull();
    expect(indexIds([...COLLIDING, COLLIDING[1]]).repeated).toBe(COLLIDING[1]);
  });

  it('reports the first id, in row order, that repeats an earlier one', () => {
    const reference = (ids: readonly string[]) => {
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) return id;
        seen.add(id);
      }
      return null;
    };
    for (let seed = 1; seed <= 5; seed++) {
      const ids = draws(2_000, 1_000, seed);
      expect(indexIds(ids).repeated).toBe(reference(ids));
      expect(indexIds(ids).table).toBeNull();
      expect(buildIdTable(ids)).toBeNull();
    }
  });

  it('gives up, knowing neither, once the probes run over budget', () => {
    expect(indexIds(draws(3_000, 2 ** 32, 7), 0)).toEqual({ table: null, repeated: null });
  });

  it('keeps a table only for the very array it was remembered for', () => {
    const ids = ['A', 'B'];
    const table = buildIdTable(ids)!;
    rememberIdTable(ids, table);
    expect(rememberedIdTable(ids)).toBe(table);
    expect(rememberedIdTable([...ids])).toBeUndefined();
  });
});
