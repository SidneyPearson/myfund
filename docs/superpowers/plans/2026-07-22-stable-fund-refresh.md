# 基金估值稳定刷新 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让扩展和网页在一轮估值刷新完成后一次性更新数字，避免在昨日净值与今日估值之间产生中间跳变。

**Architecture:** `fund-core.js` 集中定义“同一本地日”和“有效今日估值”的判定，并在批量结果缺少盘中估值时保留同日旧值。扩展和网页使用局部 `pendingFunds` 收集批量及新浪结果，只有最新刷新代次完整结束后才原子提交到界面和缓存。

**Tech Stack:** 原生 JavaScript、Chrome Extension Manifest V3、Fetch/Streams API、Node.js `node:test`

## Global Constraints

- 刷新期间卡片和汇总数字保持刷新前画面。
- 只有本地日历日期为当天的 `intraday` 或 `sina` 数据可计入今日收益。
- 隔夜缓存可以保留估值金额，但不得标为今日盘中估值或计入今日收益。
- 部分失败时保留同日旧估值；没有同日旧值时使用昨日净值，今日字段显示 `--`。
- 快速连续刷新时，旧刷新代次不得覆盖新刷新代次。
- 不修改 Worker 协议、持仓存储格式或基金估值算法。

---

### Task 1: 共享日期判定与纯函数合并

**Files:**
- Modify: `fund-core.js:4-60,113-130`
- Test: `tests/fund-core.test.mjs`

**Interfaces:**
- Produces: `FundCore.isTodayEstimate(fund, now?) -> boolean`
- Produces: `FundCore.mergeEstimateIntoFunds(funds, estimate, updatedAt?) -> { funds, merged }`
- Changes: `FundCore.mergeBatchResult(...)` 缺少 `GSZ` 时保留同日旧估值。

- [ ] **Step 1: 写失败测试，覆盖同日保留与隔夜降级**

在 `tests/fund-core.test.mjs` 解构新接口并加入：

```js
const { mergeBatchResult, mergeEstimateIntoFunds, isTodayEstimate,
  consumeNdjson, trendCacheKey } = globalThis.FundCore || {};

function navOnlyBatch(code, nav) {
  return { success: true, data: [{
    FCODE: code, SHORTNAME: '测试基金', GSZ: null, GSZZL: null,
    GZTIME: null, NAV: nav, PDATE: '2026-07-21', NAVCHGRT: -1
  }] };
}

test('batch NAV does not replace a same-day Sina estimate', () => {
  const now = '2026-07-22T06:40:00.000Z';
  const funds = [{ code: '162201', gsz: '6.7410', gszzl: '-4.94',
    dwjz: '7.0913', _source: 'sina', _updatedAt: now }];
  const result = mergeBatchResult(funds, navOnlyBatch('162201', '7.0913'), now);
  assert.equal(result[0].gsz, '6.7410');
  assert.equal(result[0]._source, 'sina');
  assert.equal(result[0]._needsSina, true);
});

test('overnight estimate falls back to official NAV', () => {
  const funds = [{ code: '162201', gsz: '7.60', gszzl: '1.20',
    _source: 'cache', _cachedSource: 'sina',
    _updatedAt: '2026-07-21T06:40:00.000Z' }];
  const result = mergeBatchResult(funds, navOnlyBatch('162201', '7.0913'),
    '2026-07-22T06:40:00.000Z');
  assert.equal(result[0].gsz, '7.0913');
  assert.equal(result[0].gszzl, '');
  assert.equal(result[0]._source, 'nav');
});

test('isTodayEstimate rejects an overnight cache', () => {
  assert.equal(isTodayEstimate({ _source: 'cache', _cachedSource: 'sina',
    _updatedAt: '2026-07-21T23:59:00+08:00' },
    new Date('2026-07-22T00:01:00+08:00')), false);
});
```

- [ ] **Step 2: 运行测试并确认失败**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test tests/fund-core.test.mjs`

Expected: FAIL，`isTodayEstimate` 和 `mergeEstimateIntoFunds` 尚未定义，同日估值仍被 NAV 覆盖。

- [ ] **Step 3: 实现日期判定和纯函数合并**

在 `fund-core.js` 中加入并导出：

```js
function isSameLocalDay(value, now = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  return dayKey(date) === dayKey(now);
}

function estimateSource(fund) {
  return fund?._source === 'cache' ? fund._cachedSource : fund?._source;
}

function isTodayEstimate(fund, now = new Date()) {
  const source = estimateSource(fund);
  return (source === 'intraday' || source === 'sina') &&
    isSameLocalDay(fund?._updatedAt, now);
}

function mergeEstimateIntoFunds(funds, estimate, updatedAt = new Date().toISOString()) {
  if (!estimate?.code || !estimate?.gsz) return { funds, merged: false };
  if (!funds.some(fund => fund.code === estimate.code)) return { funds, merged: false };
  return { merged: true, funds: funds.map(fund => fund.code === estimate.code ? {
    ...fund, ok: true, gsz: String(estimate.gsz),
    gszzl: String(estimate.gszzl ?? ''), gztime: estimate.gztime || '',
    dwjz: estimate.dwjz == null ? fund.dwjz : String(estimate.dwjz),
    jzrq: estimate.jzrq || fund.jzrq || '', _needsSina: false,
    _cachedSource: undefined, _source: 'sina', _updatedAt: updatedAt
  } : fund) };
}
```

在 `mergeBatchResult` 中计算 `keepTodayEstimate = !hasEstimate && isTodayEstimate(fund, new Date(updatedAt))`。为真时保留 `gsz`、`gszzl`、`gztime`、来源和原 `_updatedAt`，仅更新官方 `dwjz`、`jzrq` 并设置 `_needsSina: true`；否则沿用批量估值或昨日净值逻辑。

- [ ] **Step 4: 运行测试并确认通过**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test tests/fund-core.test.mjs`

Expected: 全部 PASS。

- [ ] **Step 5: 提交共享核心**

```bash
git add fund-core.js tests/fund-core.test.mjs
git commit -m "fix: preserve same-day fund estimates"
```

---

### Task 2: 扩展原子刷新与隔夜缓存显示

**Files:**
- Modify: `popup.js:38-80,105-177,212-258,618-636`
- Test: `tests/popup-static.test.mjs`

**Interfaces:**
- Consumes: `FundCore.isTodayEstimate(fund, now?)`
- Consumes: `FundCore.mergeEstimateIntoFunds(funds, estimate, updatedAt?)`
- Changes: `requestLegacySinaEstimates(codes, signal, generation, pendingFunds)` 返回 `{ funds, failures }`。

- [ ] **Step 1: 写失败的原子提交测试**

```js
test('extension commits one completed refresh snapshot', () => {
  const refreshSource = popupSource.slice(
    popupSource.indexOf('async function refreshFunds()'),
    popupSource.indexOf('// ================== 列表渲染与拖拽')
  );
  assert.match(refreshSource, /let pendingFunds =/);
  assert.match(refreshSource, /myFunds = pendingFunds;[\s\S]*renderCurrentFunds\(\)/);
  assert.doesNotMatch(refreshSource,
    /consumeNdjson\([\s\S]*?renderCurrentFunds\(\)[\s\S]*?\);/);
});

test('extension uses date-aware today estimate checks', () => {
  assert.match(popupSource, /FundCore\.isTodayEstimate\(item\)/);
  assert.match(popupSource, /FundCore\.isTodayEstimate\(f\)/);
});
```

- [ ] **Step 2: 运行静态测试并确认失败**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test tests/popup-static.test.mjs`

Expected: FAIL，因为刷新仍在 NDJSON 回调中渲染且没有 `pendingFunds`。

- [ ] **Step 3: 将旧 Worker 回退改为操作快照**

删除依赖全局 `myFunds` 的 `mergeSinaEstimate`。让 `requestLegacySinaEstimates` 使用局部变量：

```js
async function requestLegacySinaEstimates(codes, signal, generation, initialFunds) {
  let failures = 0;
  let pendingFunds = initialFunds;
  await Promise.all(codes.map(async code => {
    try {
      const payload = await FundCore.fetchWithTimeout(`${SINA_PROXY}/?code=${code}`,
        { timeoutMs: 9000, signal, as: 'json' });
      if (generation !== refreshGeneration) return;
      const result = FundCore.mergeEstimateIntoFunds(pendingFunds,
        FundCore.normalizeSinaEstimate(code, payload));
      pendingFunds = result.funds;
      if (!result.merged) failures += 1;
    } catch (error) {
      if (signal.aborted) throw error;
      failures += 1;
    }
  }));
  return { funds: pendingFunds, failures };
}
```

- [ ] **Step 4: 让 `refreshFunds` 只在末尾提交一次**

批量结果后创建 `let pendingFunds = FundCore.mergeBatchResult(myFunds, batch)`。NDJSON 回调只合并到 `pendingFunds`，删除中间的 `renderCurrentFunds()` 和 `saveQuoteCache()`。旧接口回退使用 Step 3 的返回值。全部请求结束且代次仍有效时执行：

```js
myFunds = pendingFunds;
await saveQuoteCache();
renderCurrentFunds();
const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
setUpdateStatus(partialFailure ? '部分估值不可用，已保留最近可用数据' : `已更新 ${now}`,
  partialFailure ? 'warn' : 'ok');
```

批量请求整体失败时保持 `myFunds` 不变，仅更新失败状态。

- [ ] **Step 5: 卡片与汇总改用日期感知判定**

把 `renderList` 和 `calcTotal` 的来源条件分别替换为：

```js
const hasTodayEstimate = FundCore.isTodayEstimate(item);
const hasTodayEstimate = FundCore.isTodayEstimate(f);
```

隔夜缓存来源标签仍显示“缓存”，但涨幅和今日收益为 `--`；总市值和持有收益仍使用缓存金额直到原子提交。

- [ ] **Step 6: 运行扩展及共享测试**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test tests/fund-core.test.mjs tests/popup-static.test.mjs`

Expected: 全部 PASS。

- [ ] **Step 7: 提交扩展修改**

```bash
git add popup.js tests/popup-static.test.mjs
git commit -m "fix: commit extension refresh atomically"
```

---

### Task 3: 网页采用相同刷新语义

**Files:**
- Modify: `index.html:213-340`
- Test: `tests/index-static.test.mjs`

**Interfaces:**
- Consumes: `FundCore.isTodayEstimate`、`FundCore.mergeEstimateIntoFunds`
- Changes: 网页 `requestLegacySinaEstimates` 和 `refreshFunds` 使用局部快照。

- [ ] **Step 1: 写失败的网页原子刷新测试**

```js
test('web page commits one completed refresh snapshot', () => {
  const refreshSource = source.slice(source.indexOf('async function refreshFunds()'),
    source.indexOf('async function init()'));
  assert.match(refreshSource, /let pendingFunds =/);
  assert.match(refreshSource, /myFunds = pendingFunds;[\s\S]*render\(myFunds\)/);
  assert.doesNotMatch(refreshSource,
    /consumeNdjson\([\s\S]*?render\(myFunds\)[\s\S]*?\);/);
});

test('web page checks estimate dates before showing today values', () => {
  assert.match(source, /FundCore\.isTodayEstimate\(/);
});
```

- [ ] **Step 2: 运行测试并确认失败**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test tests/index-static.test.mjs`

Expected: FAIL，因为网页仍逐条合并并渲染新浪结果。

- [ ] **Step 3: 移植快照收集与单次提交**

让网页旧接口回退接收并返回 `pendingFunds`。在 `refreshFunds` 中删除批量阶段和 NDJSON 回调内的 `render(myFunds)`、`saveQuoteCache()`，最新代次完成时统一执行：

```js
myFunds = pendingFunds;
saveQuoteCache();
render(myFunds);
setUpdateStatus(partialFailure ? '部分估值不可用，已保留最近可用数据' :
  `已更新 ${formatRefreshTime(new Date())}`, partialFailure ? 'warn' : 'ok');
```

网页今日涨幅与今日收益统一使用 `FundCore.isTodayEstimate(fund)`。

- [ ] **Step 4: 运行网页及共享测试**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test tests/fund-core.test.mjs tests/index-static.test.mjs`

Expected: 全部 PASS。

- [ ] **Step 5: 提交网页修改**

```bash
git add index.html tests/index-static.test.mjs
git commit -m "fix: commit web refresh atomically"
```

---

### Task 4: 全量回归与手工验收

**Files:**
- Verify: `fund-core.js`, `popup.js`, `index.html`, `manifest.json`, `popup.html`, `tests/*.mjs`
- Modify only if verification exposes a defect: 对应实现文件和测试文件

**Interfaces:**
- Verifies: 扩展和网页共享相同日期及原子提交语义。
- Produces: 无失败测试、无语法错误、刷新期间无中间跳变。

- [ ] **Step 1: 运行全量自动测试**

Run: `/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --test`

Expected: 现有 21 项加新增测试全部 PASS，`fail 0`。

- [ ] **Step 2: 验证语法和补丁格式**

```bash
/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --check fund-core.js
/Users/chentao/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node --check popup.js
git diff --check
```

Expected: 三条命令退出码均为 0，无错误输出。

- [ ] **Step 3: 本地扩展手工验收**

在 `chrome://extensions` 重新加载解压扩展，打开弹窗并记录刷新前数字。点击刷新后确认：

1. “正在更新…”期间总市值、今日收益、累计收益保持不变。
2. “已更新 HH:mm”出现时三项数字只变化一次。
3. 宏利成长混合不再先显示昨日净值金额再跳到新浪估值。
4. 快速连续点击两次刷新，第一次请求的迟到结果不会覆盖第二次结果。

- [ ] **Step 4: 检查工作区并提交必要的最小修复**

Run: `git status --short`

Expected: 若前三个任务提交后没有额外修复，工作区为空。若验收发现问题，只修改对应实现与测试，然后运行全量测试并提交：

```bash
git add fund-core.js popup.js index.html tests
git commit -m "test: cover stable fund refresh"
```
