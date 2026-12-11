import { PressureChart, type Quality } from './chart';
import { Readout, type ReadoutState } from './readout';
import { generateSeries, indexToTimeLabel, type Series, timeAt } from '../data/series';
import type { DistrictConfig } from '../data/districts';
import { segmentNoForIndex } from '../data/districts';

export interface Landing {
  districtCode: string;
  index: number;
  value: number;
  clock: string;
  seconds: number;
  segmentNo: number;
}

export interface ReplayMetrics {
  mode: 'optimized' | 'legacy';
  dragging: boolean;
  index: number;
  quality: Quality;
  lastDrawMs: number;
  latencyCount: number;
  latencyP50: number;
  latencyP95: number;
  latencyMax: number;
  longTaskCount: number;
  longTaskMaxMs: number;
  staleDropped: number;
  appliedAsync: number;
  appliedFinal: number;
  requested: number;
}

const MIN_DRAW_GAP_MS = 4;
const LEGACY_CARD_DELAY_MS = 70;

export class ReplayController {
  private stage: HTMLElement;
  private chart: PressureChart;
  private readout: Readout;
  private series: Series;
  private cfg: DistrictConfig;
  readonly mode: 'optimized' | 'legacy';
  private seed: number;

  private dragging = false;
  private latestX = 0;
  private latestTs = 0;
  private rafId = 0;
  private lastDrawTs = 0;

  private latency: number[] = [];
  private longTaskCount = 0;
  private longTaskMaxMs = 0;
  private longTaskObserver: PerformanceObserver | null = null;
  private observingLongTasks = false;

  // legacy baseline state: delayed reading card that is never cancelled and
  // ignores fresh positions while pending; reproduces stale landing offset.
  private legacyTimer = 0;
  private legacyPending = false;
  private legacyPinnedIndex = 0;
  private legacyPinTs = 0;
  private legacyLanding: Landing | null = null;
  private hadLegacyLanding = false;
  private initialLanding: Landing | null = null;

  onLanding: ((landing: Landing) => void) | null = null;
  onReadout: ((state: ReadoutState) => void) | null = null;
  onRequest: ((index: number) => void) | null = null;

  constructor(stage: HTMLElement, cfg: DistrictConfig, seed: number, mode: 'optimized' | 'legacy') {
    this.stage = stage;
    this.cfg = cfg;
    this.mode = mode;
    this.seed = seed;
    this.series = generateSeries(cfg, seed);
    this.chart = new PressureChart(stage, this.series);
    this.readout = new Readout((s) => this.onReadout?.(s), 24);

    this.attach();
    this.installLongTaskObserver();
    this.readout.onRequest = (i) => this.onRequest?.(i);

    const start = Math.round(this.series.burstIndex);
    // Set the initial index + landing silently; onLanding is attached after
    // construction (the UI needs the callback before the banner is drawn), so
    // the workspace re-broadcasts the initial state itself.
    this.chart.setIndex(start);
    this.initialLanding = {
      districtCode: this.cfg.code,
      index: start,
      value: this.series.values[start],
      clock: this.clockAt(start),
      seconds: timeAt(start),
      segmentNo: segmentNoForIndex(start, this.series.n),
    };
    this.readout.commit(start, this.series.values[start], this.clockAt(start));
  }

  /** The landing at mount time (burst moment). */
  getInitialLanding(): Landing {
    return this.initialLanding as Landing;
  }

  getSeries(): Series {
    return this.series;
  }
  getChart(): PressureChart {
    return this.chart;
  }
  getReadoutState(): ReadoutState {
    return this.readout.getState();
  }
  getCurrentIndex(): number {
    return this.chart.getIndex();
  }
  getSeed(): number {
    return this.series.seed;
  }

  /** For the verifier: the index the legacy page actually froze on. */
  getLegacyState(): { index: number; pinTs: number; has: boolean } {
    return { index: this.legacyPinnedIndex, pinTs: this.legacyPinTs, has: this.hadLegacyLanding };
  }
  valueAt(index: number): number {
    return this.series.values[index];
  }
  clockAt(index: number): string {
    return indexToTimeLabel(index);
  }
  expectedIndexForClientX(clientX: number): number {
    return this.chart.indexFromClientX(clientX);
  }
  clientXForIndex(index: number): number {
    return this.chart.clientXFromIndex(index);
  }

  private attach(): void {
    this.stage.addEventListener('pointerdown', this.onPointerDown, { passive: false });
    this.stage.addEventListener('pointermove', this.onPointerMove, { passive: false });
    this.stage.addEventListener('pointerup', this.onPointerUp, { passive: false });
    this.stage.addEventListener('pointercancel', this.onPointerUp, { passive: false });
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    try {
      this.stage.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    this.dragging = true;
    this.latestX = e.clientX;
    this.latestTs = e.timeStamp;
    this.beginLongTaskWindow();

    if (this.mode === 'legacy') {
      this.legacyMoveSync(e.clientX);
    } else {
      const idx = this.chart.indexFromClientX(e.clientX);
      this.chart.startDrag(idx);
      this.emitReadoutSync(idx);
      this.emitLanding(idx);
      this.lastDrawTs = performance.now();
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.dragging) return;
    e.preventDefault();
    this.latestX = e.clientX;
    this.latestTs = this.sanitizeTs(e.timeStamp);

    if (this.mode === 'legacy') {
      this.legacyMoveSync(e.clientX);
      return;
    }

    const now = performance.now();
    if (this.rafId) return; // a frame is already queued; it will read latestX
    if (now - this.lastDrawTs >= MIN_DRAW_GAP_MS) {
      this.processMove();
    } else {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = 0;
        this.processMove();
      });
    }
  };

  private sanitizeTs(ts: number): number {
    const now = performance.now();
    return ts > 0 && Math.abs(now - ts) < 3000 ? ts : now;
  }

  private processMove(): void {
    if (!this.dragging) return;
    const idx = this.chart.indexFromClientX(this.latestX);
    this.chart.dragTo(idx);
    const done = performance.now();
    this.lastDrawTs = done;
    const lat = done - this.latestTs;
    this.latency.push(lat < 0 ? 0 : lat);
    this.readout.request(idx, this.series.values[idx], this.clockAt(idx));
  }

  private onPointerUp = (e: PointerEvent): void => {
    if (!this.dragging) return;
    this.dragging = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }

    if (this.mode === 'legacy') {
      this.legacyEnd();
    } else {
      // EXACT landing: derive the index from the release coordinate itself,
      // never from a lagged/throttled move value, then atomically freeze.
      const idx = this.chart.indexFromClientX(e.clientX);
      this.latestX = e.clientX;
      this.chart.finishDrag(idx);
      this.commitLanding(idx);
      this.lastDrawTs = performance.now();
    }
    this.endLongTaskWindow();
    try {
      this.stage.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  private commitLanding(idx: number): void {
    const value = this.series.values[idx];
    const clock = this.clockAt(idx);
    this.readout.commit(idx, value, clock);
    this.emitLanding(idx);
  }

  private emitReadoutSync(idx: number): void {
    this.readout.commit(idx, this.series.values[idx], this.clockAt(idx));
  }

  private emitLanding(idx: number): void {
    const segNo = segmentNoForIndex(idx, this.series.n);
    this.onLanding?.({
      districtCode: this.cfg.code,
      index: idx,
      value: this.series.values[idx],
      clock: this.clockAt(idx),
      seconds: timeAt(idx),
      segmentNo: segNo,
    });
  }

  // ---- legacy (old-page) reproduction -------------------------------------
  // Synchronous full redraw of all 20 000 samples on every move plus a delayed
  // reading card that is NEVER cancelled and IGNORES fresh positions while one
  // is pending. Because the card only re-pins every ~150 ms, by the time the
  // finger lifts it is pinned to a position hundreds of samples old; the old
  // page also never recomputes the exact landing from the release coordinate.
  private legacyMoveSync(clientX: number): void {
    const idx = this.chart.indexFromClientX(clientX);
    this.chart.legacyFullRedraw(idx); // O(20000) synchronous stroke
    const done = performance.now();
    this.lastDrawTs = done;
    const lat = done - this.latestTs;
    this.latency.push(lat < 0 ? 0 : lat);
    this.legacyPinTs = done;
    if (this.legacyPending) return; // card busy -> this position is dropped
    this.legacyPending = true;
    this.legacyPinnedIndex = idx;
    this.legacyTimer = window.setTimeout(() => {
      this.legacyPending = false;
      this.legacyTimer = 0;
      if (this.dragging) return; // finger still down: card stays stale
      this.readout.commit(
        this.legacyPinnedIndex,
        this.series.values[this.legacyPinnedIndex],
        this.clockAt(this.legacyPinnedIndex),
      );
    }, LEGACY_CARD_DELAY_MS);
  }
  private legacyEnd(): void {
    // The old page does NOT recompute the exact landing index and does NOT
    // cancel the delayed card: the last pinned (pre-release) index is what
    // freezes, yielding a hundreds-of-samples stale landing.
    const pinned = this.legacyPinnedIndex;
    this.chart.legacyFreeze(pinned);
    this.readout.commit(pinned, this.series.values[pinned], this.clockAt(pinned));
    this.legacyLanding = {
      districtCode: this.cfg.code,
      index: pinned,
      value: this.series.values[pinned],
      clock: this.clockAt(pinned),
      seconds: timeAt(pinned),
      segmentNo: segmentNoForIndex(pinned, this.series.n),
    };
    this.hadLegacyLanding = true;
    this.onLanding?.(this.legacyLanding as Landing);
  }

  // ---- metrics ------------------------------------------------------------

  private installLongTaskObserver(): void {
    if (typeof PerformanceObserver === 'undefined') return;
    try {
      this.longTaskObserver = new PerformanceObserver((list) => {
        if (!this.observingLongTasks) return;
        for (const entry of list.getEntries()) {
          this.longTaskCount++;
          if (entry.duration > this.longTaskMaxMs) this.longTaskMaxMs = entry.duration;
        }
      });
      this.longTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch {
      /* longtask unsupported */
    }
  }

  private beginLongTaskWindow(): void {
    this.observingLongTasks = true;
    this.longTaskCount = 0;
    this.longTaskMaxMs = 0;
  }

  private endLongTaskWindow(): void {
    const observer = this.longTaskObserver;
    setTimeout(() => {
      this.observingLongTasks = false;
      if (observer) observer.takeRecords();
      observer?.disconnect();
      // reconnect for the next drag window
      try {
        observer?.observe({ entryTypes: ['longtask'] });
      } catch {
        /* ignore */
      }
    }, 120);
  }

  resetMetrics(): void {
    this.latency.length = 0;
    this.longTaskCount = 0;
    this.longTaskMaxMs = 0;
    this.readout.staleDropped = 0;
    this.readout.appliedAsync = 0;
    this.readout.appliedFinal = 0;
    this.readout.requested = 0;
  }

  getMetrics(): ReplayMetrics {
    const sorted = this.latency.slice().sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);
    return {
      mode: this.mode,
      dragging: this.dragging,
      index: this.chart.getIndex(),
      quality: this.chart.getQuality(),
      lastDrawMs: Number(this.chart.lastDrawMs.toFixed(2)),
      latencyCount: sorted.length,
      latencyP50: Number(pct(0.5).toFixed(2)),
      latencyP95: Number(pct(0.95).toFixed(2)),
      latencyMax: Number((sorted[sorted.length - 1] || 0).toFixed(2)),
      longTaskCount: this.longTaskCount,
      longTaskMaxMs: Number(this.longTaskMaxMs.toFixed(1)),
      staleDropped: this.readout.staleDropped,
      appliedAsync: this.readout.appliedAsync,
      appliedFinal: this.readout.appliedFinal,
      requested: this.readout.requested,
    };
  }

  resize(): void {
    this.chart.resize();
  }

  destroy(): void {
    this.stage.removeEventListener('pointerdown', this.onPointerDown);
    this.stage.removeEventListener('pointermove', this.onPointerMove);
    this.stage.removeEventListener('pointerup', this.onPointerUp);
    this.stage.removeEventListener('pointercancel', this.onPointerUp);
    if (this.rafId) cancelAnimationFrame(this.rafId);
    if (this.legacyTimer) clearTimeout(this.legacyTimer);
    this.readout.destroy();
    this.chart.destroy();
    this.longTaskObserver?.disconnect();
  }
}
