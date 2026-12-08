/**
 * The scatter plot's live WebGL2 point renderer.
 *
 * A render stages only what changed (see `populateBuffers`): the points re-sorted
 * far -> near into a new paint order, or restyled in the staged one, then
 * uploaded. A category restyle rewrites just the per-record style table, marks
 * go to the mark texture, and a projection switch glides the points on the GPU.
 * Points draw into a linear-light float framebuffer, with the density layer
 * composited between the unselected and the selected ones, and a gamma pass
 * converts that to sRGB on the canvas. Without float targets they draw directly.
 * A lost context latches the renderer for good; the host builds a new one.
 */

import * as d3 from 'd3';
import {
  DENSITY_DEFAULT,
  formatCount,
  plotDataOriginalIndex,
  type DataDomain,
  type PlotData,
  type PlotDataPoint,
  type ScatterplotConfig,
} from '@protspace/utils';
import {
  type PointMarks,
  type PointStylePass,
  type WebGLStyleGetters,
  type ScalePair,
  type PointAttribLocations,
  type PointUniformLocations,
  DEFAULT_GAMMA,
} from '../types';
import {
  beginProgramFromSources,
  discardProgram,
  finishProgram,
  type PendingProgram,
} from '../shader-utils';
import {
  IDENTITY_RESCALE,
  rescaleBetween,
  snapshotScales,
  type Rescale,
  type ScaleSnapshot,
} from './rescale';
import { resolvePointLocations } from './point-locations';
import { setupAttributes } from './point-attributes';
import { composePaintDepth } from '../../paint-depth';
import {
  STAGED_COLORS,
  STAGED_FORMS,
  STAGED_POSITIONS,
  STAGED_PREDICTED,
  STAGED_RECORDS,
  createPassScratch,
  gatherInPaintOrder,
  packRecords,
  stagePositions,
} from './pass-staging';
import { bucketDepthsDescending, sortIndicesWithoutBuckets } from './depth-sort';
import { RecordStyleTable, markedFirstDrawn, shownSlotCount } from './record-style-table';
import { planRendererCapacity, shouldReplanCapacityResource } from './capacity-planner';
import { createLinearFramebuffer, destroyFramebuffer } from './framebuffer';
import { GLResources } from './gl-resources';
import {
  bindAndClearTarget,
  setPointBlendState,
  drawPoints,
  drawMarkedPoints,
  bindPointDrawState,
  type CameraParams,
} from './render-target';
import { MarkTexture } from './mark-texture';
import { QUAD_VERTICES, drawGammaQuad } from './gamma-quad';
import {
  createDensityResources,
  resizeDensityTargets,
  accumulateAndBlurDensity,
  compositeDensity,
  densityFieldsKey,
  buildSlotPalette,
  buildRecordSlotPalette,
  neutralKeyOf,
  type DensityFrame,
  type DensityResources,
  type SlotPalette,
} from './density-pass';
import { densityFrameAlpha } from './density-crossfade';
import { PositionGlide } from './position-glide';
import { DEFAULT_VIEWPORT_WIDTH, DEFAULT_VIEWPORT_HEIGHT } from './viewport-defaults';
import { createStageArrays, type StagePointArrays } from './stage-point';
import { computePointScale } from './point-scale';
import { planLabelAtlas, MAX_LABELS, type LabelAtlasPlan } from './label-atlas-plan';
import {
  allocateLabelAtlas,
  refreshLabelAtlas,
  uploadPlaceholderAtlas,
} from './label-atlas-texture';
import {
  MAX_DRAWABLE_POINTS,
  MIN_CAPACITY,
  MIN_MAX_TEXTURE_SIZE,
  drainGlErrors,
  maxMarkedPoints,
  readMaxTextureSize,
} from './device-limits';
import {
  createRendererDegradedDetail,
  type RendererDegradedDetail,
  type RendererDegradedReason,
} from '../../scatter-plot.events';
import { ContextLossController } from './context-loss-controller';
import { ExportRenderer } from './export-renderer';
import { perfCounters, stagePhase } from '../../../../utils/perf-counters';
import { NEUTRAL_VALUE_COLOR } from '../../config';
import {
  POINT_VERTEX_SHADER,
  POINT_FRAGMENT_SHADER,
  GAMMA_VERTEX_SHADER,
  GAMMA_FRAGMENT_SHADER,
} from './point-shaders';

// Constants
/**
 * Allocation granularity for the SoA staging arrays. 256 is the point count that
 * fills one row of the narrowest supported atlas (2048 texels / 8 slices), so a
 * snapped capacity never leaves a partial row there. It is deliberately NOT
 * derived from the live atlas plan: capacity feeds the plan, so deriving it back
 * from the plan would be circular.
 */
const CAPACITY_GRANULARITY = 256;

/**
 * The context attributes are fixed by the first `getContext` call, so every caller passes these.
 * No MSAA: points go to a single-sample float FBO with shader-side edge AA, and the canvas only
 * receives the full-screen gamma quad.
 */
const CONTEXT_OPTIONS: WebGLContextAttributes = {
  antialias: false,
  preserveDrawingBuffer: true,
  premultipliedAlpha: false,
  alpha: true,
  powerPreference: 'high-performance',
};

/** Both programs the first draw needs, compiling but not yet read back. */
interface PendingPrograms {
  gl: WebGL2RenderingContext;
  point: PendingProgram | null;
  gamma: PendingProgram | null;
}

/** What a render asks `populateBuffers` to stage. */
interface StageRequest {
  /** The positions changed: re-sort, whatever the sampled depths say. */
  positions: boolean;
  /** The styles changed. Only counted: a stage that does not re-sort restyles. */
  styles: boolean;
  /** Glide from where the points are drawn (see `morphNextPositionChange`). */
  glide: boolean;
}

/**
 * How a stage writes the points: re-sorted into a new paint order, restyled in the
 * old one, or moved in the old one (new positions for the same slots, styles as staged).
 */
type StagePlan = 'resort' | 'restyle' | 'reposition';

/** What the scatter plot hands its renderer. */
interface WebGLRendererOptions {
  getScales: () => ScalePair | null;
  getTransform: () => d3.ZoomTransform;
  getConfig: () => ScatterplotConfig;
  /**
   * What the live view stages. With marks (`getPointMarks`) it styles every
   * point as if none were marked.
   */
  style: WebGLStyleGetters;
  /**
   * The pass an export stages through, marks included: `style`'s unless the live view
   * marks points on the GPU.
   */
  createExportStylePass?: () => PointStylePass;
  /** White unless given. */
  getKnockoutColor?: () => readonly [number, number, number];
  /** The grey Other points are staged with, which keys the contours' tail slot. `NEUTRAL_VALUE_COLOR` unless given. */
  getNeutralColor?: () => string;
  onContextLost?: () => void;
  onDegraded?: (detail: RendererDegradedDetail) => void;
}

// ============================================================================
// WebGL2 Renderer Implementation
// ============================================================================

export class WebGLRenderer {
  private gl: WebGL2RenderingContext | null = null;
  /** Programs started by {@link prewarm} (or the first `ensureGL`) and not yet read back. */
  private pendingPrograms: PendingPrograms | null = null;

  // Owned GPU handles (programs, VAO, buffers, quad, label texture, framebuffer).
  // Resource inventory (create/validate/delete/reset) lives in GLResources; the
  // dirty-flag/signature/cache state below stays on the class.
  private resources = new GLResources();

  // Shader location maps (resolved from the live programs; not GPU-owned handles,
  // so they are NOT part of the GLResources inventory).
  private pointAttribLocations: PointAttribLocations | null = null;
  private pointUniformLocations: PointUniformLocations | null = null;
  private gammaCorrectionUniformLocations: {
    linearTexture: WebGLUniformLocation | null;
    gamma: WebGLUniformLocation | null;
    position: number;
  } | null = null;

  private gamma = DEFAULT_GAMMA;

  // CPU arrays: what the staging passes write and the buffers upload.
  private stageArrays: StagePointArrays = createStageArrays(0, MAX_LABELS, null);

  // State
  private capacity = 0;
  private labelTextureInitialized = false;

  /**
   * `gl.MAX_TEXTURE_SIZE`, read once per context. Defaults to the WebGL2
   * specification floor so a renderer that has not yet acquired a context (or
   * whose driver returns nonsense) plans conservatively rather than unbounded.
   */
  private maxTextureSize = MIN_MAX_TEXTURE_SIZE;
  /**
   * The currently allocated atlas: its geometry and the texels backing it, or
   * null when none is allocated.
   *
   * One field rather than two, because the plan and its backing array are only
   * ever meaningful together — a live plan with no texels stages nothing while
   * the shader keeps sampling. {@link syncLabelAtlas} is the sole writer.
   */
  private atlas: { plan: LabelAtlasPlan; texels: Uint8Array } | null = null;
  /** Latched after an allocation failure, so we do not retry it every populate. */
  private labelAtlasDisabled = false;
  private densityDisabled = false;
  private contourPalette: SlotPalette | null = null;
  /**
   * Bumped by `drawnStateChanged`, which every writer of the position buffer and
   * of the colours and order points draw with calls, so it keys the density
   * fields built from them.
   */
  private bufferGeneration = 0;
  /** The per-record style table the staged points draw through, if the last stage kept one. */
  private readonly recordTable = new RecordStyleTable();
  private categoryStylesDirty = false;
  /**
   * Set when a colour-only restage left slots whose paint depth moved in their
   * old order. A restyle must not keep that order: the next style update's
   * re-sort decision is staging's to make.
   */
  private stagedOrderStale = false;
  /** The marks the GPU draws over the staged points (see `PointMarks`), or null. */
  private marks: PointMarks | null = null;
  private readonly markTexture = new MarkTexture();
  /**
   * The multi-label answer this render pass is staging against, refreshed once
   * per `render()` from {@link WebGLStyleGetters.isMultilabel}. Single source of
   * truth for the RENDER pass: `syncLabelAtlas` allocates against it, and a
   * change from the previous pass forces a re-stage. Seeded `false`, which the
   * first render corrects before anything reads it.
   *
   * `exportLabelStride` deliberately asks the getters afresh instead — an export
   * runs outside a render pass, where this latch is the staler of the two.
   */
  private labelAtlasActive = false;
  /** Degradation reasons already reported, so each is surfaced at most once. */
  private readonly degradeReported = new Set<RendererDegradedReason>();

  private currentPointCount = 0;
  private visibleCount = 0;
  private positionsDirty = true;
  private stylesDirty = true;
  // Depth-order dirtiness is tracked separately from positionsDirty so callers
  // can signal "re-sort by depth on next render" without lying about positions.
  // Cleared by planStage, which re-sorts on it.
  private depthOrderDirty = false;
  private buffersInitialized = false;

  // Store last rendered data for off-screen export rendering
  private lastRenderedData: PlotData | null = null;

  // Positions are staged in CSS pixels, through the scales of the pass that
  // staged them. New scales move every point, but while only their ranges
  // changed (a resize) `positionRescale` moves them on the GPU, folded into
  // u_transform, instead of a re-stage: a full style pass and depth sort,
  // ~500 ms at 573K points.
  private stagedScales: ScaleSnapshot | null = null;
  private positionRescale: Rescale = IDENTITY_RESCALE;

  // Reusable index-sort scratch (avoids per-render object staging + a retained mapped array).
  // `sortOrder[0..currentPointCount)` holds slot indices in far->near draw order; it indexes
  // into `sortedDataRef` (the PlotData from the last full rebuild). `passScratch` holds what
  // a style pass resolves per slot (opacity, depth, style record), indexed by ORIGINAL slot.
  private sortOrder = new Uint32Array(0);
  /** Each staged slot's paint depth when it was sorted, by slot. CPU only. */
  private stagedDepths = new Float32Array(0);
  /**
   * The `STAGED_*` bits of the staged arrays that differ from their buffers,
   * cleared by the upload. Staging writes only what changed, so it says what to upload.
   */
  private stagedChanges = 0;
  private passScratch = createPassScratch(0);
  private sortedDataRef: PlotData | null = null;

  // The one point the sampled style reads reuse; see `pointAt`.
  private readonly scratchPoint: PlotDataPoint = { id: '', x: 0, y: 0, originalIndex: 0 };

  // Selection-aware two-pass rendering
  private selectionActive = false;
  private selectedStartIndex = 0;

  // Projection glide (see position-glide.ts).
  private readonly glide = new PositionGlide();

  // Caching
  private lastDataSignature: string | null = null;
  private lastStyleSignature: string | null = null;

  // Bytes pushed to the GPU since construction; see uploadedBytesTotal.
  private uploadedBytes = 0;

  // Config
  private dpr = window.devicePixelRatio || 1;
  private gammaPipelineAvailable = true;
  private warnedGammaFallback = false;
  /** The float extension this context lacks, which is why the gamma pipeline never ran. */
  private missingFloatExtension: string | null = null;

  // Context-loss lifecycle (listener + idempotent "lost" flag) lives in the
  // controller; `markContextLost`/`isContextLost` delegate to it.
  private readonly lossController: ContextLossController;

  // Off-screen export subsystem. Stateless apart from the ephemeral context it
  // creates per `renderToCanvas` call; the facade passes in the live data,
  // config, style getters, transform, gamma, and selection state.
  private readonly exportRenderer = new ExportRenderer();

  private readonly getScales: () => ScalePair | null;
  private readonly getTransform: () => d3.ZoomTransform;
  private readonly getConfig: () => ScatterplotConfig;
  private readonly style: WebGLStyleGetters;
  private readonly exportStyle: Pick<WebGLStyleGetters, 'createStylePass'>;
  private readonly getKnockoutColor: () => readonly [number, number, number];
  private readonly getNeutralColor: () => string;
  private readonly onContextLost?: () => void;
  private readonly onDegraded?: (detail: RendererDegradedDetail) => void;

  constructor(
    private canvas: HTMLCanvasElement,
    options: WebGLRendererOptions,
  ) {
    this.getScales = options.getScales;
    this.getTransform = options.getTransform;
    this.getConfig = options.getConfig;
    this.style = options.style;
    this.exportStyle = options.createExportStylePass
      ? { createStylePass: options.createExportStylePass }
      : options.style;
    this.getKnockoutColor = options.getKnockoutColor ?? (() => [1, 1, 1]);
    this.getNeutralColor = options.getNeutralColor ?? (() => NEUTRAL_VALUE_COLOR);
    this.onContextLost = options.onContextLost;
    this.onDegraded = options.onDegraded;
    this.lossController = new ContextLossController(this.canvas, () => {
      this.resetRendererState();
      this.onContextLost?.();
    });
  }

  destroy() {
    this.lossController.destroy();
    this.dispose();
  }

  // ============================================================================
  // Public API
  // ============================================================================

  setSelectionActive(active: boolean) {
    this.selectionActive = active;
  }

  invalidateStyleCache() {
    this.stylesDirty = true;
  }

  /**
   * The style of whole categories changed (legend hide, show, colour or shape)
   * and nothing per point did. The next render rewrites the per-record table
   * when the staged points draw through one, and re-stages them otherwise.
   */
  invalidateCategoryStyles() {
    this.categoryStylesDirty = true;
  }

  /**
   * Points the last completed stage drew. Zero before the first stage, and for
   * data past the drawable limit (see `populateBuffers`). The perf harness checks
   * it against the points loaded, so a run reports any it drew short.
   */
  get drawnPointCount(): number {
    return this.currentPointCount;
  }

  get visiblePointCount(): number {
    return this.visibleCount;
  }

  /**
   * Monotonic total of bytes pushed to the GPU — every buffer upload and every
   * atlas upload — since this renderer was constructed.
   *
   * This is the deterministic instrument behind the #456 regression gate: a
   * camera move must upload zero bytes. Unlike a wall-clock threshold it is
   * machine-independent, and unlike a cache-hit counter it cannot be satisfied
   * by a memo that still re-materialises on a miss.
   */
  get uploadedBytesTotal(): number {
    return this.uploadedBytes;
  }

  /**
   * Whether `getPointMarks` can be drawn: the mark texture holds a texel per
   * point of the capacity (see `maxMarkedPoints`), and the device did not
   * refuse it. Otherwise the live view stages the marks with every other
   * style. Known once the capacity is planned, before anything is staged.
   */
  get canDrawMarks(): boolean {
    return this.markTexture.fits(this.capacity, this.maxTextureSize);
  }

  /**
   * `readPixels` cannot return until the commands ahead of it have executed,
   * which makes it the portable WebGL way to wait for the GPU.
   */
  syncGpu(): void {
    const gl = this.gl;
    if (!gl || this.isContextLost()) return;
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.syncScratch);
  }

  private readonly syncScratch = new Uint8Array(4);

  invalidatePositionCache() {
    this.positionsDirty = true;
  }

  /**
   * Glide the points from where they are drawn to the positions the next render
   * stages, instead of jumping there. Meant for a change that keeps every point
   * in its slot (a projection or plane switch); dropped when that render stages
   * no positions or the point count changes.
   */
  morphNextPositionChange() {
    this.glide.request();
  }

  /** Drop a glide request, and end a glide, so the next frame draws the staged positions. */
  cancelMorph() {
    if (this.glide.cancel()) this.glideEnded();
  }

  /** True while the points glide; the host keeps rendering frames until it is false. */
  get isMorphing(): boolean {
    return this.glide.active;
  }

  /**
   * Force a depth-order re-sort on the next render without invalidating the
   * position cache. Use when only the depth mapping changes (e.g. z-order
   * remap) and coordinates are unchanged.
   *
   * Why this exists: the renderer uses painter's algorithm — points are sorted
   * once by depth, then position/style buffers are written in sorted order. A
   * pure depth change (same points, same coords, new depth values) can miss the
   * sample-based depth-changed detection, which reads only the first 100 staged
   * slots. Without an explicit signal, the renderer can keep the stale sort. This
   * API is that signal.
   */
  invalidateDepthOrder() {
    this.depthOrderDirty = true;
  }

  /**
   * Release references to PlotData so GC can reclaim old data
   * before a new dataset is allocated. Call before processing a new dataset.
   */
  releaseDataReferences() {
    this.lastRenderedData = null;
    this.sortedDataRef = null;
  }

  pointScale(): number {
    const config = this.getConfig();
    return computePointScale(
      this.getTransform().k,
      config.width ?? DEFAULT_VIEWPORT_WIDTH,
      config.height ?? DEFAULT_VIEWPORT_HEIGHT,
    );
  }

  resize(width: number, height: number) {
    if (this.isContextLost()) return;
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    const physicalWidth = Math.max(1, Math.floor(width * dpr));
    const physicalHeight = Math.max(1, Math.floor(height * dpr));

    if (this.canvas.width !== physicalWidth || this.canvas.height !== physicalHeight) {
      this.canvas.width = physicalWidth;
      this.canvas.height = physicalHeight;
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
      this.gl?.viewport(0, 0, physicalWidth, physicalHeight);

      // Resize linear framebuffer
      if (this.gl && this.gammaPipelineAvailable) {
        const success = this.resizeLinearFramebuffer(physicalWidth, physicalHeight);
        if (!success) {
          this.handleGammaFallback('resize');
        }
      }
    }
  }

  private resizeLinearFramebuffer(width: number, height: number): boolean {
    if (!this.gl) return false;
    const gl = this.gl;

    // Reuse existing framebuffer if dimensions match
    if (this.resources.linearFramebuffer) {
      if (
        this.resources.linearFramebuffer.width === width &&
        this.resources.linearFramebuffer.height === height
      ) {
        return true;
      }
      // Clean up old framebuffer
      destroyFramebuffer(gl, this.resources.linearFramebuffer);
      this.resources.linearFramebuffer = null;
    }

    const fb = createLinearFramebuffer(gl, width, height);
    if (!fb) {
      console.error('Linear framebuffer not complete');
      return false;
    }
    this.resources.linearFramebuffer = fb;
    return true;
  }

  private ensureDensityResources(): DensityResources | null {
    const gl = this.gl;
    if (!gl || this.densityDisabled) return null;
    if (!this.resources.density) {
      if (!this.resources.quadBuffer || !this.pointAttribLocations) return null;

      this.resources.density = createDensityResources(gl, this.resources.quadBuffer, {
        dataPosition: this.pointAttribLocations.dataPosition,
        prevPosition: this.pointAttribLocations.prevPosition,
        color: this.pointAttribLocations.color,
        record: this.pointAttribLocations.record,
      });
      if (!this.resources.density) {
        this.disableDensity('density shaders failed to compile');
        return null;
      }
    }
    if (!resizeDensityTargets(gl, this.resources.density, this.canvas.width, this.canvas.height)) {
      this.disableDensity('density target incomplete');
      return null;
    }
    return this.resources.density;
  }

  private disableDensity(reason: string) {
    this.densityDisabled = true;
    console.warn(`WebGLRenderer: density layer disabled (${reason}).`);
    if (this.gl) this.resources.destroyDensity(this.gl);
    this.resources.density = null;
    this.reportDensityUnavailable(reason);
  }

  /**
   * Contours were asked for but cannot draw on this context. Without this the
   * Contours menu reads as on while the plot never changes. It waits for points,
   * so a `?density=on` link does not toast over the loading screen.
   */
  private reportDensityUnavailable(cause: string) {
    if ((this.getConfig().densityLayer ?? DENSITY_DEFAULT) === 'off') return;
    if (this.currentPointCount === 0) return;
    this.reportDegraded('density-unavailable', cause);
  }

  private handleGammaFallback(reason?: string) {
    if (!this.gammaPipelineAvailable) return;

    this.gammaPipelineAvailable = false;

    if (!this.warnedGammaFallback) {
      const suffix = reason ? ` (${reason})` : '';
      console.warn(`WebGLRenderer: falling back to direct rendering${suffix}.`);
      this.warnedGammaFallback = true;
      // A silent switch from linear-light to sRGB blending is a larger visible
      // change than a marker-fidelity reduction, and it fires on the same
      // constrained devices — so it goes to the user, not only the console.
      this.reportDegraded('gamma-pipeline-unavailable', reason);
    }

    const gl = this.gl;
    if (!gl) {
      this.cleanupGammaResources();
      return;
    }

    if (this.resources.gammaCorrectionProgram) {
      gl.deleteProgram(this.resources.gammaCorrectionProgram);
      this.resources.gammaCorrectionProgram = null;
    }

    if (this.resources.linearFramebuffer) {
      destroyFramebuffer(gl, this.resources.linearFramebuffer);
      this.resources.linearFramebuffer = null;
    }

    this.resources.destroyDensity(gl);

    this.gammaCorrectionUniformLocations = null;
  }

  private cleanupGammaResources() {
    this.resources.gammaCorrectionProgram = null;
    this.gammaCorrectionUniformLocations = null;
    this.resources.linearFramebuffer = null;
    this.resources.density = null;
  }

  private shouldUseGammaPipeline(): boolean {
    return (
      this.gammaPipelineAvailable &&
      !!this.resources.linearFramebuffer &&
      !!this.resources.gammaCorrectionProgram &&
      !!this.gammaCorrectionUniformLocations
    );
  }

  private getEffectiveGamma(): number {
    return this.shouldUseGammaPipeline() ? this.gamma : 1.0;
  }

  clear() {
    // Before the first draw the plot clears an empty canvas on every size change. That needs a
    // context but no program, so a prewarmed renderer clears on its prewarm context and leaves
    // the programs compiling: reading their status here would block on the compile a frame after
    // it started. The first `render()` with points finishes them.
    const gl = this.pendingPrograms?.gl ?? this.ensureGL();
    if (!gl) return;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.currentPointCount = 0;
    this.visibleCount = 0;
  }

  render(pd: PlotData) {
    if (perfCounters) perfCounters.render++;
    const morphRequested = this.glide.takeRequest();
    // Store PlotData for potential off-screen export rendering
    this.lastRenderedData = pd;

    // The zoom handler also renders the still-empty plot at startup. With nothing to draw and the
    // programs still compiling that is a clear, not a reason to wait for them.
    if (pd.length === 0 && this.pendingPrograms) {
      this.clear();
      return;
    }

    const gl = this.ensureGL();
    const scales = this.getScales();
    if (!gl || !scales || this.isContextLost()) return;

    const config = this.getConfig();
    const width = config.width ?? DEFAULT_VIEWPORT_WIDTH;
    const height = config.height ?? DEFAULT_VIEWPORT_HEIGHT;
    this.resize(width, height);

    const transform = this.getTransform();

    // A change in multi-label-ness is not observable in the style signature (it
    // samples four points' colours), but it changes what must be staged: the
    // atlas is allocated or released, and every point's slice count with it.
    // `_refreshSelectedAnnotationValues` nulls the style-getter cache without
    // calling invalidateStyleCache, so this cannot rely on that path alone.
    // Read ONCE per pass and latched into `labelAtlasActive`, which `syncLabelAtlas`
    // then allocates against — one answer per frame, so the gate and the re-stage
    // it triggers cannot disagree. See `isMultilabel` for the default's direction.
    const multilabel = this.isMultilabel();
    if (multilabel !== this.labelAtlasActive) {
      this.labelAtlasActive = multilabel;
      this.stylesDirty = true;
    }

    const dataSignature = this.computeDataSignature(pd);
    let styleSignature = this.computeStyleSignature(pd);

    const needsPositionUpdate =
      this.positionsDirty ||
      dataSignature !== this.lastDataSignature ||
      !this.rescaleStagedTo(scales);
    const needsStyleUpdate =
      this.stylesDirty || this.categoryStylesDirty || styleSignature !== this.lastStyleSignature;
    const needsDepthOrderUpdate = this.depthOrderDirty;

    if (needsPositionUpdate || needsStyleUpdate || needsDepthOrderUpdate) {
      // A category restyle explains the sampled points' new opacity and colour,
      // so the style signature may change without anything per point changing.
      const restyled =
        this.categoryStylesDirty &&
        !this.stylesDirty &&
        !needsPositionUpdate &&
        !needsDepthOrderUpdate &&
        this.restyleRecords(pd);
      if (!restyled) {
        const stageStart = perfCounters ? performance.now() : 0;
        const refused = this.markTexture.refused;
        this.populateBuffers(pd, scales, {
          positions: needsPositionUpdate,
          styles: needsStyleUpdate,
          glide: morphRequested,
        });
        // The device refused a new mark texture, or took one after refusing: the
        // marks were staged for the other, so stage them as the live view now does.
        // Without a glide: the first stage started any this render asked for.
        if (this.markTexture.refused !== refused) {
          this.populateBuffers(pd, scales, { positions: false, styles: true, glide: false });
          styleSignature = this.computeStyleSignature(pd);
        }
        if (perfCounters) perfCounters.restageMs += performance.now() - stageStart;
      }
      this.lastDataSignature = dataSignature;
      this.lastStyleSignature = styleSignature;
      this.positionsDirty = false;
      this.stylesDirty = false;
      this.categoryStylesDirty = false;
      // planStage clears depthOrderDirty, as it re-sorts on it.
    }
    // After staging, which lays out the draw order the marks are written in.
    const marks = this.style.getPointMarks?.(pd) ?? null;
    if (marks !== this.marks || this.markTexture.stale) this.applyMarks(marks);
    // Asked after staging, which may have laid the positions out afresh.
    this.positionRescale = this.rescaleStagedTo(scales) ?? IDENTITY_RESCALE;
    if (this.glide.advance()) this.glideEnded();

    // Render with gamma-correct pipeline
    this.renderWithGammaCorrection(this.cameraParams(transform));
    if (perfCounters) {
      perfCounters.drawn = this.drawnPointCount;
      if (this.glide.weight > 0) perfCounters.morphFrame++;
    }
  }

  /** Map from the staged positions to `scales`' pixels; null when there is none. */
  private rescaleStagedTo(scales: ScalePair): Rescale | null {
    return this.stagedScales && rescaleBetween(this.stagedScales, scales);
  }

  /** The frame's camera, built once for its point and density draws. */
  private cameraParams(transform: d3.ZoomTransform): CameraParams {
    return {
      width: this.canvas.width,
      height: this.canvas.height,
      transform: { x: transform.x, y: transform.y, k: transform.k },
      dpr: this.dpr,
      rescale: this.positionRescale,
      morph: this.glide.weight,
    };
  }

  /**
   * Render using gamma-correct pipeline:
   * 1. Render points to linear RGB framebuffer
   * 2. Apply gamma correction pass to convert to sRGB for display
   * Falls back to direct rendering if pipeline is unavailable.
   */
  private renderWithGammaCorrection(camera: CameraParams) {
    if (!this.gl) return;

    if (!this.shouldUseGammaPipeline()) {
      if (this.gammaPipelineAvailable) {
        this.handleGammaFallback('gamma pipeline unavailable during render');
      }
      // The density layer draws only in the linear-light pass.
      const missing = this.missingFloatExtension;
      this.reportDensityUnavailable(
        missing ? `${missing} missing` : 'linear-light pipeline unavailable',
      );
      this.renderDirect(camera);
      return;
    }

    const framebuffer = this.resources.linearFramebuffer;
    if (!framebuffer) {
      this.renderDirect(camera);
      return;
    }

    const gl = this.gl;

    const density = this.densityFrame(camera);
    if (density) {
      // The fields persist between frames, so a re-render that changes none of
      // their inputs (hover, tooltip) only composites them. A glide moves the
      // points every frame, so it re-accumulates them every frame.
      const key = densityFieldsKey(this.bufferGeneration, this.currentPointCount, camera);
      if (density.res.fieldsKey !== key) {
        this.recordTable.bind(gl);
        accumulateAndBlurDensity(gl, density, this.resources.pointVao, this.currentPointCount);
        density.res.fieldsKey = key;
      }
    }

    // Pass 1: Render to linear RGB framebuffer.
    bindAndClearTarget(gl, framebuffer.framebuffer, framebuffer.width, framebuffer.height);

    this.renderPoints(camera, density ? () => compositeDensity(gl, density) : undefined);

    // Pass 2: Gamma correction to canvas
    bindAndClearTarget(gl, null, this.canvas.width, this.canvas.height);

    this.renderGammaCorrection();
  }

  private densityFrame(camera: CameraParams): DensityFrame | null {
    const config = this.getConfig();
    // Missing means Off here too, as in reportDensityUnavailable and the menu.
    const mode = config.densityLayer ?? DENSITY_DEFAULT;
    if (mode === 'off') return null;

    if (this.densityDisabled || this.currentPointCount === 0) return null;

    const viewDimensionCss = Math.max(
      config.width ?? DEFAULT_VIEWPORT_WIDTH,
      config.height ?? DEFAULT_VIEWPORT_HEIGHT,
    );
    const alpha = densityFrameAlpha(
      this.visibleCount,
      camera.transform.k,
      viewDimensionCss,
      mode === 'on',
    );
    if (alpha <= 0) return null;

    // Points drawn through the record table have their staged alpha unhidden.
    // Drawn marked points come after every other point, as staging puts a selection.
    const marked = this.markTexture.range ? this.markTexture.staged : null;
    const count = this.currentPointCount;
    const { colors } = this.stageArrays;
    const { staged, ids } = this.recordTable;
    if (!this.contourPalette) {
      // Other's grey pools the colours past the cap, so it never gets a contour of its own.
      const neutralKey = neutralKeyOf(this.getNeutralColor());
      this.contourPalette = staged
        ? buildRecordSlotPalette(
            staged,
            this.gamma,
            marked ? markedFirstDrawn(staged, ids, colors, marked, count) : undefined,
            neutralKey,
          )
        : buildSlotPalette(colors, count, this.gamma, marked, neutralKey);
    }
    if (this.contourPalette.count === 0) return null;

    const res = this.ensureDensityResources();
    if (!res || !res.accum) return null;

    return {
      res,
      camera,
      alpha,
      palette: this.contourPalette,
      recordStyleOn: !!staged,
    };
  }

  private renderGammaCorrection() {
    if (
      !this.gl ||
      !this.resources.gammaCorrectionProgram ||
      !this.resources.linearFramebuffer ||
      !this.gammaCorrectionUniformLocations ||
      !this.resources.quadBuffer
    ) {
      return;
    }

    const gl = this.gl;
    gl.disable(gl.BLEND);

    drawGammaQuad(
      gl,
      this.resources.gammaCorrectionProgram,
      this.resources.linearFramebuffer.texture,
      this.gamma,
      this.resources.quadBuffer,
      this.gammaCorrectionUniformLocations,
    );
  }

  private renderDirect(camera: CameraParams) {
    if (!this.gl) return;
    const gl = this.gl;

    bindAndClearTarget(gl, null, this.canvas.width, this.canvas.height);

    this.renderPoints(camera);
  }

  private dispose() {
    this.discardPrograms(this.pendingPrograms);
    this.pendingPrograms = null;
    if (!this.gl) return;
    const gl = this.gl;

    this.resources.deleteAll(gl);
    this.recordTable.delete(gl);
    this.markTexture.delete(gl);

    this.gl = null;
  }

  // ============================================================================
  // Off-Screen Export Rendering (delegated to ExportRenderer)
  // ============================================================================

  /**
   * Render visualization at arbitrary dimensions to a new off-screen canvas.
   * Creates a temporary WebGL context, renders at requested size, returns 2D canvas.
   *
   * Thin delegate over {@link ExportRenderer.renderToCanvas}: the facade supplies
   * the last-rendered data, the live config + export style getters (which stage
   * the marks the live view draws on the GPU), and the live render state
   * (selection, transform, gamma) so the export equals the on-screen render
   * (incl. the two-pass selection blend).
   *
   * @param width Target width in CSS pixels (will be multiplied by DPR)
   * @param height Target height in CSS pixels
   * @param dpr Device pixel ratio to use (defaults to 1 for max resolution control)
   * @param resetView When true, ignore the live zoom/pan transform and render
   *   the default, fit-all view (identity transform) — what a double-click
   *   reset shows. The figure editor uses this so it never inherits a stale
   *   zoom. Defaults to false, preserving the current view for plain exports.
   * @returns 2D canvas containing the rendered frame
   */
  public renderToCanvas(
    width: number,
    height: number,
    dpr: number = 1,
    dataDomain?: { xMin: number; xMax: number; yMin: number; yMax: number },
    pointSizeReference?: { width: number; height: number },
    resetView: boolean = false,
    knockoutColor: readonly [number, number, number] = this.getKnockoutColor(),
  ): HTMLCanvasElement {
    return this.exportRenderer.renderToCanvas(
      this.lastRenderedData,
      this.getConfig(),
      this.exportStyle,
      {
        width,
        height,
        dpr,
        dataDomain,
        pointSizeReference,
        selectionActive: this.selectionActive,
        transform: resetView ? d3.zoomIdentity : this.getTransform(),
        gamma: this.gamma,
        knockoutColor,
        // See `exportLabelStride` for what the export inherits and why.
        labelStride: this.exportLabelStride(),
        deviceMaxTextureSize: this.maxTextureSize,
      },
    );
  }

  /**
   * The stride the export should inherit, or null for "no atlas at all".
   *
   * The WANT question is asked of the live style getters, not of `this.atlas`:
   * the export stages through those same getters, so its atlas decision has to
   * come from the same authority as its colours. `this.atlas` records only what
   * the last completed render staged, and nothing forces a render before an
   * export, so it is wrong in both directions. It is null while a multi-label
   * annotation is selected — before the first populate, on an empty render, in
   * the window between an annotation switch and the next frame — and reading it
   * there would export dominant colours for a multi-label view: a wrong picture,
   * presented as data. It is equally non-null in the mirror window, after a
   * switch to a single-label annotation, where inheriting its stride would build
   * and upload a capacity-sized atlas (~18 MB at 573K) of texels the shader never
   * samples, because every `labelCount` is 1.
   *
   * Only once the answer is yes does the live plan matter, and then it wins: the
   * export plans against its own context's limit but never at higher fidelity
   * than the screen, so a figure cannot show eight segments where the user saw
   * four. With no plan there is no such cap to respect, and the export is free to
   * plan at full fidelity against its own device.
   */
  private exportLabelStride(): number | null {
    if (this.labelAtlasDisabled || !this.isMultilabel()) return null;
    return this.atlas?.plan.stride ?? MAX_LABELS;
  }

  /**
   * The exact data→pixel scales a reset-view (non-inset) export render maps
   * points through at the given output physical pixel dimensions. Exposed so
   * the badge capture path can project badge positions through the SAME
   * function the exported dots use — re-deriving the margin/extent math
   * elsewhere drifts (#301/#302). Uses the same inputs `renderToCanvas` hands
   * to the export pipeline (last-rendered data + live config). Returns null
   * before the first render or when the data is empty.
   */
  public createExportScales(exportWidth: number, exportHeight: number): ScalePair | null {
    if (!this.lastRenderedData) return null;
    return ExportRenderer.createExportScales(
      this.getConfig(),
      this.lastRenderedData,
      exportWidth,
      exportHeight,
    );
  }

  /**
   * Where the data area of a reset-view export of the given size sits, as margins in export
   * pixels (the fitted rectangle's edges, from the last-rendered data). The publish modal inverts
   * inset source rects (canvas-norm) into data-coord viewports with it.
   */
  public getRenderInfo(
    exportWidth: number,
    exportHeight: number,
  ): { marginLeft: number; marginRight: number; marginTop: number; marginBottom: number } {
    return ExportRenderer.getRenderInfo(
      this.getConfig(),
      this.lastRenderedData,
      exportWidth,
      exportHeight,
    );
  }

  /**
   * Data extent of the most recently rendered points, or null when nothing
   * has been rendered yet. Used by the publish modal to translate inset
   * source rects (in normalized canvas coords) into data-coordinate viewports.
   */
  public getDataExtent(): DataDomain | null {
    return this.exportRenderer.getDataExtent(this.lastRenderedData);
  }

  // ============================================================================
  // WebGL Setup
  // ============================================================================

  private ensureGL(): WebGL2RenderingContext | null {
    if (this.lossController.isLost) return null;
    // Runs every frame, so it asks only what the browser answers on its own: the
    // `is*` handle queries each wait for the GPU process. Handles go stale only
    // when the context is lost. That latches the controller, and the owner then
    // rebuilds the renderer on a fresh canvas, so a restored context is never
    // drawn with the old handles.
    if (this.gl && this.gl.isContextLost && this.gl.isContextLost()) {
      this.markContextLost();
      return null;
    }
    if (
      this.gl &&
      this.resources.pointProgram &&
      this.pointAttribLocations &&
      this.pointUniformLocations
    ) {
      return this.gl;
    }

    const gl = this.canvas.getContext('webgl2', CONTEXT_OPTIONS);
    if (!gl) {
      console.error('WebGL2 not available');
      return null;
    }

    this.gl = gl;

    // Read the device's texture limit once per context, beside the extension
    // queries that already stall here. The label atlas is sized from point
    // capacity, so this is the only thing standing between a large dataset and
    // an over-size allocation the driver rejects without throwing.
    this.maxTextureSize = readMaxTextureSize(gl);

    // Enable extensions for float textures
    const colorBufferFloatExt = gl.getExtension('EXT_color_buffer_float');
    const floatBlendExt = gl.getExtension('EXT_float_blend');
    gl.getExtension('OES_texture_float_linear');

    this.gammaPipelineAvailable = !!colorBufferFloatExt && !!floatBlendExt;
    if (!this.gammaPipelineAvailable) {
      this.missingFloatExtension = colorBufferFloatExt
        ? 'EXT_float_blend'
        : 'EXT_color_buffer_float';
      this.handleGammaFallback('required extensions missing');
    }

    // Both programs compile at once (and, when prewarmed, already have); only now is the result read.
    const pending = this.takePendingPrograms(gl) ?? this.beginPrograms(gl);
    if (!this.initializePointShaders(gl, pending.point)) {
      if (pending.gamma) discardProgram(gl, pending.gamma);
      return null;
    }

    if (this.gammaPipelineAvailable) {
      if (!this.initializeGammaCorrectionShaders(gl, pending.gamma)) {
        this.handleGammaFallback('gamma shader init failed');
      }
    } else if (pending.gamma) {
      discardProgram(gl, pending.gamma);
    }

    this.resources.createAll(gl);
    this.recordTable.create(gl);
    this.markTexture.create(gl);
    this.labelTextureInitialized = false;

    this.createPointVAO();

    this.setupQuad();

    // We want overlapping points to remain visible, so we do NOT use the depth buffer to cull.
    // Z-order is preserved via painter's algorithm (CPU sorting) in populateBuffers().
    setPointBlendState(gl);

    if (
      this.gammaPipelineAvailable &&
      !this.resizeLinearFramebuffer(this.canvas.width, this.canvas.height)
    ) {
      this.handleGammaFallback('framebuffer incomplete');
    }

    return gl;
  }

  private isContextLost(): boolean {
    if (this.lossController.isLost) return true;
    const gl = this.gl;
    if (gl?.isContextLost && gl.isContextLost()) {
      this.markContextLost();
      return true;
    }
    return false;
  }

  private markContextLost() {
    // Idempotent: the controller fires the onLost callback (resetRendererState +
    // onContextLost) exactly once.
    this.lossController.markLost();
  }

  /**
   * Drop what the lost context owned, and the data staged for it. The loss
   * latches this renderer for good (the host builds a new one), so state only a
   * draw reads stays as it is. An export still reads the atlas fields (see
   * `exportLabelStride`).
   */
  private resetRendererState() {
    this.discardPrograms(this.pendingPrograms);
    this.pendingPrograms = null;
    this.gl = null;
    this.resources.reset();
    this.atlas = null;
    this.labelAtlasDisabled = false;
    this.sortedDataRef = null;
    // Drops its start positions, and `isMorphing` stops asking for frames.
    this.glide.end();
    this.recordTable.reset();
    this.markTexture.reset();
  }

  /**
   * Create the context and start compiling both programs without waiting for them, so the compile
   * overlaps whatever the page does before its first draw (loading data) instead of stalling it.
   * The first `render()` reads the results (`clear()` does not need them). Optional, idempotent,
   * and silent when WebGL2 is unavailable: `ensureGL` reports that when a draw is attempted.
   * A lost context latches the renderer, so it starts nothing after that.
   */
  prewarm(): void {
    if (this.lossController.isLost || this.gl || this.pendingPrograms) return;
    const gl = this.canvas.getContext('webgl2', CONTEXT_OPTIONS);
    if (!gl) return;
    this.pendingPrograms = this.beginPrograms(gl);
  }

  private beginPrograms(gl: WebGL2RenderingContext): PendingPrograms {
    // Without this the driver compiles on first use, so the overlap above would not exist.
    gl.getExtension('KHR_parallel_shader_compile');
    return {
      gl,
      point: beginProgramFromSources(gl, POINT_VERTEX_SHADER, POINT_FRAGMENT_SHADER),
      gamma: beginProgramFromSources(gl, GAMMA_VERTEX_SHADER, GAMMA_FRAGMENT_SHADER),
    };
  }

  /** The prewarmed programs if they belong to `gl`; programs of any other context are dropped. */
  private takePendingPrograms(gl: WebGL2RenderingContext): PendingPrograms | null {
    const pending = this.pendingPrograms;
    this.pendingPrograms = null;
    if (!pending) return null;
    if (pending.gl === gl) return pending;
    this.discardPrograms(pending);
    return null;
  }

  private discardPrograms(pending: PendingPrograms | null): void {
    if (!pending) return;
    if (pending.point) discardProgram(pending.gl, pending.point);
    if (pending.gamma) discardProgram(pending.gl, pending.gamma);
  }

  private initializePointShaders(
    gl: WebGL2RenderingContext,
    pending: PendingProgram | null,
  ): boolean {
    this.resources.pointProgram = pending && finishProgram(gl, pending);
    if (!this.resources.pointProgram) return false;

    const { attribs, uniforms } = resolvePointLocations(gl, this.resources.pointProgram);
    this.pointAttribLocations = attribs;
    this.pointUniformLocations = uniforms;

    return true;
  }

  private initializeGammaCorrectionShaders(
    gl: WebGL2RenderingContext,
    pending: PendingProgram | null,
  ): boolean {
    this.resources.gammaCorrectionProgram = pending && finishProgram(gl, pending);
    if (!this.resources.gammaCorrectionProgram) return false;

    this.gammaCorrectionUniformLocations = {
      linearTexture: gl.getUniformLocation(
        this.resources.gammaCorrectionProgram,
        'u_linearTexture',
      ),
      gamma: gl.getUniformLocation(this.resources.gammaCorrectionProgram, 'u_gamma'),
      position: gl.getAttribLocation(this.resources.gammaCorrectionProgram, 'a_position'),
    };

    return true;
  }

  // ============================================================================
  // VAO Setup
  // ============================================================================

  private createPointVAO() {
    const gl = this.gl;
    if (!gl || !this.pointAttribLocations) return;

    this.resources.pointVao = gl.createVertexArray();
    gl.bindVertexArray(this.resources.pointVao);

    setupAttributes(
      gl,
      {
        dataPosition: this.resources.dataPositionBuffer,
        size: this.resources.sizeBuffer,
        color: this.resources.colorBuffer,
        labelCount: this.resources.labelCountBuffer,
        shape: this.resources.shapeBuffer,
        predicted: this.resources.predictedBuffer,
      },
      this.pointAttribLocations,
      { record: this.resources.recordBuffer, prevPosition: this.resources.prevPositionBuffer },
    );

    gl.bindVertexArray(null);
  }

  private setupQuad() {
    const gl = this.gl;
    if (!gl || !this.resources.quadBuffer) return;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.resources.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);
  }

  // ============================================================================
  // Rendering
  // ============================================================================

  private renderPoints(camera: CameraParams, afterBasePass?: () => void) {
    if (
      !this.gl ||
      this.currentPointCount === 0 ||
      !this.resources.pointProgram ||
      !this.pointUniformLocations
    ) {
      return;
    }

    const gl = this.gl;
    const marks = this.marks;

    bindPointDrawState(
      gl,
      this.resources.pointProgram,
      this.pointUniformLocations,
      this.resources.pointVao,
      this.resources.labelColorTexture,
      {
        ...camera,
        pointScale: this.pointScale(),
        gamma: this.getEffectiveGamma(),
        knockoutColor: this.getKnockoutColor(),
        // Null when no atlas is allocated, which makes the shader's pie branch
        // unreachable and every marker fall through to its dominant colour.
        labelAtlas: this.atlas?.plan ?? null,
        recordStyle: this.recordTable.texture,
        marks: marks && {
          texture: this.markTexture.texture,
          marked: marks.marked,
          unmarked: marks.unmarked,
        },
      },
    );

    const between = afterBasePass && {
      run: afterBasePass,
      program: this.resources.pointProgram,
      vao: this.resources.pointVao,
      labelTexture: this.resources.labelColorTexture,
    };
    if (marks) {
      drawMarkedPoints(
        gl,
        this.pointUniformLocations.markPass,
        this.currentPointCount,
        this.markTexture.range,
        between,
      );
    } else {
      drawPoints(
        gl,
        this.currentPointCount,
        this.selectionActive,
        this.selectedStartIndex,
        between,
      );
    }

    gl.bindVertexArray(null);
  }

  // ============================================================================
  // Buffer Management
  // ============================================================================

  private computeDataSignature(pd: PlotData): string {
    if (pd.length === 0) return 'empty';
    const len = pd.length;
    const s0 = 0;
    const s1 = Math.floor(len / 2);
    const s2 = len - 1;
    return (
      `${len}|${pd.xs[s0].toFixed(2)},${pd.ys[s0].toFixed(2)}` +
      `|${pd.xs[s1].toFixed(2)},${pd.ys[s1].toFixed(2)}` +
      `|${pd.xs[s2].toFixed(2)},${pd.ys[s2].toFixed(2)}`
    );
  }

  private computeStyleSignature(pd: PlotData): string {
    if (pd.length === 0) return 'empty';

    const len = pd.length;
    const indices = [0, Math.floor(len / 4), Math.floor(len / 2), len - 1];
    return indices
      .filter((i) => i < len)
      .map((i) => {
        const sp = this.pointAt(pd, i);
        // Include depth to avoid missing z-order-only updates when we render via painter's algorithm.
        return `${sp.id}:${this.style.getOpacity(sp).toFixed(2)}:${this.style
          .getDepth(sp)
          .toFixed(4)}:${this.style.getColors(sp)[0]}`;
      })
      .join('|');
  }

  /** Plan how to stage `pd` (see `planStage`), stage it that way, and upload what staging wrote. */
  private populateBuffers(pd: PlotData, scales: ScalePair, request: StageRequest) {
    const gl = this.gl;
    if (!gl) return;
    this.drawnStateChanged();
    if (perfCounters) {
      perfCounters.restage++;
      if (request.positions) perfCounters.restagePos++;
      if (request.styles) perfCounters.restageStyle++;
    }

    // Past the drawable limit, whatever part of the data could be drawn would
    // pass for all of it: draw none and say why. Nothing is allocated, so nothing
    // retries either, and the next dataset that fits stages as usual.
    if (pd.length > MAX_DRAWABLE_POINTS) {
      this.currentPointCount = 0;
      this.visibleCount = 0;
      this.sortedDataRef = null;
      this.reportDegraded(
        'point-limit-exceeded',
        `${formatCount(pd.length)} points, at most ${formatCount(MAX_DRAWABLE_POINTS)}`,
      );
      return;
    }

    const plan = this.planStage(pd, request);
    let glideMoved = false;
    if (plan === 'resort') glideMoved = this.resortPoints(pd, scales, request.glide);
    else if (plan === 'reposition') glideMoved = this.repositionPoints(pd, scales, request.glide);
    else this.restylePoints(pd);
    this.uploadStaged(gl, plan, glideMoved);
  }

  /**
   * Fit the staging arrays and the atlas to `pd`, then decide how to stage it:
   * re-sort it into a fresh paint order, restyle it in the staged one, or only
   * move it there.
   */
  private planStage(pd: PlotData, request: StageRequest): StagePlan {
    // Grow to fit, and release a footprint that has become absurd for the data on
    // screen. Grow-only capacity would hold a 2M load's footprint through the 5K
    // demo opened after it, for the rest of the session. The planner owns both
    // rules, so reallocating is simply "the plan changed".
    const plannedCapacity = this.planCapacity(pd.length);
    const resized = plannedCapacity !== this.capacity;
    if (resized) this.resizeCapacity(plannedCapacity);

    // Plan/allocate the atlas for the current capacity before anything stages into
    // it — staging reads its stride and its backing array through
    // `this.stageArrays`.
    this.syncLabelAtlas();

    // With depth testing disabled (to ensure overlaps are drawn), we preserve z-order using
    // the painter's algorithm: draw far -> near. A re-sort reorders the slots, so it stages
    // positions and styles alike to keep all parallel buffers aligned. Callers stage only on a
    // change, so a call that does not re-sort changed colors only (not depths): it restyles in
    // the staged order, skipping the re-sort and the position upload.
    // A dirty depth order means the caller changed the depth mapping — re-sort regardless of
    // the sample-based check (which can't reliably detect category-level swaps).
    const depthOrderDirty = this.depthOrderDirty;
    this.depthOrderDirty = false;
    if (resized || depthOrderDirty) return 'resort';
    // Paint depth reads no coordinate, so new positions for the same slots keep the
    // paint order and every staged style (a projection or plane switch).
    if (request.positions) {
      return !request.styles && this.slotsUnchanged(pd) ? 'reposition' : 'resort';
    }

    // A restyle rewrites the slots staged from `sortedDataRef` in their paint order, so
    // sample those (color-only update optimization): a moved depth needs a re-sort.
    const src = this.sortedDataRef;
    if (!src) return 'resort';
    return this.stagedDepthsMoved(src) ? 'resort' : 'restyle';
  }

  /**
   * Stage every point of `pd` in paint order, through `scales`, and glide there
   * if `glide` asks it to or a glide is in flight. True when the glide's start
   * positions changed.
   *
   * Three passes over the points: resolve their styles, number their paint
   * depths, then write each slot where the paint order puts it (see
   * `gatherInPaintOrder`). Only what differs from what is staged is written and
   * uploaded: through the record table, the positions when the order or the
   * scales moved them, the record ids, and the alpha and EAT flag if they moved.
   */
  private resortPoints(pd: PlotData, scales: ScalePair, glide: boolean): boolean {
    this.visibleCount = 0;
    const count = pd.length;
    // The re-sort below permutes every buffer, so a glide crosses it by slot: a
    // new one starts where the points are drawn, and one in flight keeps its
    // start and its clock. Read from the staged copies, never from `pd`, whose
    // coordinates a projection switch may already have overwritten.
    const glideStart =
      this.buffersInitialized && count === this.currentPointCount
        ? this.glide.capture(
            glide,
            this.stageArrays.dataPositions,
            this.positionRescale,
            this.sortOrder,
            count,
          )
        : null;
    let phase = perfCounters ? performance.now() : 0;
    // Hidden points (opacity=0) are staged too, so sort order is preserved across
    // visibility toggles, enabling the fast color-only update path instead of a
    // full rebuild + re-sort. Shared with the export path, which stages the same
    // painter order and selection cut.
    const pass = this.style.createStylePass();
    const { packed, tally } = this.resolveStyles(pass, pd, count);
    phase = stagePhase('Resolve', phase);

    // Few distinct depths number into buckets the gather writes the order from;
    // past that the order is sorted first, and the gather writes in it.
    const { depth, sortScratch } = this.passScratch;
    const next = bucketDepthsDescending(depth, count, sortScratch);
    if (!next) sortIndicesWithoutBuckets(this.sortOrder, depth, count, sortScratch);
    this.stagedDepths.set(depth.subarray(0, count));
    phase = stagePhase('Sort', phase);

    const gathered = gatherInPaintOrder(
      this.stageArrays,
      this.passScratch,
      packed,
      this.sortOrder,
      count,
      {
        buckets: next && { ids: sortScratch, next },
        positions: { pd, scales },
        selectionActive: this.selectionActive,
        tally,
      },
    );
    this.stagedChanges |= gathered.changed;
    this.selectedStartIndex = gathered.selectedStartIndex;
    this.visibleCount = gathered.visibleCount;
    if (this.recordTable.keep(pass, tally, packed, this.stageArrays, count)) {
      this.stagedChanges |= STAGED_COLORS | STAGED_FORMS;
    }
    stagePhase('Gather', phase);

    const glideMoved = this.glide.afterResort(glideStart, glide, this.sortOrder, count);

    // Cache the PlotData reference so a restyle can index it via sortOrder.
    this.sortedDataRef = pd;
    this.stagedOrderStale = false;
    this.currentPointCount = count;
    // Staged through these scales, so drawn as they are: a glide carried by the
    // second stage a render may run (see render()) reads this.
    this.stagedScales = snapshotScales(scales);
    this.positionRescale = IDENTITY_RESCALE;
    return glideMoved;
  }

  /**
   * Resolve `pass` over the first `count` slots of `pd` into the pass scratch,
   * pack its records, and say whether the points draw through the record table,
   * with the tally staging fills for it.
   */
  private resolveStyles(pass: PointStylePass, pd: PlotData, count: number) {
    pass.resolve(pd, count, this.passScratch);
    const packed = packRecords(pass.records, this.stageArrays);
    const tally = this.recordTable.prepare(
      pass,
      this.stageArrays,
      this.labelAtlasActive,
      this.maxTextureSize,
    );
    return { packed, tally };
  }

  /**
   * Whether `pd` holds the points staged last, slot for slot, in a paint order
   * that is still current: then only their positions can differ.
   */
  private slotsUnchanged(pd: PlotData): boolean {
    const src = this.sortedDataRef;
    if (!src || !this.buffersInitialized || this.stagedOrderStale) return false;
    if (pd.length !== this.currentPointCount || src.length !== pd.length) return false;
    const a = pd.originalIndices;
    const b = src.originalIndices;
    if (a === b) return true;
    if (!a || !b) return false;
    for (let i = 0; i < pd.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /**
   * Stage `pd`'s positions in the paint order staged last, through `scales`, and
   * glide there as {@link resortPoints} does. Styles, depths, the selection cut
   * and the record table stay as staged. True when the glide's start positions
   * changed.
   */
  private repositionPoints(pd: PlotData, scales: ScalePair, glide: boolean): boolean {
    const count = this.currentPointCount;
    const { dataPositions } = this.stageArrays;
    const glideStart = this.glide.capture(
      glide,
      dataPositions,
      this.positionRescale,
      this.sortOrder,
      count,
    );
    stagePositions(dataPositions, this.sortOrder, pd, scales, count);
    this.stagedChanges |= STAGED_POSITIONS;
    const glideMoved = this.glide.afterResort(glideStart, glide, this.sortOrder, count);
    this.sortedDataRef = pd;
    this.stagedScales = snapshotScales(scales);
    this.positionRescale = IDENTITY_RESCALE;
    return glideMoved;
  }

  /**
   * Color-only update: no reordering needed, just update color/shape buffers.
   * Iterate via sortOrder into sortedDataRef to match the buffer order from the last
   * rebuild. Positions, depths and the selection cut are unchanged from that rebuild.
   */
  private restylePoints(pd: PlotData): void {
    this.visibleCount = 0;
    const src = this.sortedDataRef;
    if (!src) {
      this.currentPointCount = 0;
      return;
    }
    const count = Math.min(this.currentPointCount, pd.length);
    let phase = perfCounters ? performance.now() : 0;
    const pass = this.style.createStylePass();
    // The count that rebuild staged, so every slot sortOrder holds is resolved.
    const { packed, tally } = this.resolveStyles(pass, src, src.length);
    phase = stagePhase('Resolve', phase);
    const gathered = gatherInPaintOrder(
      this.stageArrays,
      this.passScratch,
      packed,
      this.sortOrder,
      count,
      { buckets: null, positions: null, selectionActive: false, tally },
    );
    this.stagedChanges |= gathered.changed;
    this.visibleCount = gathered.visibleCount;
    this.stagedOrderStale = this.orderOutOfDate(count);
    if (this.recordTable.keep(pass, tally, packed, this.stageArrays, count)) {
      this.stagedChanges |= STAGED_COLORS | STAGED_FORMS;
    }
    this.currentPointCount = count;
    stagePhase('Gather', phase);
  }

  /**
   * Upload what staging wrote: the positions after a re-sort, and every style
   * array, the record table and the atlas after either. The first upload of a
   * capacity allocates the buffers and the mark texture.
   */
  private uploadStaged(gl: WebGL2RenderingContext, plan: StagePlan, glideMoved: boolean) {
    const count = this.currentPointCount;
    // `updateBuffer` takes the allocating bufferData branch while this is false.
    // Captured before the uploads, which set it.
    const allocating = !this.buffersInitialized;
    // The GL error flag is sticky and context-wide, so it has to start clean for
    // the check after the uploads to mean "these uploads failed" rather than
    // "something failed at some point in this context's life".
    if (allocating) drainGlErrors(gl);

    gl.bindVertexArray(this.resources.pointVao);
    const phase = perfCounters ? performance.now() : 0;

    const { dataPositions, sizes, colors, labelCounts, shapes, predicted } = this.stageArrays;
    if (plan === 'reposition') {
      // Only the positions moved: every other buffer, and the table, hold as uploaded.
      this.updateBuffer(gl, this.resources.dataPositionBuffer, dataPositions, count * 2);
      this.stagedChanges &= ~STAGED_POSITIONS;
      if (glideMoved) this.syncMorphAttribute(gl);
      stagePhase('Upload', phase);
      return;
    }
    if (glideMoved) this.syncMorphAttribute(gl);

    // Before the styles: if the table cannot be uploaded, they take its styles back.
    const { bytes, dropped } = this.recordTable.upload(gl, this.stageArrays, count);
    this.uploadedBytes += bytes;
    if (dropped) this.stagedChanges |= STAGED_COLORS | STAGED_FORMS;
    // Staging wrote only what changed; the first upload of a capacity allocates every
    // buffer. Through a table the shaders read colour, size, shape and label count from
    // the record's texels, so staging leaves the per-point copies as they were.
    const changed = allocating ? ~0 : this.stagedChanges;
    if (changed & STAGED_POSITIONS) {
      this.updateBuffer(gl, this.resources.dataPositionBuffer, dataPositions, count * 2);
    }
    if (changed & STAGED_RECORDS) {
      this.updateBuffer(gl, this.resources.recordBuffer, this.recordTable.ids, count);
    }
    if (changed & STAGED_FORMS) {
      this.updateBuffer(gl, this.resources.sizeBuffer, sizes, count);
      this.updateBuffer(gl, this.resources.labelCountBuffer, labelCounts, count);
      this.updateBuffer(gl, this.resources.shapeBuffer, shapes, count);
    }
    if (changed & STAGED_COLORS) {
      this.updateBuffer(gl, this.resources.colorBuffer, colors, count * 4);
    }
    if (changed & STAGED_PREDICTED) {
      this.updateBuffer(gl, this.resources.predictedBuffer, predicted, count);
    }
    stagePhase('Upload', phase);

    // One error check per capacity change, on the allocating (bufferData) path
    // only — never on bufferSubData, so never per frame. It runs BEFORE any
    // texture call so a failed buffer allocation is neither masked by nor
    // misattributed to the atlas upload, and against a queue drained just above
    // so it cannot inherit an unrelated error. gl.isBuffer cannot see this: it
    // reports handle validity, not whether storage was allocated.
    if (allocating && gl.getError() !== gl.NO_ERROR) {
      this.reportDegraded('point-buffer-allocation-failed');
      // Give the atlas back so the retry has a chance. No second reason is
      // reported: the atlas allocation was never attempted, so claiming it ran
      // out of memory would be a fabricated second toast.
      this.disableLabelAtlas(null);
      // `disableLabelAtlas` only drops the CPU-side texels. This is what hands
      // the GPU storage back — the memory the retry actually needs — by
      // replacing a previously allocated atlas with the 1x1 placeholder. It has
      // to happen here, because every later populate takes this same early
      // return (`buffersInitialized` stays false) and never reaches the upload.
      this.uploadLabelAtlas(gl);
      gl.bindVertexArray(null);
      // buffersInitialized stays false: the retry must reallocate with
      // bufferData, because bufferSubData against a zero-sized store is
      // INVALID_VALUE forever.
      return;
    }

    this.stagedChanges = 0;
    if (allocating) this.markTexture.allocate(gl, this.capacity, this.maxTextureSize);
    this.uploadLabelAtlas(gl);

    gl.bindVertexArray(null);
    this.buffersInitialized = true;
  }

  /**
   * Upload the glide's start positions and switch their attribute on, or, with
   * no glide, switch it off and hand its storage back. Expects the point VAO bound.
   */
  private syncMorphAttribute(gl: WebGL2RenderingContext) {
    if (!this.pointAttribLocations) return;
    const location = this.pointAttribLocations.prevPosition;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.resources.prevPositionBuffer);
    const from = this.glide.from;
    if (from) {
      this.uploadedBytes += from.byteLength;
      gl.bufferData(gl.ARRAY_BUFFER, from, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(location);
    } else {
      gl.disableVertexAttribArray(location);
      gl.bufferData(gl.ARRAY_BUFFER, 0, gl.STATIC_DRAW);
    }
  }

  /** Switch the glide's attribute off once the glide ended. */
  private glideEnded() {
    const gl = this.gl;
    if (!gl) return;
    gl.bindVertexArray(this.resources.pointVao);
    this.syncMorphAttribute(gl);
    gl.bindVertexArray(null);
  }

  /**
   * Rewrite the per-record table for the current category styles, leaving every
   * staged buffer as it is. False when the staged points cannot be restyled that
   * way (see `RecordStyleTable.restyle`); the caller then re-stages them.
   */
  private restyleRecords(pd: PlotData): boolean {
    const gl = this.gl;
    if (!this.recordTable.staged || !gl || pd !== this.sortedDataRef) return false;
    // A style update re-sorts when it samples moved depths. Only a re-sort fixes
    // an order that is already out of date, and staging decides when to re-sort.
    if (this.stagedOrderStale || this.stagedDepthsMoved(pd)) return false;
    const bytes = this.recordTable.restyle(gl, this.style.createStylePass(), this.stageArrays);
    if (!bytes) return false;
    this.uploadedBytes += bytes;
    this.visibleCount = shownSlotCount(this.recordTable.staged);
    this.drawnStateChanged();
    return true;
  }

  /**
   * The points drawn, their colours or their draw order changed: rebuild what is
   * built from them, the density fields and the contour palette, and re-apply
   * the marks.
   */
  private drawnStateChanged(): void {
    this.bufferGeneration++;
    this.contourPalette = null;
    this.markTexture.stale = true;
  }

  /** Write `marks` over the staged points and upload them; see `MarkTexture.apply`. */
  private applyMarks(marks: PointMarks | null) {
    this.marks = marks;
    // The contour palette ranks colours by draw position, which marks change.
    // Applying them clears the staleness this sets.
    this.drawnStateChanged();
    this.uploadedBytes += this.markTexture.apply(this.gl, marks, {
      order: this.sortOrder,
      count: this.currentPointCount,
      colors: this.stageArrays.colors,
      recordIds: this.recordTable.ids,
      hidden: this.recordTable.staged?.hidden,
    });
  }

  /**
   * After a colour-only restage of `count` slots: whether any slot's paint depth
   * is no longer the one it was sorted by. The restage resolved them all.
   */
  private orderOutOfDate(count: number): boolean {
    const { depth } = this.passScratch;
    const depths = this.stagedDepths;
    for (let k = 0; k < count; k++) {
      const slot = this.sortOrder[k];
      if (depth[slot] !== depths[slot]) return true;
    }
    return false;
  }

  /**
   * Whether the first staged slots no longer have the paint depth the style
   * getters give them: a per-point change nothing reported, which a restyle
   * would leave on screen.
   */
  private stagedDepthsMoved(pd: PlotData): boolean {
    const depths = this.stagedDepths;
    const n = Math.min(100, this.currentPointCount);
    for (let k = 0; k < n; k++) {
      const slot = this.sortOrder[k];
      const sp = this.pointAt(pd, slot);
      const opacity = this.style.getOpacity(sp);
      if (opacity === 0) continue;
      const depth = composePaintDepth(this.style.getDepth(sp), opacity, this.style.isPredicted(sp));
      if (Math.abs(depth - depths[slot]) > 1e-6) return true;
    }
    return false;
  }

  /** Slot `slot` of `pd` as the style getters see it, written into the scratch point. */
  private pointAt(pd: PlotData, slot: number): PlotDataPoint {
    const sp = this.scratchPoint;
    const origIdx = plotDataOriginalIndex(pd, slot);
    sp.id = pd.proteinIds[origIdx];
    sp.x = pd.xs[slot];
    sp.y = pd.ys[slot];
    sp.originalIndex = origIdx;
    return sp;
  }

  /**
   * Allocate or refresh the atlas texture.
   *
   * Storage is allocated once per plan and refreshed in place afterwards, so a
   * recolor does not reallocate. A rejected allocation is downgraded to the
   * placeholder here and now: the previous code recorded the texture as
   * initialised regardless, so every later `texSubImage2D` wrote into storage
   * that did not exist, permanently, with nothing in the console.
   *
   * The GL mechanics live in `label-atlas-texture.ts`, shared with the export
   * path so the two cannot drift on placeholder format or filter mode.
   */
  private uploadLabelAtlas(gl: WebGL2RenderingContext): void {
    const texture = this.resources.labelColorTexture;
    if (!texture) return;

    gl.bindTexture(gl.TEXTURE_2D, texture);
    const atlas = this.atlas;

    if (atlas && this.labelTextureInitialized) {
      // Only the rows the drawn points occupy, so the accounting reflects what
      // actually crossed the bus rather than the capacity-sized backing array.
      this.uploadedBytes += refreshLabelAtlas(gl, atlas.plan, atlas.texels, this.currentPointCount);
    } else if (atlas) {
      const error = allocateLabelAtlas(gl, atlas.plan, atlas.texels);
      if (error === gl.NO_ERROR) {
        this.uploadedBytes += atlas.plan.byteLength;
        this.labelTextureInitialized = true;
      } else {
        this.disableLabelAtlas(
          error === gl.OUT_OF_MEMORY
            ? 'label-atlas-out-of-memory'
            : 'label-atlas-allocation-failed',
        );
        uploadPlaceholderAtlas(gl);
        this.labelTextureInitialized = true;
      }
    } else if (!this.labelTextureInitialized) {
      uploadPlaceholderAtlas(gl);
      this.labelTextureInitialized = true;
    }

    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private updateBuffer(
    gl: WebGL2RenderingContext,
    buffer: WebGLBuffer | null,
    data: Float32Array,
    length: number,
  ) {
    if (!buffer) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    if (this.buffersInitialized) {
      const view = data.subarray(0, length);
      this.uploadedBytes += view.byteLength;
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
    } else {
      // Note this uploads the whole capacity-sized array, not just `length`.
      this.uploadedBytes += data.byteLength;
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    }
  }

  /**
   * Report a capability reduction to the host, at most once per reason per
   * renderer instance. A context loss gets a new instance, which reports afresh.
   */
  private reportDegraded(reason: RendererDegradedReason, detail?: string) {
    if (this.degradeReported.has(reason)) return;
    this.degradeReported.add(reason);
    this.onDegraded?.(
      createRendererDegradedDetail({
        reason,
        maxTextureSize: this.maxTextureSize,
        stride: this.atlas?.plan.stride ?? 0,
        pointCount: this.capacity,
        detail,
      }),
    );
  }

  /**
   * Release the atlas and stop trying to allocate one for this context.
   *
   * `reason` is null when the caller has already reported the real cause — the
   * atlas is collateral there, not the failure, and a second toast naming it
   * would describe something that never happened.
   */
  private disableLabelAtlas(reason: RendererDegradedReason | null) {
    this.labelAtlasDisabled = true;
    this.releaseLabelAtlas();
    if (reason) this.reportDegraded(reason);
  }

  /**
   * Hand the atlas back: drop the plan and its texels, and re-point the staging
   * view so staging writes no label texels.
   *
   * Clearing `labelTextureInitialized` is what carries the release to the GPU —
   * the next `uploadLabelAtlas` takes the placeholder branch, which is the call
   * that actually frees the texture storage. Both reasons to release (the device
   * refused one, the annotation does not need one) run the identical sequence, so
   * it lives here rather than being spelled out at each.
   */
  private releaseLabelAtlas(): void {
    this.atlas = null;
    this.labelTextureInitialized = false;
    this.stageIntoAtlas();
  }

  /** Point staging at the current atlas: its texels and stride, or none. */
  private stageIntoAtlas(): void {
    this.stageArrays = {
      ...this.stageArrays,
      labelColorData: this.atlas?.texels ?? null,
      maxLabels: this.atlas?.plan.stride ?? MAX_LABELS,
      recordIds: null,
    };
  }

  /**
   * Bring the atlas into line with the current capacity, allocating, re-planning
   * or releasing as needed. Called once per populate, after any capacity change.
   *
   * Geometry is planned against `capacity` rather than the drawn count, like every
   * other staging array, so the colour-only fast path never has to re-plan.
   */
  private syncLabelAtlas(): void {
    // Already released by `disableLabelAtlas`, and it must stay that way.
    if (this.labelAtlasDisabled) return;
    // Nothing samples the atlas unless a point carries more than one colour, so
    // a single-label annotation pays 32 B/point — 42% of GPU residency — for a
    // feature it is not using. Release it, and allocate on the transition back.
    // Reads the value `render()` latched for this pass rather than re-asking the
    // getter, so the gate and the re-stage that follows it cannot disagree.
    // Guarded on `this.atlas`: without it every single-label frame would re-point
    // the staging view and re-upload the placeholder for a release already done.
    if (!this.labelAtlasActive) {
      if (this.atlas) this.releaseLabelAtlas();
      return;
    }
    // Nothing to cover yet. An empty render — no data loaded, or a viewport cull
    // that matched nothing — reaches here with capacity 0, and `planLabelAtlas`
    // rejects that as un-plannable. Latching the atlas off on it would kill pie
    // markers for the rest of the session and toast the user about a device that
    // "cannot hold a colour table for 0 points".
    if (this.capacity < 1) return;
    // Already sized for this capacity — the common case, including every
    // re-render. A plan that is merely *large enough* is not enough on its own:
    // capacity can shrink, and the atlas is the biggest capacity-sized resource
    // there is (64 MB of texels at a 2,000,000 plan, plus its GPU storage), so a
    // plan left far above the drawn count would be retained for the session while
    // the SoA arrays around it were released. Same hysteresis as the planner.
    if (
      this.atlas &&
      !shouldReplanCapacityResource(this.atlas.plan.pointCapacity, this.capacity, MIN_CAPACITY)
    )
      return;

    const plan = planLabelAtlas(this.capacity, this.maxTextureSize);
    if (!plan) {
      this.disableLabelAtlas('label-atlas-unsupported');
      return;
    }

    this.atlas = { plan, texels: new Uint8Array(plan.byteLength) };
    this.labelTextureInitialized = false;
    this.stageIntoAtlas();
    if (plan.stride < MAX_LABELS) this.reportDegraded('reduced-label-detail');
  }

  /**
   * Whether the selected annotation stores more than one value for some protein.
   *
   * Optional-called and defaulting to TRUE, in one place: the failure direction
   * matters. A consumer that omits the getter over-allocates, which wastes
   * memory; one that under-reports would silently lose pie segments. Only the
   * first is acceptable, and `WebGLStyleGetters` keeps TypeScript consumers
   * honest either way.
   */
  private isMultilabel(): boolean {
    return this.style.isMultilabel?.() ?? true;
  }

  /**
   * Plan within the device: the drawable limit, and a mark texel per point, so
   * growth across reloads never takes the marks off the GPU while the points
   * themselves would have fit (see `canDrawMarks`).
   */
  private planCapacity(minCapacity: number): number {
    return planRendererCapacity(
      minCapacity,
      this.capacity,
      MIN_CAPACITY,
      CAPACITY_GRANULARITY,
      Math.min(MAX_DRAWABLE_POINTS, maxMarkedPoints(this.maxTextureSize)),
    );
  }

  private resizeCapacity(nextCapacity: number) {
    this.capacity = nextCapacity;
    this.stageArrays = createStageArrays(
      nextCapacity,
      this.atlas?.plan.stride ?? MAX_LABELS,
      this.atlas?.texels ?? null,
    );
    this.recordTable.resize(nextCapacity);
    this.sortOrder = new Uint32Array(nextCapacity);
    this.stagedDepths = new Float32Array(nextCapacity);
    this.passScratch = createPassScratch(nextCapacity);
    // The atlas is NOT touched here: its geometry depends on the device texture
    // limit, so `syncLabelAtlas` owns it and decides on this same populate pass
    // whether the existing plan still fits — which, since capacity can now shrink
    // as well as grow, it sometimes does.

    this.buffersInitialized = false;
  }
}
