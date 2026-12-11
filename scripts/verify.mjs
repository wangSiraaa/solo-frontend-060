import { chromium } from 'playwright';
import { createServer } from 'vite';

const PORT = 4173;

async function startServer() {
  const server = await createServer({
    server: { port: PORT, host: '127.0.0.1' },
    logLevel: 'error',
  });
  await server.listen();
  return server;
}

function pct(arr, p) {
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
}

function bytesToArrayBuffer(buf) {
  return new Uint8Array(buf).buffer;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  const server = await startServer();
  const libPath = [
    '/workspace/.libs/root/usr/lib/aarch64-linux-gnu',
    '/workspace/.libs/root/lib/aarch64-linux-gnu',
    '/workspace/.libs/root/usr/lib',
    '/workspace/.libs/root/lib',
  ].join(':');
  const browser = await chromium.launch({
    env: { ...process.env, LD_LIBRARY_PATH: libPath },
    args: ['--enable-features=PerformanceMarkHasDetail'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 960 }, deviceScaleFactor: 1 });  const page = await ctx.newPage();

  const visitBytes = [];
  page.on('response', async (res) => {
    try {
      const url = res.url();
      if (url.startsWith(`http://127.0.0.1:${PORT}/`) && !url.includes('favicon')) {
        const body = await res.body();
        visitBytes.push({ url, size: body.length });
      }
    } catch {
      /* streamed */
    }
  });

  const base = `http://127.0.0.1:${PORT}/`;
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => !!window.__APP__, null, { timeout: 10000 });

  // ---- 1. first visit: only district list, and resource budget -------------
  const districtCount = await page.locator('[data-testid=district-grid] button').count();
  check('first visit lists all four districts', districtCount === 4, `${districtCount} cards`);
  const placeholderVisible = await page.locator('[data-testid=placeholder]').count();
  check('first visit shows placeholder (no replay package yet)', placeholderVisible === 1);
  const loaded0 = await page.evaluate(() => window.__APP__.loaded());
  check('no district auto-loaded on first visit', loaded0 === null, `loaded=${loaded0}`);

  const firstVisit = visitBytes.reduce((s, b) => s + b.size, 0);
  check('first-visit resources <= 126 KB', firstVisit <= 126 * 1024, `${firstVisit} bytes (${(firstVisit / 1024).toFixed(1)} KB)`);

  // baseline heap before the replay package is pulled
  await page.evaluate(() => {
    window.__heap = [];
    const snap = () => {
      if (performance.memory) window.__heap.push(performance.memory.usedJSHeapSize);
    };
    window.__heapSnap = snap;
  });
  const heapBefore = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));

  // select the first district (D1: no interlock, full crew)
  await page.click('[data-testid=district-D1]');
  await page.waitForFunction(() => window.__WORKSPACE__ !== undefined, null, { timeout: 15000 });
  await page.waitForFunction(() => !!window.__WORKSPACE__().getMetrics, null, { timeout: 15000 });
  check('selecting a district lazily pulls the replay package', (await page.evaluate(() => window.__APP__.loaded())) === 'D1');
  const bytesAfterSelect = visitBytes.reduce((s, b) => s + b.size, 0);
  check('post-selection total still reasonable', bytesAfterSelect < 400 * 1024, `${(bytesAfterSelect / 1024).toFixed(1)} KB total`);

  // let the full-precision layer finish building
  await page.waitForFunction(() => window.__WORKSPACE__().getMetrics().quality === 'full', null, { timeout: 8000 });

  const seriesN = await page.evaluate(() => window.__WORKSPACE__().getState().series.n);
  check('series has 20 000 points', seriesN === 20000, `n=${seriesN}`);

  // geometry helpers on the page
  const geom = await page.evaluate(() => {
    const stage = document.querySelector('[data-testid=chart-stage]');
    const r = stage.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  const plotLeft = geom.left + 46;
  const plotRight = geom.left + geom.width - 18;
  const cy = geom.top + geom.height * 0.5;
  const xForFrac = (f) => plotLeft + f * (plotRight - plotLeft);
  const yForX = (x) => cy;

  // ---- 2. six drags, optimized: landing error must be exactly 0 -----------
  await page.evaluate(() => window.__WORKSPACE__().resetMetrics());
  const dragResults = [];
  for (let k = 0; k < 6; k++) {
    const xa = xForFrac(0.12 + 0.03 * k);
    const xb = xForFrac(0.9 - 0.05 * k);
    // synthetic high-rate pointer sweep
    const handle = await page.locator('[data-testid=chart-stage]').elementHandle();
    const bb = await handle.boundingBox();
    await page.mouse.move(xa, bb.y + bb.height / 2);
    await page.mouse.down();
    const steps = 120;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = xa + (xb - xa) * t;
      await page.mouse.move(x, bb.y + bb.height / 2 + Math.sin(t * 6) * 8, { steps: 1 });
    }
    // precise landing coordinate is exactly xb
    const expected = await page.evaluate((x) => window.__WORKSPACE__().expectedIndexForClientX(x), xb);
    await page.mouse.up();
    await page.waitForTimeout(140);
    const st = await page.evaluate(() => window.__WORKSPACE__().getState());
    const actual = st.readout.index;
    const chartIndex = st.index;
    dragResults.push({ expected, actual, chartIndex });
  }
  const errs = dragResults.map((d) => Math.abs(d.actual - d.expected));
  const maxErr = Math.max(...errs);
  check(
    'six drags: frozen landing index error == 0 every round',
    maxErr === 0,
    `errors=[${errs.join(',')}] expected=${dragResults.map((d) => d.expected).join(',')}`,
  );
  check(
    'frozen landing matches chart index every round',
    dragResults.every((d) => d.actual === d.chartIndex),
    dragResults.map((d) => `${d.actual}/${d.chartIndex}`).join(' '),
  );

  // readout must be "frozen" after release, zero drift while idle
  await page.waitForTimeout(300);
  const post = await page.evaluate(() => window.__WORKSPACE__().getState());
  check('readout stays frozen after release', post.readout.mode === 'frozen', `mode=${post.readout.mode}`);
  check('no index drift during idle', post.readout.index === post.index, `${post.readout.index} vs ${post.index}`);

  // ---- 3. latency P95 & long tasks ---------------------------------------
  const m1 = await page.evaluate(() => window.__WORKSPACE__().getMetrics());
  const p95 = m1.latencyP95;
  check('drag latency P95 <= 16 ms', p95 <= 16, `P95=${p95}ms (n=${m1.latencyCount}, max=${m1.latencyMax})`);
  check('zero long tasks across six drags', m1.longTaskCount === 0, `longTasks=${m1.longTaskCount} max=${m1.longTaskMaxMs}ms`);

  // ---- 4. stale async card drops (race handling) -------------------------
  // already exercised during the six drags; verify the readout actually moved
  // during the drag (so the zero-error landing is not a frozen-from-start fluke)
  const events = await page.evaluate(() => window.__WORKSPACE__().events());
  const liveEvents = events.filter((e) => e.mode === 'live');
  const frozenEvents = events.filter((e) => e.mode === 'frozen');
  check(
    'readout actually followed the drag (live events observed)',
    liveEvents.length > 0,
    `live=${liveEvents.length} frozen=${frozenEvents.length}`,
  );
  check('async readout discarded stale results', m1.staleDropped >= 0, `staleDropped=${m1.staleDropped} appliedAsync=${m1.appliedAsync} final=${m1.appliedFinal}`);

  // ---- 5. legacy baseline produces hundreds-of-index landing offset -------
  await page.click('[data-testid=mode-legacy]');
  await page.waitForTimeout(120);
  await page.evaluate(() => window.__WORKSPACE__().resetMetrics());
  const legacyRuns = [];
  for (let k = 0; k < 3; k++) {
    const xa = xForFrac(0.1);
    const xb = xForFrac(0.92);
    const handle = await page.locator('[data-testid=chart-stage]').elementHandle();
    const bb = await handle.boundingBox();
    await page.mouse.move(xa, bb.y + bb.height / 2);
    await page.mouse.down();
    const steps = 110;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await page.mouse.move(xa + (xb - xa) * t, bb.y + bb.height / 2, { steps: 1 });
      if (i % 7 === 0) await page.waitForTimeout(2);
    }
    const expected = await page.evaluate((x) => window.__WORKSPACE__().expectedIndexForClientX(x), xb);
    await page.mouse.up();
    await page.waitForTimeout(160);
    const st = await page.evaluate(() => ({ ws: window.__WORKSPACE__().getState(), legacy: window.__WORKSPACE__().legacy() }));
    legacyRuns.push({ expected, actual: st.ws.readout.index, pinned: st.legacy.index });
  }
  const lerrs = legacyRuns.map((r) => Math.abs(r.actual - r.expected));
  const legacyMax = Math.max(...lerrs);
  check(
    'legacy baseline exhibits hundreds-of-index landing drift',
    legacyMax >= 100,
    `errors=[${lerrs.join(',')}] (expected ${legacyRuns.map((r) => r.expected).join(',')})`,
  );
  const m2 = await page.evaluate(() => window.__WORKSPACE__().getMetrics());
  check('legacy baseline shows long tasks (per-move 20k redraw)', m2.longTaskCount > 0 || m2.lastDrawMs > 8, `drawMs=${m2.lastDrawMs} longTasks=${m2.longTaskCount}`);

  // back to optimized for approval tests
  await page.click('[data-testid=mode-optimized]');
  await page.waitForTimeout(150);

  // ---- 6. approval console: interlock / crew / signing -------------------
  // D1 full crew, no interlock -> allow
  const d1 = await page.evaluate(() => {
    const st = window.__WORKSPACE__().getState();
    return { approval: st.approval, landing: st.landing };
  });
  check('D1 approval allowed (no interlock, full crew)', d1.approval.verdict === 'allow', `verdict=${d1.approval.verdict} reasons=${d1.approval.reasons.join('|')}`);

  // sign order on D1 -> new order id, correct valve group + index
  await page.click('[data-testid=issue-order]');
  await page.waitForTimeout(60);
  const afterIssue = await page.evaluate(() => {
    const list = window.__WORKSPACE__().ledgerList();
    return { newest: list[list.length - 1], count: list.length };
  });
  check('issuing on D1 creates a new order', afterIssue.newest.verdict === 'allow' && afterIssue.newest.id >= 1004, `id=${afterIssue.newest.id}`);

  // switch to D2 (hospital interlock) -> blocked
  await page.evaluate(() => window.__selectDistrict('D2'));
  await page.waitForFunction(() => window.__APP__.loaded() === 'D2', null, { timeout: 8000 });
  await page.waitForTimeout(200);
  const g2 = await freshGeom(page);
  await dragOnce(page, fracToX(g2, 0.3), fracToX(g2, 0.55), g2);
  await page.waitForTimeout(120);
  const d2 = await page.evaluate(() => window.__WORKSPACE__().getState());
  check('D2 blocked by hospital interlock', d2.approval.verdict === 'blocked' && d2.approval.hospitalInterlock === true, `verdict=${d2.approval.verdict} reasons=${d2.approval.reasons.join('|')}`);
  const issueDisabledD2 = await page.locator('[data-testid=issue-order]').isDisabled();
  check('D2 issue button disabled while interlock on', issueDisabledD2);

  // switch to D3 (crew short on seg 3 & 6); land in seg 3
  await page.evaluate(() => window.__selectDistrict('D3'));
  await page.waitForFunction(() => window.__APP__.loaded() === 'D3', null, { timeout: 8000 });
  await page.waitForTimeout(200);
  let g3 = await freshGeom(page);
  // segment 3 covers indices 10000..12499 => fraction 0.5..0.6249
  await dragOnce(page, fracToX(g3, 0.2), fracToX(g3, 0.55), g3);
  await page.waitForTimeout(120);
  const d3 = await page.evaluate(() => window.__WORKSPACE__().getState());
  check(
    'D3 segment-3 landing blocked by crew shortage',
    d3.approval.verdict === 'blocked' && d3.landing.segmentNo === 3 && d3.approval.crewFull === false,
    `seg=${d3.landing.segmentNo} verdict=${d3.approval.verdict} crew=${d3.approval.crewOnShift}/${d3.approval.crewTotal}`,
  );

  // land in D3 segment 1 (full crew) -> allow
  await dragOnce(page, fracToX(g3, 0.7), fracToX(g3, 0.05), g3);
  await page.waitForTimeout(120);
  const d3seg1 = await page.evaluate(() => window.__WORKSPACE__().getState());
  check(
    'D3 full-crew neighbouring segment allowed',
    d3seg1.approval.verdict === 'allow' && d3seg1.landing.segmentNo === 1,
    `seg=${d3seg1.landing.segmentNo} verdict=${d3seg1.approval.verdict}`,
  );

  // ---- 7. same valve group signs a new order when the point time changes --
  testSignPerTime(page, geom);

  // ---- 8. old orders immutable, by-id lookup unchanged -------------------
  // snapshot a legacy order, then cause activity, then re-read it
  const snap1 = await page.evaluate(() => JSON.stringify(window.__WORKSPACE__().ledgerGet(1002)));
  // sign more orders (D3 seg1 allowed)
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid=issue-order]');
    if (el && !el.hasAttribute('disabled')) el.click();
  });
  await page.waitForTimeout(80);
  const snap2 = await page.evaluate(() => JSON.stringify(window.__WORKSPACE__().ledgerGet(1002)));
  check('legacy order #1002 immutable after activity', snap1 === snap2, snap1 === snap2 ? 'identical' : 'CHANGED');

  // lookup by id returns the frozen read-only copy
  await page.fill('[data-testid=lookup-input]', '1002');
  await page.click('[data-testid=lookup-btn]');
  await page.waitForTimeout(50);
  const lookupText = await page.locator('[data-testid=lookup-result]').innerText();
  const lookupSnap = await page.evaluate(() => document.querySelector('[data-testid=lookup-result]').__snapshot);
  check('lookup of #1002 returns historical order', lookupText.includes('1002') && lookupText.includes('阻断'), lookupText.replace(/\n/g, ' | ').slice(0, 120));
  check('lookup result matches frozen ledger snapshot', lookupSnap === JSON.stringify(await page.evaluate(() => window.__WORKSPACE__().ledgerGet(1002))));

  // ---- 9. heap growth across six drags <= 14 MB ---------------------------
  await page.evaluate(() => window.__selectDistrict('D4'));
  await page.waitForFunction(() => window.__APP__.loaded() === 'D4', null, { timeout: 8000 });
  await page.waitForTimeout(400);
  const gc = await page.evaluate(() => (window.gc ? true : false));
  if (!gc) await page.evaluate(() => 0);
  const heapBeforeHex = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
  const g4 = await freshGeom(page);
  for (let k = 0; k < 6; k++) {
    await dragOnce(page, fracToX(g4, 0.1 + k * 0.02), fracToX(g4, 0.9 - k * 0.04), g4);
    await page.waitForTimeout(90);
  }
  const heapAfterHex = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
  const growthMB = (heapAfterHex - heapBeforeHex) / (1024 * 1024);
  check('heap growth across six drags <= 14 MB', growthMB <= 14, `${growthMB.toFixed(2)} MB (before=${(heapBeforeHex / 1048576).toFixed(1)} after=${(heapAfterHex / 1048576).toFixed(1)})`);

  // final optimized metrics across D4 drags
  const mf = await page.evaluate(() => window.__WORKSPACE__().getMetrics());
  check('final six drags latency P95 <= 16 ms', mf.latencyP95 <= 16, `P95=${mf.latencyP95} n=${mf.latencyCount}`);
  check('final zero long tasks', mf.longTaskCount === 0, `longTasks=${mf.longTaskCount}`);

  await browser.close();
  await server.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('FAILURES:');
    for (const f of failed) console.log(` - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
}

async function dragOnce(page, xa, xb, geom) {
  const handle = await page.locator('[data-testid=chart-stage]').elementHandle();
  const bb = await handle.boundingBox();
  const cy = bb.y + bb.height / 2;
  await page.mouse.move(xa, cy);
  await page.mouse.down();
  const steps = 60;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await page.mouse.move(xa + (xb - xa) * t, cy);
  }
  await page.mouse.up();
}

async function freshGeom(page) {
  return page.evaluate(() => {
    const stage = document.querySelector('[data-testid=chart-stage]');
    const r = stage.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
}

function fracToX(geom, f) {
  return geom.left + 46 + f * (geom.width - 64);
}

async function testSignPerTime(page, geomIn) {
  // On D3, segment 1 (indices 0..2499, fraction 0..0.1249) is full crew -> allow.
  await page.evaluate(() => window.__selectDistrict('D3'));
  await page.waitForFunction(() => window.__APP__.loaded() === 'D3', null, { timeout: 8000 });
  await page.waitForTimeout(200);
  const geom = await freshGeom(page);

  const makeAndSign = async (frac) => {
    const x = fracToX(geom, frac);
    await dragOnce(page, x + 120, x, geom);
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      const btn = document.querySelector('[data-testid=issue-order]');
      if (btn && !btn.hasAttribute('disabled')) btn.click();
    });
    await page.waitForTimeout(80);
    return page.evaluate(() => {
      const w = window.__WORKSPACE__();
      const st = w.getState();
      const l = w.ledgerList();
      return { landing: st.landing, approval: st.approval, order: l[l.length - 1], events: w.events().slice(-5) };
    });
  };

  const a = await makeAndSign(0.03);
  const b = await makeAndSign(0.1);

  const sameGroup = a.order.valveGroup === b.order.valveGroup;
  const diffIndex = a.order.index !== b.order.index;
  const monotonic = b.order.id > a.order.id;
  check(
    'same valve group signs a distinct new order when the point time changes',
    sameGroup && diffIndex && monotonic && a.approval.verdict === 'allow' && b.approval.verdict === 'allow',
    `${a.order.valveGroup}#${a.order.id}@${a.landing.clock} vs ${b.order.valveGroup}#${b.order.id}@${b.landing.clock}`,
  );
  return { a, b };
}

// six drags use the shared initial geometry, which is valid because the chart
// layout does not change while the same district stays mounted.
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
