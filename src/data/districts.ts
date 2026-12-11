// Static district + valve config. Tiny metadata only; no pressure data files live in the repo.
// The 20 000-point series is generated from a seed on demand by the pressure service.

export interface DistrictConfig {
  code: string;
  name: string;
  basePressure: number; // MPa
  /** Hospital dedicated-line supply interlock. When on, no valve may be closed. */
  hospitalInterlock: boolean;
  /** Segments whose repair valve crew is short handed on the current shift. */
  crewShortSegments: number[];
  seedSalt: number;
  /** Deterministic burst location used to shape the generated curve. */
  burstIndex: number;
  burstDepth: number;
}

export const SEGMENTS_PER_DISTRICT = 8;
export const CREW_PER_GROUP = 6;

export const DISTRICTS: DistrictConfig[] = [
  {
    code: 'D1',
    name: '东城供水片区',
    basePressure: 0.46,
    hospitalInterlock: false,
    crewShortSegments: [],
    seedSalt: 101,
    burstIndex: 6200,
    burstDepth: 0.17,
  },
  {
    code: 'D2',
    name: '西岭供水片区',
    basePressure: 0.42,
    hospitalInterlock: true,
    crewShortSegments: [],
    seedSalt: 202,
    burstIndex: 9100,
    burstDepth: 0.15,
  },
  {
    code: 'D3',
    name: '南湖供水片区',
    basePressure: 0.44,
    hospitalInterlock: false,
    crewShortSegments: [3, 6],
    seedSalt: 303,
    burstIndex: 12400,
    burstDepth: 0.2,
  },
  {
    code: 'D4',
    name: '北港供水片区',
    basePressure: 0.48,
    hospitalInterlock: false,
    crewShortSegments: [],
    seedSalt: 404,
    burstIndex: 15300,
    burstDepth: 0.16,
  },
];

export const DISTRICT_BY_CODE: Record<string, DistrictConfig> = Object.fromEntries(
  DISTRICTS.map((d) => [d.code, d]),
);

export function segmentNoForIndex(index: number, totalPoints: number): number {
  const pointsPerSegment = totalPoints / SEGMENTS_PER_DISTRICT;
  const seg = Math.floor(index / pointsPerSegment) + 1;
  return Math.min(SEGMENTS_PER_DISTRICT, Math.max(1, seg));
}

export function segmentId(code: string, segNo: number): string {
  return `${code}-S${String(segNo).padStart(2, '0')}`;
}

export function valveGroupId(code: string, segNo: number): string {
  return `${code}-VP${String(segNo).padStart(2, '0')}`;
}

export interface CrewStatus {
  onShift: number;
  total: number;
  full: boolean;
}

export function crewStatusFor(code: string, segNo: number): CrewStatus {
  const d = DISTRICT_BY_CODE[code];
  const short = d ? d.crewShortSegments.includes(segNo) : false;
  const total = CREW_PER_GROUP;
  const onShift = short ? total - 1 : total;
  return { onShift, total, full: onShift >= total };
}
