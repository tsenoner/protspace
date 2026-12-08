import { describe, it, expect } from 'vitest';
import { buildPaintOrder } from './point-staging';

describe('buildPaintOrder', () => {
  it('sorts the given order array in place and returns that same instance', () => {
    // The far -> near ordering itself is pinned by depth-sort.test.ts.
    const order = new Uint32Array(4);
    const depths = new Float32Array([0.5, 0.1, 0.9, 0.1]);
    const plan = buildPaintOrder(order, depths, [1, 1, 1, 1], 4, false, new Uint32Array(4));
    expect(plan.order).toBe(order);
    expect(Array.from(order)).toEqual([2, 0, 1, 3]);
  });

  it('selectedStartIndex = first sorted slot with opacity >= 0.99 when a selection is active', () => {
    const order = new Uint32Array(4);
    const depths = new Float32Array([0.5, 0.1, 0.9, 0.1]); // sorted -> [2,0,1,3]
    const opacityByOriginalSlot = [1.0, 1.0, 0.3, 0.3]; // slots 0,1 selected; 2,3 faded
    const plan = buildPaintOrder(order, depths, opacityByOriginalSlot, 4, true, new Uint32Array(4));
    // draw order [2,0,1,3] -> opacities [0.3, 1.0, 1.0, 0.3]; first >= 0.99 is at k=1
    expect(plan.selectedStartIndex).toBe(1);
  });

  it('threshold is inclusive at 0.99 and excludes just below', () => {
    const depths = new Float32Array([0.2, 0.1]); // sorted -> [0,1]
    const cut = (opacity: number) =>
      buildPaintOrder(new Uint32Array(2), depths, [opacity, opacity], 2, true, new Uint32Array(2))
        .selectedStartIndex;
    expect(cut(0.99)).toBe(0);
    expect(cut(0.98)).toBe(2);
  });

  it('selectedStartIndex = count when selection active but no slot qualifies (single blended pass)', () => {
    const depths = new Float32Array([0.5, 0.2, 0.8]);
    const plan = buildPaintOrder(
      new Uint32Array(3),
      depths,
      [0.5, 0.5, 0.5],
      3,
      true,
      new Uint32Array(3),
    );
    expect(plan.selectedStartIndex).toBe(3);
  });

  it('selectedStartIndex = count when selection inactive, even with fully opaque points', () => {
    const depths = new Float32Array([0.5, 0.2, 0.8]);
    const plan = buildPaintOrder(
      new Uint32Array(3),
      depths,
      [1, 1, 1],
      3,
      false,
      new Uint32Array(3),
    );
    expect(plan.selectedStartIndex).toBe(3);
  });

  it('count 0: no throw, selectedStartIndex 0', () => {
    const depths = new Float32Array([0.5, 0.3, 0.1, 0.8]);
    const plan = buildPaintOrder(
      new Uint32Array(4),
      depths,
      [1, 1, 1, 1],
      0,
      true,
      new Uint32Array(4),
    );
    expect(plan.selectedStartIndex).toBe(0);
  });

  it('count smaller than array length orders and cuts only order[0..count)', () => {
    const order = new Uint32Array(6);
    const depths = new Float32Array([0.3, 0.8, 0.1, 0.6, 0.9, 0.2]);
    // Slot 4 would qualify, but it is past the count.
    const opacity = [0.5, 0.5, 1, 0.5, 1, 0.5];
    const plan = buildPaintOrder(order, depths, opacity, 3, true, new Uint32Array(6));
    // depths[0..3) = [0.3, 0.8, 0.1] -> sorted [1, 0, 2]
    expect(Array.from(plan.order.subarray(0, 3))).toEqual([1, 0, 2]);
    expect(plan.selectedStartIndex).toBe(2);
  });
});
