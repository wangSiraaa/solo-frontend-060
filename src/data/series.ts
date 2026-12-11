import { DISTRICTS, type DistrictConfig } from './districts';
import { hashSeed, rng } from './rng';

export const TOTAL_POINTS = 20000; // 20 000 continuous pressure samples across the whole day
export const DAY_SECONDS = 24 * 60 * 60;
export const SAMPLE_INTERVAL_SEC = DAY_SECONDS / (TOTAL_POINTS - 1);

export interface Series {
  code: string;
  name: string;
  n: number;
  seed: number;
  values: Float32Array;
  min: number;
  max: number;
  burstIndex: number;
  intervalSec: number;
}

export function timeAt(index: number): number {
  return index * SAMPLE_INTERVAL_SEC;
}

export function indexToTimeLabel(index: number): string {
  const sec = Math.round(timeAt(index));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** Formats seconds-of-day; used for arbitrary timestamps too. */
export function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec)) % DAY_SECONDS;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/**
 * Seeded generation of a full-day pressure series. No fixture files: the same
 * seed always produces exactly the same 20 000 values on any machine.
 */
export function generateSeries(cfg: DistrictConfig, seed: number): Series {
  const rand = rng(hashSeed(seed, cfg.seedSalt));
  const values = new Float32Array(TOTAL_POINTS);
  const n = TOTAL_POINTS;
  let mn = Infinity;
  let mx = -Infinity;

  // Pre-generate a slow noise walk so neighbouring samples stay coherent.
  let walk = 0;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    walk += (rand() - 0.5) * 0.004;
    walk *= 0.9995;

    // Diurnal demand envelope: low overnight, peaks around morning/evening.
    const diurnal =
      0.035 * Math.sin((t - 0.12) * Math.PI * 2) +
      0.015 * Math.sin((t - 0.35) * Math.PI * 4);

    let v = cfg.basePressure + diurnal + walk + (rand() - 0.5) * 0.006;

    // Sharp burst: instant pressure drop, exponential recovery (a burst event).
    const d = i - cfg.burstIndex;
    if (d >= 0) {
      v -= cfg.burstDepth * Math.exp(-d / 420);
    }
    // A couple of minor operational dips elsewhere for texture.
    if (i === Math.floor(n * 0.18)) v -= 0.02;
    if (i === Math.floor(n * 0.71)) v -= 0.025;

    if (v < 0.08) v = 0.08;
    values[i] = v;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }

  const pad = 0.02;
  return {
    code: cfg.code,
    name: cfg.name,
    n,
    seed: hashSeed(seed, cfg.seedSalt),
    values,
    min: mn - pad,
    max: mx + pad,
    burstIndex: cfg.burstIndex,
    intervalSec: SAMPLE_INTERVAL_SEC,
  };
}

// A tiny on-demand "pressure service": generates a district series from the seed.
// Kept async-shaped so the UI loads the replay package lazily, like a real fetch.
export interface PressureService {
  fetchDistrict(code: string, seed: number): Promise<Series>;
}

export const pressureService: PressureService = {
  async fetchDistrict(code, seed) {
    const cfg = DISTRICTS.find((d) => d.code === code);
    if (!cfg) throw new Error(`unknown district ${code}`);
    // Yield once so the first paint / district list is not blocked.
    await Promise.resolve();
    return generateSeries(cfg, seed);
  },
};
