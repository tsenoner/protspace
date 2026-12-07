// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { makeRenderer, plotData, styleGetters } from './test-support/renderer-fixture';
import { internalsOf } from './test-support/renderer-internals';
import { gatherInPaintOrder, stagePositions } from './pass-staging';
import type * as PassStaging from './pass-staging';
import { bucketDepthsDescending } from './depth-sort';
import type * as DepthSort from './depth-sort';
import { createPerfCounters, perfCounters } from '../../../../utils/perf-counters';
import type * as PerfCounters from '../../../../utils/perf-counters';

vi.mock('./pass-staging', async (importOriginal) => {
  const actual = await importOriginal<typeof PassStaging>();
  return {
    ...actual,
    gatherInPaintOrder: vi.fn(actual.gatherInPaintOrder),
    stagePositions: vi.fn(actual.stagePositions),
  };
});
vi.mock('./depth-sort', async (importOriginal) => {
  const actual = await importOriginal<typeof DepthSort>();
  return { ...actual, bucketDepthsDescending: vi.fn(actual.bucketDepthsDescending) };
});
vi.mock('../../../../utils/perf-counters', async (importOriginal) => {
  const actual = await importOriginal<typeof PerfCounters>();
  return { ...actual, perfCounters: actual.createPerfCounters() };
});

const counters = perfCounters!;

/** What `populateBuffers` picks its branch from, each set the way the scatter plot sets it. */
const FLAGS = ['positions', 'styles', 'depthOrder', 'capacity', 'depths'] as const;
type Flag = (typeof FLAGS)[number];

/**
 * A staging render re-sorts (writes every slot in a new order), restyles in the staged
 * order, or only moves the points in it:
 * new positions for the same slots with no style change (moved depths change the style
 * signature, so they restage styles).
 */
function expectedBranch(on: ReadonlySet<Flag>): 'resort' | 'restyle' | 'reposition' | 'none' {
  if (on.has('depthOrder') || on.has('capacity')) return 'resort';
  if (on.has('positions')) return on.has('styles') || on.has('depths') ? 'resort' : 'reposition';
  if (on.has('depths')) return 'resort';
  return on.has('styles') ? 'restyle' : 'none';
}

const combinations = Array.from({ length: 1 << FLAGS.length }, (_, mask) => {
  const on = new Set(FLAGS.filter((_, i) => mask & (1 << i)));
  return [[...on].join('+') || 'nothing', on] as const;
});

describe('WebGLRenderer staging branch per flag combination', () => {
  it.each(combinations)('%s', (_name, on) => {
    let depth = 0;
    const { renderer } = makeRenderer({ style: { ...styleGetters(), getDepth: () => depth } });
    vi.spyOn(internalsOf(renderer), 'renderWithGammaCorrection').mockImplementation(() => {});
    renderer.render(plotData(4));

    if (on.has('positions')) renderer.invalidatePositionCache();
    if (on.has('styles')) renderer.invalidateStyleCache();
    if (on.has('depthOrder')) renderer.invalidateDepthOrder();
    // Moves every sampled depth, and with them the style signature.
    if (on.has('depths')) depth = 0.5;
    vi.mocked(bucketDepthsDescending).mockClear();
    vi.mocked(gatherInPaintOrder).mockClear();
    vi.mocked(stagePositions).mockClear();
    Object.assign(counters, createPerfCounters());
    // Past MIN_CAPACITY, so the capacity is planned afresh; the length moves the data signature.
    renderer.render(plotData(on.has('capacity') ? 2000 : 4));

    const branch = expectedBranch(on);
    expect(bucketDepthsDescending).toHaveBeenCalledTimes(branch === 'resort' ? 1 : 0);
    expect(gatherInPaintOrder).toHaveBeenCalledTimes(
      branch === 'resort' || branch === 'restyle' ? 1 : 0,
    );
    // A re-sort writes the order from depth buckets, and the positions with it.
    const gathered = vi.mocked(gatherInPaintOrder).mock.calls[0]?.[5];
    if (gathered) expect(gathered.buckets !== null).toBe(branch === 'resort');
    if (gathered) expect(gathered.positions !== null).toBe(branch === 'resort');
    expect(stagePositions).toHaveBeenCalledTimes(branch === 'reposition' ? 1 : 0);
    expect(counters.restage).toBe(branch === 'none' ? 0 : 1);
  });
});

describe('WebGLRenderer re-sort of the points staged last', () => {
  it('uploads nothing when no depth, style or position moved', () => {
    const { renderer, gl } = makeRenderer();
    vi.spyOn(internalsOf(renderer), 'renderWithGammaCorrection').mockImplementation(() => {});
    const pd = plotData(4);
    renderer.render(pd);
    gl.bufferSubData.mockClear();
    vi.mocked(bucketDepthsDescending).mockClear();
    renderer.invalidateDepthOrder();
    renderer.render(pd);
    expect(bucketDepthsDescending).toHaveBeenCalledTimes(1);
    expect(gl.bufferSubData).not.toHaveBeenCalled();
  });
});
