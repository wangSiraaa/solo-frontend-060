import { h, clear } from './dom';
import { ReplayController, type Landing } from '../replay/controller';
import {
  DISTRICTS,
  DISTRICT_BY_CODE,
  crewStatusFor,
  segmentId,
  valveGroupId,
  type DistrictConfig,
} from '../data/districts';
import {
  ValveOrderLedger,
  seedLegacyOrders,
  evaluateApproval,
  deriveApprovalInput,
  type Order,
  type Verdict,
} from '../valves/ledger';
import { indexToTimeLabel } from '../data/series';

interface WorkspaceCallbacks {
  onMetrics: (m: ReturnType<ReplayController['getMetrics']>) => void;
}

const QUALITY_LABEL: Record<'drag' | 'full', string> = {
  drag: '拖动减点',
  full: '全精度',
};

export class Workspace {
  private root: HTMLElement;
  private cfg: DistrictConfig;
  private seed: number;
  private mode: 'optimized' | 'legacy';
  private controller: ReplayController;
  private ledger: ValveOrderLedger;
  private cb: WorkspaceCallbacks;

  private chartStage!: HTMLElement;
  private readoutEl!: HTMLElement;
  private approvalEl!: HTMLElement;
  private ledgerEl!: HTMLElement;
  private lookupInput!: HTMLInputElement;
  private lookupResult!: HTMLElement;
  private metricsEl!: HTMLElement;
  private statusEl!: HTMLElement;

  private lastLanding: Landing | null = null;
  private lastApproval: ReturnType<typeof evaluateApproval> | null = null;
  private lastOrder: Readonly<Order> | null = null;
  private rafMetrics = 0;
  private destroyed = false;

  constructor(
    root: HTMLElement,
    cfg: DistrictConfig,
    seed: number,
    mode: 'optimized' | 'legacy',
    ledger: ValveOrderLedger,
    cb: WorkspaceCallbacks,
  ) {
    this.root = root;
    this.cfg = cfg;
    this.seed = seed;
    this.mode = mode;
    this.ledger = ledger;
    this.cb = cb;
    this.build();
    this.controller = new ReplayController(this.chartStage, cfg, seed, mode);
    this.controller.onLanding = (l) => this.onLanding(l);
    this.controller.onReadout = (s) => this.onReadout(s);
    this.controller.onRequest = (i) => this.logEvent('request', i, 'live');
    // Re-broadcast the mount-time landing so approval/readout initialise.
    this.onLanding(this.controller.getInitialLanding());
    this.onReadout(this.controller.getReadoutState());
    this.ledger.subscribe(() => this.renderLedger());
    this.renderLedger();
    this.recomputeApproval();
    this.scheduleMetrics();
  }

  // ---- construction -------------------------------------------------------

  private build(): void {
    clear(this.root);
    const left = h('div', { class: 'col-left' });
    const right = h('div', { class: 'col-right' });

    // chart panel
    const chartPanel = h('div', { class: 'panel chart-panel' });
    this.chartStage = h('div', {
      class: 'chart-stage',
      'data-testid': 'chart-stage',
      role: 'slider',
      'aria-label': '压力回放时间轴',
      tabindex: '0',
    });
    const veIl = h('div', { class: 'loading-veil', 'data-testid': 'chart-veil' }, '正在生成回放曲线…');
    this.chartStage.appendChild(veIl);

    const toolbar = h('div', { class: 'chart-toolbar' });
    toolbar.appendChild(
      h(
        'div',
        { class: 'seg' },
        h('button', { class: 'active', 'data-testid': 'mode-optimized' }, '视口减点 · 松手全精度'),
        h('button', { 'data-testid': 'mode-legacy' }, '旧页 · 每帧全量重绘'),
      ),
    );
    toolbar.appendChild(
      h(
        'div',
        { class: 'legend' },
        h('span', null, h('i', { class: 'swatch', style: 'background:#22c9b8' }), '水压曲线'),
        h('span', null, h('i', { class: 'swatch', style: 'background:rgba(45,212,191,.4)' }), '峰值包络'),
        h('span', null, h('i', { class: 'swatch', style: 'background:#facc15' }), '落点游标'),
        h('span', null, h('i', { class: 'swatch', style: 'background:#f87171' }), '爆管点'),
      ),
    );
    chartPanel.append(h('div', null, this.chartStage), toolbar);

    // readout panel
    const readoutPanel = h('div', { class: 'panel' });
    readoutPanel.appendChild(
      h(
        'div',
        { class: 'panel-head' },
        h('div', { class: 'panel-title' }, h('i', { class: 'bar' }), '落点读数牌'),
        h('div', { class: 'readout-state', id: 'ro-state' }),
      ),
    );
    const roBody = h('div', { class: 'panel-body' });
    this.readoutEl = h('div', { class: 'readout', 'data-testid': 'readout' });
    roBody.appendChild(this.readoutEl);
    readoutPanel.appendChild(roBody);

    // approval panel
    const approvalPanel = h('div', { class: 'panel' });
    approvalPanel.appendChild(
      h('div', { class: 'panel-head' }, h('div', { class: 'panel-title' }, h('i', { class: 'bar' }), '抢修关阀审批')),
    );
    const apBody = h('div', { class: 'panel-body' });
    this.approvalEl = h('div', { 'data-testid': 'approval' });
    apBody.appendChild(this.approvalEl);
    approvalPanel.appendChild(apBody);

    // ledger panel
    const ledgerPanel = h('div', { class: 'panel' });
    ledgerPanel.appendChild(
      h(
        'div',
        { class: 'panel-head' },
        h('div', { class: 'panel-title' }, h('i', { class: 'bar' }), '关阀令台账'),
        h('div', { class: 'hint', id: 'ledger-count', 'data-testid': 'ledger-count' }),
      ),
    );
    const lBody = h('div', { class: 'panel-body' });
    this.lookupInput = h('input', {
      placeholder: '按令号查阅（如 1002）',
      'data-testid': 'lookup-input',
      inputmode: 'numeric',
      'aria-label': '按令号查阅',
    }) as HTMLInputElement;
    const lookupBtn = h('button', { class: 'btn', 'data-testid': 'lookup-btn' }, '查阅');
    lookupBtn.addEventListener('click', () => this.doLookup());
    this.lookupInput.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') this.doLookup();
    });
    const lookupRow = h('div', { class: 'lookup-row' });
    lookupRow.append(this.lookupInput, lookupBtn);
    this.lookupResult = h('div', { class: 'lookup-result', 'data-testid': 'lookup-result' }, '输入令号以查阅历史关阀令（只读）。');
    this.ledgerEl = h('div', { class: 'order-list', 'data-testid': 'order-list' });
    lBody.append(lookupRow, this.lookupResult, this.ledgerEl);
    ledgerPanel.appendChild(lBody);

    // metrics panel
    const metricsPanel = h('div', { class: 'panel' });
    metricsPanel.appendChild(
      h('div', { class: 'panel-head' }, h('div', { class: 'panel-title' }, h('i', { class: 'bar' }), '实时性能')),
    );
    const mBody = h('div', { class: 'panel-body' });
    this.metricsEl = h('div', { 'data-testid': 'metrics' });
    mBody.appendChild(this.metricsEl);
    metricsPanel.appendChild(mBody);

    right.append(approvalPanel, ledgerPanel, metricsPanel);
    left.append(chartPanel, readoutPanel);

    const strip = h('div', { class: 'status-strip', 'data-testid': 'status-strip' });
    this.statusEl = strip;

    const wrap = h('div', { class: 'workspace', 'data-testid': 'workspace' });
    wrap.append(left, right);
    this.root.append(wrap, strip);

    // mode toggle
    const optBtn = toolbar.querySelector('[data-testid=mode-optimized]') as HTMLElement;
    const legBtn = toolbar.querySelector('[data-testid=mode-legacy]') as HTMLElement;
    optBtn.addEventListener('click', () => this.switchMode('optimized', optBtn, legBtn));
    legBtn.addEventListener('click', () => this.switchMode('legacy', optBtn, legBtn));
    if (this.mode === 'legacy') {
      legBtn.classList.add('active');
      optBtn.classList.remove('active');
    }

    // Remove the veil once the chart is resident.
    queueMicrotask(() => veIl.remove());
  }

  private switchMode(mode: 'optimized' | 'legacy', optBtn: HTMLElement, legBtn: HTMLElement): void {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === 'optimized') {
      optBtn.classList.add('active');
      legBtn.classList.remove('active');
    } else {
      legBtn.classList.add('active');
      optBtn.classList.remove('active');
    }
    this.destroyed = false;
    this.controller.destroy();
    this.controller = new ReplayController(this.chartStage, this.cfg, this.seed, mode);
    this.controller.onLanding = (l) => this.onLanding(l);
    this.controller.onReadout = (s) => this.onReadout(s);
    this.controller.onRequest = (i) => this.logEvent('request', i, 'live');
    this.onLanding(this.controller.getInitialLanding());
    this.onReadout(this.controller.getReadoutState());
    this.controller.resetMetrics();
    this.lastLanding = null;
    this.recomputeApproval();
    this.scheduleMetrics();
  }

  // ---- event wiring -------------------------------------------------------

  private onLanding(l: Landing): void {
    this.lastLanding = l;
    this.recomputeApproval();
  }

  private onReadout(s: ReturnType<ReplayController['getReadoutState']>): void {
    if (this.destroyed) return;
    this.logEvent('readout', s.index, s.mode);
    this.renderReadout(s);
  }

  // Event log for verification: proves readouts actually changed during drag
  // and that the last event is the frozen landing value.
  private eventLog: Array<{ t: number; kind: string; index: number; mode?: string }> = [];
  private logEvent(kind: string, index: number, mode?: string): void {
    this.eventLog.push({ t: Math.round(performance.now()), kind, index, mode });
    if (this.eventLog.length > 500) this.eventLog.splice(0, this.eventLog.length - 500);
  }

  private renderReadout(s: ReturnType<ReplayController['getReadoutState']>): void {
    const c = this.cfg;
    const seg = this.lastLanding ? this.lastLanding.segmentNo : 1;
    const cells = [
      ['测点索引', `${s.index}`, ` / ${this.controller.getSeries().n - 1}`],
      ['水压时刻', s.clock, ''],
      ['瞬时水压', `${s.value.toFixed(3)}`, ' MPa'],
      ['管段', segmentId(c.code, seg), `阀组 ${valveGroupId(c.code, seg)}`],
    ];
    const grid = h('div', { class: 'readout' });
    for (const [label, val, unit] of cells) {
      grid.appendChild(
        h(
          'div',
          { class: 'ro-cell' },
          h('div', { class: 'ro-label' }, label),
          h('div', { class: 'ro-value' }, val, unit ? h('span', { class: 'unit' }, unit) : null),
        ),
      );
    }
    const stateEl = document.getElementById('ro-state');
    if (stateEl) {
      clear(stateEl);
      stateEl.appendChild(
        h('span', { class: `badge ${s.mode}` }, s.mode === 'frozen' ? '已定格' : '实时跟随'),
      );
      stateEl.appendChild(
        h('span', { 'data-testid': 'readout-mode', style: 'display:none' }, s.mode),
      );
      stateEl.appendChild(
        h('span', { 'data-testid': 'readout-index', style: 'display:none' }, String(s.index)),
      );
    }
    this.readoutEl.replaceWith(grid);
    this.readoutEl = grid;
  }

  // ---- approval -----------------------------------------------------------

  private recomputeApproval(): void {
    const l = this.lastLanding;
    if (!l) {
      clear(this.approvalEl);
      this.approvalEl.appendChild(h('div', { class: 'metrics-note' }, '拖动时间轴以选择测点。'));
      return;
    }
    // Independently re-derive interlock + crew from config (not from the chart).
    const input = deriveApprovalInput(l);
    const approval = evaluateApproval(input);
    this.lastApproval = approval;
    const cfg = DISTRICT_BY_CODE[l.districtCode];
    const crew = crewStatusFor(l.districtCode, l.segmentNo);

    const reasonsBlock = approval.reasons.length
      ? h(
          'ul',
          { class: 'reasons', 'data-testid': 'approval-reasons' },
          ...approval.reasons.map((r) => h('li', null, r)),
        )
      : null;

    const verdictBox = h(
      'div',
      { class: 'approval-verdict', 'data-testid': 'approval-verdict', 'data-verdict': approval.verdict },
      h(
        'div',
        { class: `verdict-icon ${approval.verdict}` },
        approval.verdict === 'allow' ? '✓' : '⛔',
      ),
      h(
        'div',
        { class: 'verdict-main' },
        h(
          'div',
          { class: `verdict-title ${approval.verdict}` },
          approval.verdict === 'allow' ? '可以签出关阀令' : '已阻断 · 不得签出',
        ),
        h(
          'div',
          { class: 'verdict-sub' },
          `${approval.segment} · ${approval.valveGroup} · 测点 ${l.index} · ${l.clock}`,
        ),
      ),
    );

    const interlock = h(
      'div',
      { class: 'interlock', 'data-testid': 'interlock' },
      h('div', { class: 'il-label' }, '医院专线保供互锁'),
      h(
        'div',
        { class: `il-val ${cfg.hospitalInterlock ? 'il-bad' : 'il-ok'}`, 'data-locked': cfg.hospitalInterlock ? '1' : '0' },
        cfg.hospitalInterlock ? '已开启 · 禁止关阀' : '未开启 · 允许',
      ),
    );
    const crewLock = h(
      'div',
      { class: 'interlock', 'data-testid': 'crew' },
      h('div', { class: 'il-label' }, '抢修阀组班次'),
      h(
        'div',
        { class: `il-val ${crew.full ? 'il-ok' : 'il-bad'}`, 'data-crew': crew.full ? 'full' : 'short' },
        `在岗 ${crew.onShift}/${crew.total} · ${crew.full ? '齐备' : '缺员'}`,
      ),
    );
    const interlocks = h('div', { class: 'interlocks' }, interlock, crewLock);

    const btn = h(
      'button',
      {
        class: 'btn primary',
        'data-testid': 'issue-order',
        disabled: approval.verdict === 'blocked' ? 'disabled' : null,
      },
      approval.verdict === 'allow' ? '签出关阀令' : '缺员/互锁 · 已阻断',
    );
    btn.addEventListener('click', () => this.issueOrder());
    // Explicit alternative to satisfy disabled semantics for keyboard tests.
    btn.setAttribute('aria-disabled', approval.verdict === 'blocked' ? 'true' : 'false');

    clear(this.approvalEl);
    this.approvalEl.append(verdictBox, reasonsBlock ?? h('span'), interlocks, btn);
    void this.lastOrder;
  }

  private issueOrder(): void {
    const l = this.lastLanding;
    const ap = this.lastApproval;
    if (!l || !ap) return;
    if (ap.verdict === 'blocked') return; // hard block, never sign
    const order = this.ledger.issue({
      districtCode: l.districtCode,
      segmentNo: l.segmentNo,
      index: l.index,
      clock: l.clock,
      value: l.value,
      verdict: ap.verdict,
      reasons: ap.reasons,
    });
    this.lastOrder = order;
    this.renderLedger();
    this.renderLastOrderBanner(order);
    this.scheduleMetrics();
  }

  private renderLastOrderBanner(order: Readonly<Order>): void {
    const strip = this.statusEl;
    const note = h(
      'span',
      { 'data-testid': 'last-order-note' },
      `已签出 #${order.id} · ${order.valveGroup} · 测点 ${order.index} · ${order.clock}`,
    );
    const exist = strip.querySelector('[data-testid=last-order-note]');
    if (exist) exist.replaceWith(note);
    else strip.appendChild(note);
  }

  // ---- ledger -------------------------------------------------------------

  private doLookup(): void {
    const raw = this.lookupInput.value.trim();
    const id = Number(raw);
    if (!raw || !Number.isFinite(id)) {
      this.lookupResult.className = 'lookup-result miss';
      this.lookupResult.textContent = '请输入有效的数字令号。';
      return;
    }
    const order = this.ledger.get(id);
    if (!order) {
      this.lookupResult.className = 'lookup-result miss';
      this.lookupResult.textContent = `未找到令号 #${id}（历史老令与已签出新令均可查阅）。`;
      return;
    }
    this.lookupResult.className = 'lookup-result';
    clear(this.lookupResult);
    const isLegacy = order.id < 2000;
    this.lookupResult.append(
      h('div', null, h('span', { class: 'lk-strong' }, `#${order.id}`), isLegacy ? h('span', { class: 'legacy-mark' }, '历史老令 · 只读') : h('span', { class: 'legacy-mark' }, '新令')),
      h('div', null, `阀组 ${order.valveGroup} · 管段 ${segmentId(order.districtCode, order.segmentNo)}`),
      h('div', null, `测点 ${order.index} · ${order.clock} · ${order.value.toFixed(3)} MPa`),
      h('div', null, `判定：${order.verdict === 'allow' ? '允许' : '阻断'}${order.reasons.length ? ' · ' + order.reasons.join('；') : ''}`),
    );
    // Freeze a snapshot for the test to compare later.
    (this.lookupResult as any).__snapshot = JSON.stringify(order);
    (this.lookupResult as any).__snapshotId = order.id;
  }

  private renderLedger(): void {
    const list = this.ledger.list();
    const countEl = document.getElementById('ledger-count');
    if (countEl) countEl.textContent = `${list.length} 条`;
    clear(this.ledgerEl);
    if (!list.length) {
      this.ledgerEl.appendChild(h('div', { class: 'metrics-note' }, '暂无令。'));
      return;
    }
    // newest first, but legacy seed stays visible too
    const sorted = list.slice().sort((a, b) => b.id - a.id);
    for (const o of sorted) {
      const isLegacy = o.id < 2000;
      this.ledgerEl.appendChild(
        h(
          'div',
          { class: 'order-item', 'data-order-id': o.id, 'data-verdict': o.verdict },
          h('div', { class: 'order-id' }, `#${o.id}`),
          h(
            'div',
            { class: 'order-info' },
            h('b', null, o.valveGroup, isLegacy ? h('span', { class: 'legacy-mark' }, '旧') : null),
            h('span', null, `${o.clock} · 测点 ${o.index} · ${o.value.toFixed(3)} MPa`),
          ),
          h('div', { class: `order-tag ${o.verdict}` }, o.verdict === 'allow' ? '允许' : '阻断'),
        ),
      );
    }
  }

  // ---- metrics ------------------------------------------------------------

  private scheduleMetrics(): void {
    if (this.destroyed) return;
    if (this.rafMetrics) return;
    this.rafMetrics = requestAnimationFrame(() => {
      this.rafMetrics = 0;
      this.renderMetrics();
      this.scheduleMetrics();
    });
  }

  private renderMetrics(): void {
    if (this.destroyed) return;
    const m = this.controller.getMetrics();
    this.cb.onMetrics(m);

    const p95Cls = m.latencyP95 <= 16 ? 'ok-val' : m.latencyP95 <= 30 ? 'warn-val' : 'bad-val';
    const ltCls = m.longTaskCount === 0 ? 'ok-val' : 'bad-val';
    const quality = QUALITY_LABEL[m.quality];
    const metricCell = (label: string, val: string, unit: string, cls = '') =>
      h(
        'div',
        { class: 'metric-cell' },
        h('div', { class: 'm-label' }, label),
        h('div', { class: `m-val ${cls}` }, val, unit ? h('span', { class: 'u' }, unit) : null),
      );

    clear(this.metricsEl);
    const grid = h('div', { class: 'metric-grid' });
    grid.append(
      metricCell('拖动延迟 P95', `${m.latencyP95.toFixed(1)}`, ' ms', p95Cls),
      metricCell('采样点', `${m.latencyCount}`, ' 次'),
      metricCell('长任务', `${m.longTaskCount}`, ' 次', ltCls),
      metricCell('最长帧', `${m.longTaskMaxMs.toFixed(0)}`, ' ms', ltCls),
      metricCell('当前渲染', quality, '', m.quality === 'full' ? 'ok-val' : 'warn-val'),
      metricCell('测点索引', `${m.index}`, ` / ${this.controller.getSeries().n - 1}`),
    );
    this.metricsEl.append(
      grid,
      h(
        'div',
        { class: 'metrics-note' },
        h('b', null, '竞态读数牌：'),
        `丢弃过期异步 ${m.staleDropped} · 应用实时 ${m.appliedAsync} · 定格 ${m.appliedFinal}`,
      ),
      h(
        'div',
        { class: 'metrics-note' },
        h('b', null, '渲染策略：'),
        m.mode === 'optimized' ? '视口减点重绘，停手切全精度' : '旧页：同步全量重绘 + 未取消延时牌',
      ),
    );

    // status strip
    const displayIndex = this.controller.getMetrics().index;
    const readout = this.controller.getReadoutState();
    clear(this.statusEl);
    this.statusEl.append(
      h(
        'span',
        null,
        '落点索引 ',
        h('b', { class: 'ok', 'data-testid': 'status-index' }, String(readout.index)),
        ' / 期望 ',
        h('b', { 'data-testid': 'status-expect' }, String(displayIndex)),
        readout.index === displayIndex ? h('span', { class: 'ok' }, ' ✓ 零偏差') : h('span', { class: 'bad' }, ' ✗ 偏差'),
      ),
      h('span', null, '渲染 ', h('b', null, quality)),
      h('span', null, m.mode === 'optimized' ? h('span', { class: 'ok' }, '● 优化路径') : h('span', { class: 'amber' }, '● 旧页基线')),
    );
    void indexToTimeLabel;
  }

  resize(): void {
    this.controller.resize();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafMetrics) cancelAnimationFrame(this.rafMetrics);
    this.controller.destroy();
  }

  // ---- test/automation hooks ---------------------------------------------

  // Exposed on window for the Playwright verification harness.
  expose(): Record<string, unknown> {
    return {
      getMetrics: () => this.controller.getMetrics(),
      getState: () => ({
        landing: this.lastLanding,
        approval: this.lastApproval,
        readout: this.controller.getReadoutState(),
        index: this.controller.getMetrics().index,
        series: {
          n: this.controller.getSeries().n,
          peak: this.controller.getSeries().max,
        },
      }),
      expectedIndexForClientX: (x: number) => this.controller.expectedIndexForClientX(x),
      clientXForIndex: (i: number) => this.controller.clientXForIndex(i),
      ledgerGet: (id: number) => this.ledger.get(id),
      ledgerList: () => this.ledger.list(),
      ledgerSnapshot: (id: number) => this.ledger.snapshotOf(id),
      events: () => this.eventLog.slice(),
      valueAt: (i: number) => this.controller.valueAt(i),
      clockAt: (i: number) => this.controller.clockAt(i),
      resetMetrics: () => this.controller.resetMetrics(),
      legacy: () => this.controller.getLegacyState(),
      mode: this.mode,
      district: this.cfg.code,
    };
  }
}

// The legacy seed orders are shared across workspaces (one ledger per app run).
export function makeLedger(): ValveOrderLedger {
  return new ValveOrderLedger(seedLegacyOrders());
}

export { DISTRICTS, type WorkspaceCallbacks };
