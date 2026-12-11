// Async "reading card" (读数牌). Models a delayed readout computation that can
// resolve *after* the pointer has already moved on. Every request carries an
// epoch; the final release commit bumps the epoch so any in-flight async result
// is dropped instead of overwriting the frozen landing value. This is the
// anti-stale guarantee: the displayed index can only ever move forward to the
// latest authoritative value.

export type ReadoutMode = 'live' | 'frozen';

export interface ReadoutState {
  index: number;
  value: number;
  clock: string;
  mode: ReadoutMode;
  epoch: number;
}

export interface ReadoutSink {
  (state: ReadoutState): void;
}

export class Readout {
  private epoch = 0;
  private timer = 0;
  private sink: ReadoutSink;
  private delayMs: number;
  private index = 0;
  private value = 0;
  private clock = '';
  private mode: ReadoutMode = 'frozen';

  // Diagnostics
  staleDropped = 0;
  appliedAsync = 0;
  appliedFinal = 0;
  requested = 0;
  onRequest: ((index: number) => void) | null = null;

  constructor(sink: ReadoutSink, delayMs = 30) {
    this.sink = sink;
    this.delayMs = delayMs;
  }

  getState(): ReadoutState {
    return { index: this.index, value: this.value, clock: this.clock, mode: this.mode, epoch: this.epoch };
  }

  /** Queue an async (dragging) readout. Stale resolutions are discarded. */
  request(index: number, value: number, clock: string): void {
    this.requested++;
    this.onRequest?.(index);
    const myEpoch = ++this.epoch;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = 0;
    }
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      if (myEpoch !== this.epoch) {
        this.staleDropped++;
        return; // superseded by a newer request or a final commit
      }
      this.apply(index, value, clock, 'live');
      this.appliedAsync++;
    }, this.delayMs);
  }

  /**
   * Synchronous, exact freeze at the landing index. Invalidates every pending
   * async request *before* applying so nothing can clobber it later.
   */
  commit(index: number, value: number, clock: string): void {
    this.epoch++;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = 0;
    }
    this.apply(index, value, clock, 'frozen');
    this.appliedFinal++;
  }

  private apply(index: number, value: number, clock: string, mode: ReadoutMode): void {
    this.index = index;
    this.value = value;
    this.clock = clock;
    this.mode = mode;
    this.sink(this.getState());
  }

  destroy(): void {
    this.epoch++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = 0;
  }
}
