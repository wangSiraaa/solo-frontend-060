import './styles.css';
import { h, clear } from './ui/dom';
import { DISTRICTS, DISTRICT_BY_CODE, crewStatusFor, type DistrictConfig } from './data/districts';

interface MetricsSample {
  mode: string;
  latencyP95: number;
  longTaskCount: number;
}

interface AppDebug {
  districts: () => string[];
  loaded: () => string | null;
  debug: () => unknown;
}

declare global {
  interface Window {
    __APP__?: AppDebug;
    __WORKSPACE__?: () => Record<string, unknown>;
  }
}

const SEED = 20261210;

let ledger: import('./valves/ledger').ValveOrderLedger | null = null;
let current: import('./ui/workspace').Workspace | null = null;
let loadedCode: string | null = null;
let loading = false;

const root = document.getElementById('root')!;

function buildMasthead(): HTMLElement {
  const mark = h('div', { class: 'brand-mark' });
  mark.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="#eafffb" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5c3.6 4.7 6 7.3 6 11a6 6 0 1 1-12 0c0-3.7 2.4-6.3 6-11z" fill="rgba(234,255,251,.12)"/><path d="M9 13.5c.6-1.4 1.8-2 3-2"/></svg>';
  return h(
    'div',
    { class: 'masthead' },
    h(
      'div',
      { class: 'brand' },
      mark,
      h(
        'div',
        null,
        h('h1', null, '供水管网 · 压力回放与关阀审批台'),
        h('p', null, '两万连续水压测点 · 时间轴横扫回放 · 抢修关阀独立联锁审批'),
      ),
    ),
    h(
      'div',
      { class: 'masthead-meta' },
      h('div', { class: 'chip' }, h('i', { class: 'dot' }), '调度源在线'),
      h(
        'div',
        { class: 'chip' },
        h('i', { class: 'dot amber' }),
        h('span', { 'data-testid': 'seed-chip' }, `种子 ${SEED}`),
      ),
      h('div', { class: 'chip' }, h('i', { class: 'dot' }), '20,000 测点 / 4 片区'),
    ),
  );
}

function districtCard(cfg: DistrictConfig, active: boolean): HTMLElement {
  const crew = crewStatusFor(cfg.code, 1); // representative
  const tags: HTMLElement[] = [];
  if (cfg.hospitalInterlock) tags.push(h('span', { class: 'tag red' }, '医院保供互锁'));
  const shortLen = cfg.crewShortSegments.length;
  if (shortLen) tags.push(h('span', { class: 'tag amber' }, `${shortLen} 段缺员`));
  if (!cfg.hospitalInterlock && !shortLen) tags.push(h('span', { class: 'tag green' }, '联锁齐备'));
  void crew;

  const card = h(
    'button',
    { class: `district-card${active ? ' active' : ''}`, 'data-district': cfg.code, 'data-testid': `district-${cfg.code}` },
    h(
      'div',
      { class: 'dc-top' },
      h('span', { class: 'dc-code' }, cfg.code),
      h('span', { class: 'dc-points' }, '5,000 点'),
    ),
    h('div', { class: 'dc-name' }, cfg.name),
    h('div', { class: 'dc-tags' }, ...tags),
  );
  card.addEventListener('click', () => selectDistrict(cfg.code));
  return card;
}

function buildDistrictSection(): HTMLElement {
  const section = h('div', { class: 'section-head' });
  section.append(
    h('h2', null, '供水片区'),
    h('span', { class: 'hint' }, '首访仅列片区 · 点选后按需拉取压力回放包'),
  );
  return section;
}

function renderDistrictGrid(): HTMLElement {
  const grid = h('div', { class: 'district-grid', 'data-testid': 'district-grid' });
  for (const cfg of DISTRICTS) grid.appendChild(districtCard(cfg, cfg.code === loadedCode));
  return grid;
}

function placeholder(text: string, sub: string, spinner = false): HTMLElement {
  return h(
    'div',
    { class: 'placeholder', 'data-testid': 'placeholder' },
    h('strong', null, spinner ? '正在加载' : text),
    h(
      'div',
      { class: 'sub' },
      spinner ? h('i', { class: 'spinner' }) : null,
      sub,
    ),
  );
}

async function selectDistrict(code: string): Promise<void> {
  if (loading) return;
  const cfg = DISTRICT_BY_CODE[code];
  if (!cfg) return;
  if (loadedCode === code && current) return;

  // swap the district grid active state immediately
  const grid = document.querySelector('[data-testid=district-grid]');
  if (grid) {
    for (const el of Array.from(grid.children)) {
      const dc = (el as HTMLElement).dataset.district;
      el.classList.toggle('active', dc === code);
    }
  }

  loading = true;
  const holder = document.getElementById('workspace-holder')!;
  // teardown previous workspace
  if (current) {
    current.destroy();
    current = null;
  }
  clear(holder);
  holder.appendChild(placeholder('', '正在按需拉取压力回放包并生成两万测点…', true));

  try {
    // Lazy-import the replay package only when a district is chosen. The first
    // visit never downloads the 20 000-point interactivity code.
    const [{ Workspace }, seriesMod, ledgerMod] = await Promise.all([
      import('./ui/workspace'),
      import('./data/series'),
      import('./valves/ledger'),
    ]);
    if (!ledger) ledger = new ledgerMod.ValveOrderLedger(ledgerMod.seedLegacyOrders());
    // Ensure the series for this district is solvable from the seed before we
    // mount (service-shaped call; data is generated, never shipped).
    await seriesMod.pressureService.fetchDistrict(code, SEED);

    const ws = new Workspace(holder, cfg, SEED, 'optimized', ledger, {
      onMetrics: () => {},
    });
    current = ws;
    window.__WORKSPACE__ = () => ws.expose();
    loadedCode = code;
  } finally {
    loading = false;
  }
}

function init(): void {
  root.append(buildMasthead(), buildDistrictSection(), renderDistrictGrid());
  const holder = h('div', { id: 'workspace-holder' });
  root.appendChild(
    h('div', null, holder),
  );
  holder.appendChild(
    placeholder(
      '选择供水片区',
      '首访不加载回放包；点选片区后按需拉取两万测点压力回放。',
    ),
  );

  const onResize = () => current?.resize();
  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', () => {
    // keep RAF metrics loop from drifting; workspace re-renders itself
  });

  // automation-facing debug surface (loaded code + district list)
  window.__APP__ = {
    districts: () => DISTRICTS.map((d) => d.code),
    loaded: () => loadedCode,
    debug: () => ({
      loaded: loadedCode,
      district: loadedCode ? DISTRICT_BY_CODE[loadedCode]?.name : null,
      ledgerSize: ledger ? ledger.list().length : 0,
    }),
  };
}

init();

// Public API for tests to (re)select a district deterministically.
(window as any).__selectDistrict = (code: string) => selectDistrict(code);
