/**
 * Work counters for the Playwright perf checks (`apps/web/tests/perf-*.spec.ts`).
 *
 * `null` unless the page URL carries `?perfCounters`, so a call site costs one null
 * check in production: `if (perfCounters) perfCounters.render++`. With the flag the
 * object is also exposed as `window.__protspacePerfCounters`, which the specs diff
 * before and after each interaction.
 */
interface PerfCounters {
  /** Full GPU re-stages (`populateBuffers` calls), and which parts they rewrote. */
  restage: number;
  restagePos: number;
  restageStyle: number;
  /** Wall time spent in `populateBuffers`, in ms. */
  restageMs: number;
  /**
   * The parts of `restageMs`, in ms: resolving the styles, sorting the paint
   * order, writing the staged arrays in it, and uploading them. Each part also
   * leaves a `protspace:stage-*` measure in the performance timeline.
   */
  stageResolveMs: number;
  stageSortMs: number;
  stageGatherMs: number;
  stageUploadMs: number;
  render: number;
  /** Points drawn by the most recent render (a value, not a count). */
  drawn: number;
  /** Renders drawn while a projection glide moves the points. */
  morphFrame: number;
  processData: number;
  gridRebuild: number;
  legendUpdate: number;
  legendRebuild: number;
}

/** A zeroed set: the one the page exposes, or the one a unit test mocks `perfCounters` with. */
export function createPerfCounters(): PerfCounters {
  return {
    restage: 0,
    restagePos: 0,
    restageStyle: 0,
    restageMs: 0,
    stageResolveMs: 0,
    stageSortMs: 0,
    stageGatherMs: 0,
    stageUploadMs: 0,
    render: 0,
    drawn: 0,
    morphFrame: 0,
    processData: 0,
    gridRebuild: 0,
    legendUpdate: 0,
    legendRebuild: 0,
  };
}

function exposedCounters(): PerfCounters | null {
  if (typeof window === 'undefined' || typeof location === 'undefined') return null;
  if (!new URLSearchParams(location.search).has('perfCounters')) return null;
  const counters = createPerfCounters();
  (window as unknown as { __protspacePerfCounters?: PerfCounters }).__protspacePerfCounters =
    counters;
  return counters;
}

export const perfCounters: PerfCounters | null = exposedCounters();

type StagePhase = 'Resolve' | 'Sort' | 'Gather' | 'Upload';

/**
 * With counters on, add the time since `start` to `stage${phase}Ms` and leave
 * it in the timeline as `protspace:stage-${phase}`. Returns the time now, the
 * next phase's start; 0 with counters off, which costs one null check.
 */
export function stagePhase(
  phase: StagePhase,
  start: number,
  counters: PerfCounters | null = perfCounters,
): number {
  if (!counters) return 0;
  const end = performance.now();
  counters[`stage${phase}Ms`] += end - start;
  performance.measure(`protspace:stage-${phase.toLowerCase()}`, { start, end });
  return end;
}
