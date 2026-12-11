import type { Series } from '../data/series';

export interface ChartLayout {
  cssW: number;
  cssH: number;
  dpr: number;
  padL: number;
  padR: number;
  padT: number;
  padB: number;
  plotW: number;
  plotH: number;
}

export type Quality = 'drag' | 'full';

const PAD_L = 46;
const PAD_R = 18;
const PAD_T = 18;
const PAD_B = 34;

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Layered pressure chart.
 *
 * Three stacked canvases:
 *  - drag layer: grid + min/max envelope + viewport-decimated centre line.
 *    Rebuilt only when geometry changes, so a pointer move is O(1) blit-free.
 *  - full layer: grid + full-precision 20 000-point polyline, stroked
 *    progressively across animation frames so no single frame is a long task.
 *  - overlay layer: cursor line, point and readout bubble only. A pointer move
 *    clears just the previous dirty rect and repaints the cursor, so dragging
 *    never redraws 20 000 points and never blits the whole plot.
 *
 * On release we toggle to the full layer (already prebuilt) and freeze the
 * cursor at the landing index. Therefore the exact landing is decoupled from
 * how (or when) the curve is repainted.
 */
export class PressureChart {
  private stage: HTMLElement;
  private dragCanvas: HTMLCanvasElement;
  private fullCanvas: HTMLCanvasElement;
  private overlay: HTMLCanvasElement;
  private dragCtx: CanvasRenderingContext2D;
  private fullCtx: CanvasRenderingContext2D;
  private ovCtx: CanvasRenderingContext2D;

  private series: Series;
  private layout: ChartLayout;
  private index = 0;

  private fullReady = false;
  private fullToken = 0;
  private fullRaf = 0;

  private prevDirty: Rect | null = null;
  private stageRect: { left: number; top: number; width: number; height: number } | null = null;

  lastDrawMs = 0;

  /** Cache the stage rect; re-reading it per pointer move would force layout. */
  private getStageRect() {
    if (!this.stageRect) {
      const r = this.stage.getBoundingClientRect();
      this.stageRect = { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    return this.stageRect;
  }

  invalidateRect(): void {
    this.stageRect = null;
  }

  constructor(stage: HTMLElement, series: Series) {
    this.stage = stage;
    this.series = series;
    this.dragCanvas = document.createElement('canvas');
    this.fullCanvas = document.createElement('canvas');
    this.overlay = document.createElement('canvas');
    for (const cv of [this.dragCanvas, this.fullCanvas, this.overlay]) {
      cv.className = 'chart-layer';
      this.stage.appendChild(cv);
    }
    this.overlay.classList.add('chart-overlay');
    // Stage is the single pointer target; layers never intercept.
    for (const cv of [this.dragCanvas, this.fullCanvas, this.overlay]) {
      cv.style.pointerEvents = 'none';
    }
    const dctx = this.dragCanvas.getContext('2d', { alpha: false });
    const fctx = this.fullCanvas.getContext('2d', { alpha: false });
    const octx = this.overlay.getContext('2d', { alpha: true });
    if (!dctx || !fctx || !octx) throw new Error('2d context unavailable');
    this.dragCtx = dctx;
    this.fullCtx = fctx;
    this.ovCtx = octx;

    this.layout = this.measure();
    this.resize();
  }

  // ---- geometry -----------------------------------------------------------

  getSeries(): Series {
    return this.series;
  }
  getIndex(): number {
    return this.index;
  }
  getQuality(): Quality {
    return this.fullReady && this.showingFull ? 'full' : 'drag';
  }
  getLayout(): ChartLayout {
    return this.layout;
  }
  isFullReady(): boolean {
    return this.fullReady;
  }

  measure(): ChartLayout {
    const rect = this.stage.getBoundingClientRect();
    const cssW = Math.max(320, Math.round(rect.width || 900));
    const cssH = Math.max(240, Math.round(rect.height || 380));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const plotW = Math.max(40, cssW - PAD_L - PAD_R);
    const plotH = Math.max(40, cssH - PAD_T - PAD_B);
    return { cssW, cssH, dpr, padL: PAD_L, padR: PAD_R, padT: PAD_T, padB: PAD_B, plotW, plotH };
  }

  private yOf(v: number): number {
    const { padT, plotH } = this.layout;
    const range = this.series.max - this.series.min || 1;
    return padT + ((this.series.max - v) / range) * plotH;
  }

  private xOf(index: number): number {
    const { padL, plotW } = this.layout;
    const n = this.series.n;
    return padL + (n > 1 ? index / (n - 1) : 0) * plotW;
  }

  indexFromClientX(clientX: number): number {
    const r = this.getStageRect();
    return this.indexFromCanvasX(clientX - r.left);
  }

  indexFromCanvasX(x: number): number {
    const { padL, plotW } = this.layout;
    const t = clamp01((x - padL) / plotW);
    return Math.round(t * (this.series.n - 1));
  }

  clientXFromIndex(index: number): number {
    const r = this.getStageRect();
    return r.left + this.xOf(index);
  }

  private setupCanvas(cv: HTMLCanvasElement, ctx: CanvasRenderingContext2D, alpha: boolean): void {
    const L = this.layout;
    cv.width = Math.round(L.cssW * L.dpr);
    cv.height = Math.round(L.cssH * L.dpr);
    cv.style.width = `${L.cssW}px`;
    cv.style.height = `${L.cssH}px`;
    ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    if (!alpha) void 0;
  }

  resize(): void {
    this.stageRect = null;
    this.layout = this.measure();
    this.setupCanvas(this.dragCanvas, this.dragCtx, false);
    this.setupCanvas(this.fullCanvas, this.fullCtx, false);
    this.setupCanvas(this.overlay, this.ovCtx, true);

    this.prevDirty = null;
    this.cancelFullBuild();
    this.buildDragLayer();
    this.showingFull = false;
    this.applyVisibility();
    this.redrawOverlay();
    // Build the full-precision layer progressively in the background.
    this.startFullBuild();
  }

  // ---- static layers ------------------------------------------------------

  private drawGrid(ctx: CanvasRenderingContext2D): void {
    const L = this.layout;
    const s = this.series;
    ctx.fillStyle = '#0b1622';
    ctx.fillRect(0, 0, L.cssW, L.cssH);
    ctx.fillStyle = '#0e1e2d';
    ctx.fillRect(L.padL, L.padT, L.plotW, L.plotH);

    ctx.strokeStyle = 'rgba(120,170,200,0.16)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#7f9fb5';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    const rows = 5;
    for (let r = 0; r <= rows; r++) {
      const y = Math.round(L.padT + (r / rows) * L.plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(L.padL, y);
      ctx.lineTo(L.padL + L.plotW, y);
      ctx.stroke();
      const p = s.max - (r / rows) * (s.max - s.min);
      ctx.textAlign = 'right';
      ctx.fillText(p.toFixed(2), L.padL - 8, y);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let h = 0; h <= 24; h += 3) {
      const x = Math.round(L.padL + (h / 24) * L.plotW) + 0.5;
      ctx.strokeStyle = 'rgba(120,170,200,0.1)';
      ctx.beginPath();
      ctx.moveTo(x, L.padT);
      ctx.lineTo(x, L.padT + L.plotH);
      ctx.stroke();
      const hh = String(h).padStart(2, '0');
      ctx.fillStyle = '#6b8aa0';
      ctx.fillText(`${hh}:00`, x, L.padT + L.plotH + 8);
    }
    // static burst reference
    const bx = this.xOf(s.burstIndex);
    ctx.strokeStyle = 'rgba(248,113,113,0.35)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(bx, L.padT);
    ctx.lineTo(bx, L.padT + L.plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(248,113,113,0.85)';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('爆管点', Math.min(bx + 4, L.padL + L.plotW - 40), L.padT + 4);
  }

  private buildDragLayer(): void {
    const t0 = performance.now();
    const L = this.layout;
    const s = this.series;
    const ctx = this.dragCtx;
    this.drawGrid(ctx);

    const cols = Math.max(2, Math.floor(L.plotW));
    const per = s.n / cols;
    const v = s.values;
    const range = s.max - s.min || 1;
    const tops = new Float32Array(cols);
    const bots = new Float32Array(cols);
    const drag = new Path2D();

    for (let col = 0; col < cols; col++) {
      const i0 = Math.floor(col * per);
      const i1 = Math.min(s.n - 1, Math.max(i0, Math.floor((col + 1) * per)));
      let mn = Infinity;
      let mx = -Infinity;
      for (let i = i0; i <= i1; i++) {
        const val = v[i];
        if (val < mn) mn = val;
        if (val > mx) mx = val;
      }
      const x = L.padL + col + 0.5;
      const mid = v[Math.min(s.n - 1, (i0 + i1) >> 1)];
      const yMid = L.padT + ((s.max - mid) / range) * L.plotH;
      tops[col] = L.padT + ((s.max - mx) / range) * L.plotH;
      bots[col] = L.padT + ((s.max - mn) / range) * L.plotH;
      if (col === 0) drag.moveTo(x, yMid);
      else drag.lineTo(x, yMid);
    }

    const band = new Path2D();
    for (let col = 0; col < cols; col++) {
      const x = L.padL + col + 0.5;
      if (col === 0) band.moveTo(x, tops[col]);
      else band.lineTo(x, tops[col]);
    }
    for (let col = cols - 1; col >= 0; col--) {
      band.lineTo(L.padL + col + 0.5, bots[col]);
    }
    band.closePath();

    ctx.fillStyle = 'rgba(45,212,191,0.12)';
    ctx.fill(band);
    ctx.strokeStyle = 'rgba(45,212,191,0.92)';
    ctx.lineWidth = 1;
    ctx.stroke(drag);
    this.lastBuildMs = performance.now() - t0;
  }

  lastBuildMs = 0;

  private cancelFullBuild(): void {
    this.fullToken++;
    if (this.fullRaf) {
      cancelAnimationFrame(this.fullRaf);
      this.fullRaf = 0;
    }
    this.fullReady = false;
  }

  /**
   * Stroke the full 20 000-point curve onto the full layer in small rAF chunks.
   * Chunked stroking keeps every frame well under the long-task threshold.
   */
  private startFullBuild(): void {
    const token = (this.fullToken += 1);
    const L = this.layout;
    const s = this.series;
    const n = s.n;
    const range = s.max - s.min || 1;
    const ctx = this.fullCtx;
    this.fullReady = false;

    this.drawGrid(ctx);
    ctx.strokeStyle = 'rgba(45,212,191,0.95)';
    ctx.lineWidth = 1;

    let cursor = 0;
    const CHUNK = 2048;
    const step = () => {
      if (token !== this.fullToken) return;
      const end = Math.min(n, cursor + CHUNK);
      const path = new Path2D();
      // overlap by one sample so chunk joins stay continuous
      const from = cursor === 0 ? 0 : cursor - 1;
      for (let i = from; i < end; i++) {
        const x = L.padL + (i / (n - 1)) * L.plotW;
        const y = L.padT + ((s.max - s.values[i]) / range) * L.plotH;
        if (i === from) path.moveTo(x, y);
        else path.lineTo(x, y);
      }
      ctx.stroke(path);
      cursor = end;
      if (cursor < n) {
        this.fullRaf = requestAnimationFrame(step);
      } else {
        this.fullRaf = 0;
        this.fullReady = true;
        // If the operator is not mid-drag, show full precision immediately.
        if (!this.dragActive) {
          this.showingFull = true;
        }
        this.applyVisibility();
        this.redrawOverlay();
      }
    };
    this.fullRaf = requestAnimationFrame(step);
  }

  // ---- overlay (cursor) ---------------------------------------------------

  private showingFull = false;
  private dragActive = false;

  private applyVisibility(): void {
    const wantFull = this.showingFull && this.fullReady;
    this.fullCanvas.style.display = wantFull ? 'block' : 'none';
    this.dragCanvas.style.display = wantFull ? 'none' : 'block';
  }

  private showDragLayer(): void {
    if (!this.showingFull) return;
    this.showingFull = false;
    this.applyVisibility();
  }

  private showFullLayer(): void {
    if (!this.fullReady) return;
    if (this.showingFull) return;
    this.showingFull = true;
    this.applyVisibility();
  }

  private clearDirty(rect: Rect): void {
    this.ovCtx.clearRect(rect.x, rect.y, rect.w, rect.h);
  }

  private redrawOverlay(): void {
    if (this.prevDirty) {
      this.clearDirty(this.prevDirty);
      this.prevDirty = null;
    }
    const t0 = performance.now();
    const L = this.layout;
    const c = this.ovCtx;
    const x = this.xOf(this.index);
    const v = this.series.values[this.index];
    const y = this.yOf(v);

    c.strokeStyle = 'rgba(250,204,21,0.85)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(Math.round(x) + 0.5, L.padT);
    c.lineTo(Math.round(x) + 0.5, L.padT + L.plotH);
    c.stroke();

    c.fillStyle = '#facc15';
    c.beginPath();
    c.arc(x, y, 3.2, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = 'rgba(250,204,21,0.55)';
    c.lineWidth = 1;
    c.beginPath();
    c.arc(x, y, 6.5, 0, Math.PI * 2);
    c.stroke();

    const label = `${v.toFixed(3)} MPa`;
    c.font = '11px ui-monospace, monospace';
    const tw = c.measureText(label).width;
    let lx = x + 9;
    if (lx + tw + 8 > L.padL + L.plotW) lx = x - tw - 15;
    let ly = y - 14;
    if (ly < L.padT + 12) ly = y + 20;
    const bx = lx - 4;
    const by = ly - 11;
    const bw = tw + 8;
    const bh = 16;
    c.fillStyle = 'rgba(3,10,18,0.82)';
    c.fillRect(bx, by, bw, bh);
    c.strokeStyle = 'rgba(250,204,21,0.25)';
    c.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    c.fillStyle = '#d8f3ff';
    c.fillText(label, lx, ly);

    // dirty rect union: vertical line band + bubble
    const x0 = Math.min(Math.round(x) - 10, bx - 2);
    const x1 = Math.max(Math.round(x) + 10, bx + bw + 2);
    const y0 = L.padT - 2;
    const y1 = Math.max(L.padT + L.plotH + 2, by + bh + 2);
    this.prevDirty = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

    this.lastDrawMs = performance.now() - t0;
  }

  // ---- public state transitions ------------------------------------------

  setIndex(index: number): void {
    this.index = this.clampIndex(index);
    this.redrawOverlay();
  }

  /** Pointer down: start at an exact index, show the decimated layer. */
  startDrag(index: number): void {
    this.dragActive = true;
    this.cancelFullBuildForDrag();
    this.index = this.clampIndex(index);
    this.showDragLayer();
    this.redrawOverlay();
  }

  /** Pointer move (already throttled by the controller): overlay-only. */
  dragTo(index: number): void {
    this.index = this.clampIndex(index);
    this.redrawOverlay();
  }

  /**
   * Pointer up: freeze at the exact landing index and switch to the full
   * precision layer if it is ready. The freeze is atomic and independent of
   * the paint, so it can never lag behind the pointer.
   */
  finishDrag(index: number): void {
    this.dragActive = false;
    this.index = this.clampIndex(index);
    this.showFullLayer();
    this.redrawOverlay();
    if (!this.fullReady) this.startFullBuild();
  }

  currentX(): number {
    return this.xOf(this.index);
  }

  private clampIndex(index: number): number {
    return index < 0 ? 0 : index > this.series.n - 1 ? this.series.n - 1 : index;
  }

  private cancelFullBuildForDrag(): void {
    // Pause the background build while dragging to free the main thread.
    if (!this.fullReady) this.cancelFullBuild();
  }

  // ---- legacy baseline ----------------------------------------------------

  legacyFullRedraw(index: number): void {
    this.index = this.clampIndex(index);
    const t0 = performance.now();
    const L = this.layout;
    const s = this.series;
    const ctx = this.dragCtx;
    const n = s.n;
    const range = s.max - s.min || 1;
    this.drawGrid(ctx);
    ctx.strokeStyle = 'rgba(45,212,191,0.92)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = L.padL + (i / (n - 1)) * L.plotW;
      const y = L.padT + ((s.max - s.values[i]) / range) * L.plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    this.showDragLayer();
    this.redrawOverlay();
    this.lastDrawMs = performance.now() - t0;
  }

  legacyFreeze(index: number): void {
    this.index = this.clampIndex(index);
    this.redrawOverlay();
  }

  destroy(): void {
    this.cancelFullBuild();
    for (const cv of [this.dragCanvas, this.fullCanvas, this.overlay]) {
      cv.remove();
    }
  }
}
