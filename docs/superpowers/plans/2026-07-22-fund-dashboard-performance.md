# Fund Dashboard Performance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the web dashboard and Chrome extension render cached fund data immediately, refresh valuation data progressively, and avoid repeated heavy history downloads.

**Architecture:** Add a small browser-compatible `FundCore` module for pure mapping, timeout, and NDJSON parsing behavior used by both entries. Keep each entry's existing storage and UI code, while replacing blocking refresh chains with cache-first staged updates. Upgrade the Cloudflare Worker to cache per-code slim results and stream batch results as NDJSON.

**Tech Stack:** Vanilla JavaScript, Chrome Manifest V3, Cloudflare Workers, browser `fetch`/`AbortController`/`ReadableStream`, Node.js built-in test runner.

## Global Constraints

- Preserve all existing fund configuration fields and storage keys.
- Keep `chrome.storage.local` for the extension and `localStorage` for the web page.
- Do not add a framework, bundler, paid API, or quarterly-holdings valuation model.
- Keep the single-code Worker API compatible with `?code=000001`.
- Treat all intraday values as estimates and retain the last valid value on failures.

---

### Task 1: Shared Fund Data Core

**Files:**
- Create: `package.json`
- Create: `fund-core.js`
- Create: `index.js`
- Create: `tests/fund-core.test.mjs`
- Modify: `popup.html:226-229`
- Modify: `index.html:11-18`

**Interfaces:**
- Produces: `globalThis.FundCore.mergeBatchResult(funds, response, updatedAt)`
- Produces: `globalThis.FundCore.fetchWithTimeout(url, options)`
- Produces: `globalThis.FundCore.consumeNdjson(response, onItem)`
- Produces: `globalThis.FundCore.dayKey(date)` and `trendCacheKey(code, date)`
- Consumes: standard browser `fetch`, `AbortController`, `TextDecoder`

- [ ] **Step 1: Add the Node test runner declaration**

```json
{
  "name": "my-funds",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
```

- [ ] **Step 2: Write failing core behavior tests**

Create `tests/fund-core.test.mjs` with tests that import `../fund-core.js` and assert:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import '../fund-core.js';

const { mergeBatchResult, consumeNdjson, trendCacheKey } = globalThis.FundCore;

test('mergeBatchResult keeps cached values and marks missing GSZ for Sina', () => {
  const funds = [{ code: '000001', name: 'cached', gsz: '1.20', _source: 'cache' }];
  const response = {
    success: true,
    data: [{ FCODE: '000001', SHORTNAME: '华夏成长', GSZ: null, GSZZL: null,
      NAV: 1.445, NAVCHGRT: 10.64, PDATE: '2026-07-21', GZTIME: null }]
  };
  const [fund] = mergeBatchResult(funds, response, '2026-07-22T06:00:00.000Z');
  assert.equal(fund.gsz, '1.445');
  assert.equal(fund._needsSina, true);
  assert.equal(fund._source, 'nav');
});

test('mergeBatchResult identifies intraday GSZ without Sina fallback', () => {
  const [fund] = mergeBatchResult([{ code: '510050' }], {
    success: true,
    data: [{ FCODE: '510050', SHORTNAME: '上证50ETF', GSZ: 3.0956,
      GSZZL: 0.49, NAV: 3.0805, NAVCHGRT: 2.11,
      PDATE: '2026-07-21', GZTIME: '2026-07-22 13:48' }]
  }, '2026-07-22T06:00:00.000Z');
  assert.equal(fund._needsSina, false);
  assert.equal(fund._source, 'intraday');
});

test('consumeNdjson emits split lines as they arrive', async () => {
  const encoder = new TextEncoder();
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"code":"000001","gsz":"1.1"}\n{"code":'));
      controller.enqueue(encoder.encode('"320007","error":"timeout"}\n'));
      controller.close();
    }
  }));
  const items = [];
  await consumeNdjson(response, item => items.push(item));
  assert.deepEqual(items.map(item => item.code), ['000001', '320007']);
});

test('trendCacheKey changes with local calendar date', () => {
  assert.equal(trendCacheKey('000001', new Date(2026, 6, 22)), 'fund_trend:000001:2026-07-22');
});
```

- [ ] **Step 3: Run tests and verify failure**

Run: `npm test`

Expected: FAIL because `fund-core.js` and `globalThis.FundCore` do not exist.

- [ ] **Step 4: Implement the shared core**

Create `fund-core.js` as an IIFE that assigns a frozen object to `globalThis.FundCore`. Implement:

```js
function mergeBatchResult(funds, response, updatedAt = new Date().toISOString()) {
  if (!response?.success || !Array.isArray(response.data)) return funds;
  const byCode = Object.fromEntries(response.data.map(item => [item.FCODE, item]));
  return funds.map(fund => {
    const item = byCode[fund.code];
    if (!item) return { ...fund, ok: false };
    const hasEstimate = item.GSZ !== null && item.GSZ !== undefined;
    const nav = item.NAV !== null && item.NAV !== undefined ? String(item.NAV) : fund.dwjz || '';
    return {
      ...fund,
      ok: true,
      name: fund.name || item.SHORTNAME || '',
      fundcode: fund.code,
      gsz: hasEstimate ? String(item.GSZ) : nav,
      gszzl: hasEstimate ? String(item.GSZZL ?? '') : String(item.NAVCHGRT ?? ''),
      gztime: item.GZTIME || '',
      dwjz: nav,
      jzrq: item.PDATE || '',
      _needsSina: !hasEstimate,
      _source: hasEstimate ? 'intraday' : 'nav',
      _updatedAt: updatedAt
    };
  });
}
```

`fetchWithTimeout` must combine an optional caller signal with its own timeout, clear the timer in `finally`, reject non-2xx responses, and return `text`, `json`, or `response` according to `options.as`.

`consumeNdjson` must read `response.body`, preserve incomplete trailing chunks, parse each non-empty line, call `onItem` immediately, and parse a final line without a newline.

`dayKey` must use local year/month/day rather than UTC. `trendCacheKey` must return `fund_trend:${code}:${dayKey(date)}`.

- [ ] **Step 5: Load the core before entry scripts**

In `popup.html`, insert `<script src="fund-core.js"></script>` immediately before `popup.js`.

In `index.html`, change the four head dependency scripts to `defer`; prefer the local `chart.min.js`, `hammer.min.js`, and `chartjs-plugin-zoom.min.js`, leaving Sortable on CDN with `defer`. Mechanically move the existing bottom inline application script into `index.js`, then load `<script defer src="fund-core.js"></script>` followed by `<script defer src="index.js"></script>` after the dependency declarations. Preserve global function declarations so existing inline `onclick` attributes continue to work.

- [ ] **Step 6: Run the tests**

Run: `npm test`

Expected: 4 passing tests.

- [ ] **Step 7: Commit**

```bash
git add package.json fund-core.js index.js tests/fund-core.test.mjs popup.html index.html
git commit -m "refactor: add shared fund data core"
```

---

### Task 2: Slim Cached Streaming Worker

**Files:**
- Modify: `worker.js`
- Create: `tests/worker.test.mjs`

**Interfaces:**
- Consumes: `GET /?code=000001` or `GET /?codes=000001,320007`
- Produces for `code`: JSON estimate object
- Produces for `codes`: `application/x-ndjson` stream, one result per line
- Produces exports for tests: `normalizeCodes(url)`, `extractEstimate(code, payload)`

- [ ] **Step 1: Write failing Worker tests**

Create `tests/worker.test.mjs` and verify:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { normalizeCodes, extractEstimate } from '../worker.js';

test('normalizeCodes validates, deduplicates, and caps codes', () => {
  const url = new URL('https://worker.test/?codes=000001,320007,000001,bad');
  assert.deepEqual(normalizeCodes(url), ['000001', '320007']);
});

test('extractEstimate returns only the latest point and official NAV', () => {
  const result = extractEstimate('000001', { result: { status: { code: 0 }, data: {
    worth: '1.445', worth_date: '2026-07-21',
    networth: [{ pre_nav: '1.50', growthrate: '0.0123', min_time: '13:45' }]
  } } });
  assert.deepEqual(result, {
    code: '000001', gsz: '1.50', gszzl: '1.23', gztime: '13:45',
    dwjz: '1.445', jzrq: '2026-07-21'
  });
});

test('batch request emits one NDJSON result per valid code', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => new Response(JSON.stringify({ result: {
    status: { code: 0 }, data: { worth: '1', worth_date: '2026-07-21',
      networth: [{ pre_nav: url.includes('000001') ? '1.1' : '2.2', growthrate: '0.01', min_time: '13:45' }] }
  } }));
  globalThis.caches = { default: { match: async () => null, put: async () => {} } };
  try {
    const response = await worker.fetch(new Request('https://worker.test/?codes=000001,320007'));
    assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
    const lines = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map(line => line.code).sort(), ['000001', '320007']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
```

- [ ] **Step 2: Run tests and verify failure**

Run: `node --test tests/worker.test.mjs`

Expected: FAIL because the named exports and batch route do not exist.

- [ ] **Step 3: Implement per-code cache and slim extraction**

Refactor `worker.js` to:

- accept a maximum of 30 unique six-digit codes;
- use `https://stock.finance.sina.com.cn/...symbol=${code}` with the existing Referer;
- store each slim JSON result in `caches.default` under an internal URL such as `https://cache.internal/fund/${code}`;
- set `Cache-Control: public, max-age=60` on cached entries;
- wrap each upstream fetch in a 6-second timeout;
- return `{ code, error }` for individual failures without terminating a batch.

For batch requests, start all per-code promises concurrently and construct a `ReadableStream`; attach a `.then()` to each promise and enqueue `${JSON.stringify(result)}\n` when it settles. Close after all promises settle.

- [ ] **Step 4: Run Worker tests**

Run: `node --test tests/worker.test.mjs`

Expected: 3 passing tests.

- [ ] **Step 5: Commit**

```bash
git add worker.js tests/worker.test.mjs
git commit -m "perf: stream slim cached fund estimates"
```

---

### Task 3: Chrome Extension Cache-First Refresh

**Files:**
- Modify: `popup.js`
- Modify: `popup.html`
- Modify: `manifest.json`
- Create: `tests/popup-static.test.mjs`

**Interfaces:**
- Consumes: `FundCore.mergeBatchResult`, `fetchWithTimeout`, `consumeNdjson`
- Reads/writes: `chrome.storage.local` keys `funds` and `fund_quote_cache_v1`
- Produces: immediate cached render plus staged background updates

- [ ] **Step 1: Write static regression tests**

Create `tests/popup-static.test.mjs` that reads `popup.js`, `popup.html`, and `manifest.json` and asserts:

```js
assert.match(popupSource, /renderList\(\);[\s\S]*refreshFunds\(\)/);
assert.match(popupSource, /FundCore\.consumeNdjson/);
assert.doesNotMatch(popupSource, /await fillSinaEstimates\(\)/);
assert.match(htmlSource, /id="update_status"/);
assert.ok(manifest.host_permissions.includes('https://myfund-sina.laidou-api.workers.dev/*'));
assert.match(manifest.content_security_policy.extension_pages, /myfund-sina\.laidou-api\.workers\.dev/);
```

- [ ] **Step 2: Run the test and verify failure**

Run: `node --test tests/popup-static.test.mjs`

Expected: FAIL on immediate render, status element, and Worker permissions.

- [ ] **Step 3: Add extension cache hydration and status UI**

Add a compact `<div id="update_status">` below the header. In `initApp`, read `funds` and `fund_quote_cache_v1`, merge cached fields by code, call `renderList()` and `calcTotal()` immediately, hide the loading element, then call `refreshFunds()` without awaiting it.

Add these state values in `popup.js`:

```js
let refreshController = null;
let refreshGeneration = 0;
const QUOTE_CACHE_KEY = 'fund_quote_cache_v1';
```

Implement `setUpdateStatus(text, tone)`, `saveQuoteCache()`, and `isCurrentRefresh(generation)`.

- [ ] **Step 4: Replace the blocking refresh chain**

`refreshFunds` must abort the old controller, increment the generation, request the primary batch endpoint with a 4-second timeout, and try the fallback endpoint with another 4-second timeout only if needed. After a valid batch response:

1. Merge through `FundCore.mergeBatchResult`.
2. Render and save the quote cache immediately.
3. Gather `_needsSina` codes.
4. Fetch `SINA_PROXY/?codes=...` as a response.
5. Feed it to `FundCore.consumeNdjson`; for each valid item, merge only that fund, render totals, and save cache if the generation is still current.

The `finally` block must set either `已更新 HH:mm`, `部分估值不可用，已显示最近数据`, or `更新失败，已显示缓存数据` and must never clear usable data.

- [ ] **Step 5: Prevent refresh races and preserve cache on edits**

Change the refresh button handler to `refreshFunds`. Keep `saveToStorage()` limited to configuration fields, but never delete the separate quote cache. When a fund is deleted, remove its cache entry. When the code changes, the old code cache must not be applied to the new code.

- [ ] **Step 6: Add Worker permissions**

Add `https://myfund-sina.laidou-api.workers.dev/*` to `host_permissions` and the origin to CSP `connect-src`.

- [ ] **Step 7: Run tests and syntax checks**

Run: `npm test`

Expected: all core, Worker, and popup tests pass.

Run: `node --check popup.js && node --check fund-core.js && node --check worker.js`

Expected: exit 0 with no output.

- [ ] **Step 8: Commit**

```bash
git add popup.js popup.html manifest.json tests/popup-static.test.mjs
git commit -m "perf: make extension refresh cache first"
```

---

### Task 4: Web Dashboard Cache-First Refresh

**Files:**
- Modify: `index.html`
- Modify: `index.js`
- Create: `tests/index-static.test.mjs`

**Interfaces:**
- Consumes: `FundCore.mergeBatchResult`, `fetchWithTimeout`, `consumeNdjson`
- Reads/writes: existing `my_fund_pro_v2` plus new `my_fund_quote_cache_v1`
- Produces: immediate cached render and progressive background refresh

- [ ] **Step 1: Write static web regression tests**

Create `tests/index-static.test.mjs` that reads both `index.html` and `index.js`, then asserts:

- loads local Chart.js, Hammer.js, and zoom plugin with `defer`;
- contains `id="update_status"`;
- `index.js` defines `QUOTE_CACHE_KEY = 'my_fund_quote_cache_v1'`;
- `index.js` calls `render(myFunds)` before starting `refreshFunds()`;
- `index.js` uses `FundCore.consumeNdjson`;
- does not contain the old 10-second and 15-second `Promise.race` fallback timers;
- guards Sortable initialization with `if (window.Sortable)`.

- [ ] **Step 2: Run the test and verify failure**

Run: `node --test tests/index-static.test.mjs`

Expected: FAIL on the new staged flow and removed long timers.

- [ ] **Step 3: Implement cached initial render**

Read the quote-cache object after reading configured funds, merge by code, render immediately, then start `refreshFunds()`. Preserve the empty-state behavior when no funds exist.

Add a status element below the header and use the same four status messages as the extension.

- [ ] **Step 4: Implement staged web refresh**

Replace `initData`, `fetchAllFunds`, and `fillSinaWeb` with the same generation/abort flow used by the extension. Use 4-second primary and fallback timeouts, render immediately after batch data, and consume the Worker NDJSON stream progressively.

All successful quote merges must update `my_fund_quote_cache_v1`; configuration saves must continue writing only `my_fund_pro_v2`.

- [ ] **Step 5: Preserve optional drag sorting**

Only construct `new Sortable(...)` when `window.Sortable` exists. If the CDN script is unavailable, keep list rendering, editing, charts, and refresh functional.

- [ ] **Step 6: Run tests**

Run: `npm test`

Expected: all tests pass.

- [ ] **Step 7: Commit**

```bash
git add index.html index.js tests/index-static.test.mjs
git commit -m "perf: make web dashboard refresh progressively"
```

---

### Task 5: Daily Historical Trend Cache

**Files:**
- Modify: `popup.js:279-303`
- Modify: `index.js` (`fetchTrendJsonp` and `openChart`)
- Create: `tests/trend-cache-static.test.mjs`

**Interfaces:**
- Consumes: `FundCore.trendCacheKey(code, date)`
- Extension storage key prefix: `fund_trend:` in `chrome.storage.local`
- Web storage key prefix: `fund_trend:` in `localStorage`
- Produces: cached parsed `Data_netWorthTrend` arrays

- [ ] **Step 1: Write failing trend-cache tests**

Create a static regression test asserting both entries:

```js
assert.match(popupSource, /FundCore\.trendCacheKey/);
assert.match(indexJsSource, /FundCore\.trendCacheKey/);
assert.doesNotMatch(popupSource, /pingzhongdata\/\$\{fund\.code\}\.js\?t=/);
assert.doesNotMatch(indexJsSource, /pingzhongdata\/\$\{code\}\.js\?t=/);
assert.doesNotMatch(popupSource, /http:\/\/fund\.eastmoney\.com\/pingzhongdata/);
```

- [ ] **Step 2: Run and verify failure**

Run: `node --test tests/trend-cache-static.test.mjs`

Expected: FAIL because both entries append `Date.now()` and the extension uses HTTP.

- [ ] **Step 3: Implement extension trend caching**

Before fetching, compute the daily key and read it from `chrome.storage.local`. If it contains a non-empty array, use it immediately. Otherwise fetch the HTTPS URL without a timestamp, parse the trend, save it under the daily key, and delete other `fund_trend:${code}:` keys.

- [ ] **Step 4: Implement web trend caching**

Use the same daily key in `localStorage`. Store JSON only after successful parsing. Remove older keys for the same code after writing. Ensure JSONP script nodes are removed on success and failure.

- [ ] **Step 5: Run all tests and checks**

Run: `npm test`

Expected: all tests pass.

Run: `git diff --check`

Expected: exit 0.

- [ ] **Step 6: Commit**

```bash
git add popup.js index.js tests/trend-cache-static.test.mjs
git commit -m "perf: cache daily fund trend data"
```

---

### Task 6: End-to-End Verification and Documentation

**Files:**
- Modify: `README.md`
- Modify if defects are found: `fund-core.js`, `worker.js`, `popup.js`, `popup.html`, `index.html`, `index.js`, `manifest.json`

**Interfaces:**
- Verifies the complete cache-first and hybrid-source flow.

- [ ] **Step 1: Run the complete automated suite**

Run: `npm test`

Expected: all tests pass with zero failures.

Run: `node --check fund-core.js && node --check worker.js && node --check popup.js && node --check index.js`

Expected: exit 0.

- [ ] **Step 2: Start a local static server**

Run: `python3 -m http.server 8765`

Expected: server listens on `http://127.0.0.1:8765`.

- [ ] **Step 3: Verify the web page in a browser**

Open `http://127.0.0.1:8765/index.html` and verify:

- cached cards appear before network refresh finishes;
- the status moves from `正在更新…` to a terminal state;
- ETF results do not invoke the Worker fallback;
- active-fund Worker lines update cards without freezing the UI;
- repeated refresh clicks leave only the newest response active;
- edit/save/delete and drag sorting still work;
- the second opening of a chart on the same date performs no trend download.

- [ ] **Step 4: Verify the extension manually**

Load the unpacked extension, open its popup twice, and verify cached immediate rendering, Worker access without CSP errors, progressive updates, editing, totals, and trend-cache reuse.

- [ ] **Step 5: Measure representative endpoints**

Use browser Network timing or `curl -w` to record the primary batch response time, Worker batch time, Worker response bytes, and history first/cached load behavior. Confirm the Worker response contains only slim estimate fields rather than the upstream `networth` array.

- [ ] **Step 6: Document behavior and deployment**

Update `README.md` with:

- cache-first behavior and status meanings;
- valuation-source caveat;
- the requirement to deploy the updated `worker.js` with `wrangler deploy` before relying on the batch route;
- `npm test` as the validation command.

- [ ] **Step 7: Inspect the final diff**

Run: `git diff --check && git status --short`

Expected: no whitespace errors and only intended files changed.

- [ ] **Step 8: Commit final verification changes**

```bash
git add README.md fund-core.js worker.js popup.js popup.html index.html index.js manifest.json tests package.json
git commit -m "docs: document optimized valuation refresh"
```
