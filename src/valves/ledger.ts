import { crewStatusFor, valveGroupId, segmentId, type DistrictConfig, DISTRICT_BY_CODE } from '../data/districts';
import type { Landing } from '../replay/controller';

export type Verdict = 'allow' | 'blocked';

export interface Order {
  id: number;
  districtCode: string;
  segmentNo: number;
  valveGroup: string;
  index: number;
  clock: string;
  value: number;
  verdict: Verdict;
  reasons: string[];
  createdAt: number;
}

export interface ApprovalInput {
  landing: Landing;
  // Independent, self-supplied copies of the interlock state (the console
  // never trusts the replay's own state; it looks these up itself).
  hospitalInterlock: boolean;
  crewFull: boolean;
  crewOnShift: number;
  crewTotal: number;
}

export interface ApprovalResult {
  verdict: Verdict;
  reasons: string[];
  hospitalInterlock: boolean;
  crewFull: boolean;
  crewOnShift: number;
  crewTotal: number;
  valveGroup: string;
  segment: string;
  suggestedAction: string;
}

/**
 * Pure approval decision. An order may only be issued when *both* the hospital
 * dedicated-line supply interlock is off AND the repair valve crew is at full
 * strength on the current shift. Either condition alone blocks.
 */
export function evaluateApproval(input: ApprovalInput): ApprovalResult {
  const segNo = input.landing.segmentNo;
  const reasons: string[] = [];
  if (input.hospitalInterlock) reasons.push('医院专线保供互锁已开启');
  if (!input.crewFull) reasons.push('抢修阀组班次缺员');
  const verdict: Verdict = reasons.length === 0 ? 'allow' : 'blocked';
  return {
    verdict,
    reasons,
    hospitalInterlock: input.hospitalInterlock,
    crewFull: input.crewFull,
    crewOnShift: input.crewOnShift,
    crewTotal: input.crewTotal,
    valveGroup: valveGroupId(input.landing.districtCode, segNo),
    segment: segmentId(input.landing.districtCode, segNo),
    suggestedAction: verdict === 'allow' ? '签出关阀令' : '阻断并转人工复核',
  };
}

/**
 * Build the independent input by re-deriving interlock + crew from source
 * config for the landing's own district/segment. This is what guarantees the
 * approval is not accidentally coupled to which district is being replayed.
 */
export function deriveApprovalInput(landing: Landing): ApprovalInput {
  const cfg: DistrictConfig | undefined = DISTRICT_BY_CODE[landing.districtCode];
  const hospitalInterlock = cfg ? cfg.hospitalInterlock : true; // fail safe
  const crew = crewStatusFor(landing.districtCode, landing.segmentNo);
  return {
    landing,
    hospitalInterlock,
    crewFull: crew.full,
    crewOnShift: crew.onShift,
    crewTotal: crew.total,
  };
}

/**
 * Immutable valve-order ledger. Legacy (already-issued) orders are seeded once
 * and are read-only forever: any lookup returns a frozen snapshot identical to
 * the seeded original, regardless of later landings or new orders. New orders
 * get monotonically increasing ids and are themselves frozen.
 */
export class ValveOrderLedger {
  private orders: Order[] = [];
  private byId = new Map<number, Readonly<Order>>();
  private nextId = 1;
  private version = 0;
  private listeners = new Set<() => void>();

  constructor(seedOrders: Omit<Order, 'createdAt'>[]) {
    for (const o of seedOrders) {
      const frozen = deepFreeze({ ...o, createdAt: 0 });
      this.orders.push(frozen as Order);
      this.byId.set(frozen.id, frozen);
    }
    // Continues after any seeded (legacy) ids.
    this.nextId = this.orders.reduce((m, o) => Math.max(m, o.id), 0) + 1;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  getVersion(): number {
    return this.version;
  }

  list(): readonly Readonly<Order>[] {
    return this.orders;
  }

  /** Read-only lookup. Returns a frozen snapshot; never mutates the ledger. */
  get(id: number): Readonly<Order> | undefined {
    return this.byId.get(id);
  }

  /** Issue a new order from an approval result. Returns the frozen order. */
  issue(input: {
    districtCode: string;
    segmentNo: number;
    index: number;
    clock: string;
    value: number;
    verdict: Verdict;
    reasons: string[];
  }): Readonly<Order> {
    const order: Order = {
      id: this.nextId++,
      districtCode: input.districtCode,
      segmentNo: input.segmentNo,
      valveGroup: valveGroupId(input.districtCode, input.segmentNo),
      index: input.index,
      clock: input.clock,
      value: input.value,
      verdict: input.verdict,
      reasons: input.reasons.slice(),
      createdAt: Date.now(),
    };
    const frozen = deepFreeze(order);
    this.orders.push(frozen);
    this.byId.set(frozen.id, frozen);
    this.notify();
    return frozen;
  }

  /** For tests: verify an order id is byte-identical to its seeded snapshot. */
  snapshotOf(id: number): Readonly<Order> | undefined {
    return this.byId.get(id);
  }
}

function deepFreeze<T extends object>(o: T): Readonly<T> {
  Object.getOwnPropertyNames(o).forEach((k) => {
    const v = (o as any)[k];
    if (v && typeof v === 'object') deepFreeze(v);
  });
  return Object.freeze(o);
}

// Seeded legacy orders: fixed, immutable, and unrelated to the current replay.
export function seedLegacyOrders(): Omit<Order, 'createdAt'>[] {
  return [
    {
      id: 1001,
      districtCode: 'D1',
      segmentNo: 2,
      valveGroup: valveGroupId('D1', 2),
      index: 4300,
      clock: '05:09:50',
      value: 0.412,
      verdict: 'allow',
      reasons: [],
    },
    {
      id: 1002,
      districtCode: 'D2',
      segmentNo: 5,
      valveGroup: valveGroupId('D2', 5),
      index: 11800,
      clock: '14:09:36',
      value: 0.371,
      verdict: 'blocked',
      reasons: ['医院专线保供互锁已开启'],
    },
    {
      id: 1003,
      districtCode: 'D3',
      segmentNo: 4,
      valveGroup: valveGroupId('D3', 4),
      index: 8600,
      clock: '10:19:12',
      value: 0.355,
      verdict: 'blocked',
      reasons: ['抢修阀组班次缺员'],
    },
  ];
}
