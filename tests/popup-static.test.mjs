import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [popupSource, htmlSource, manifestSource] = await Promise.all([
  readFile(new URL('../popup.js', import.meta.url), 'utf8'),
  readFile(new URL('../popup.html', import.meta.url), 'utf8'),
  readFile(new URL('../manifest.json', import.meta.url), 'utf8')
]);
const manifest = JSON.parse(manifestSource);

test('extension hydrates and renders before background refresh', () => {
  assert.match(popupSource, /QUOTE_CACHE_KEY\s*=\s*'fund_quote_cache_v1'/);
  assert.match(popupSource, /renderList\(\);[\s\S]*refreshFunds\(\)/);
});

test('extension requests Sina estimates directly without the slow Worker detour', () => {
  assert.match(popupSource, /stock\.finance\.sina\.com\.cn\/fundInfo\/api\/openapi\.php/);
  assert.match(popupSource, /requestDirectSinaEstimates/);
  assert.doesNotMatch(popupSource, /SINA_PROXY/);
  assert.doesNotMatch(popupSource, /FundCore\.consumeNdjson/);
});

test('extension races Tencent and Eastmoney for listed ETF market quotes', () => {
  assert.match(popupSource, /qt\.gtimg\.cn\/q=/);
  assert.match(popupSource, /push2\.eastmoney\.com\/api\/qt\/ulist\.np\/get/);
  assert.match(popupSource, /fltt=2&invt=2/);
  assert.match(popupSource, /requestExchangeQuotes/);
  assert.match(popupSource, /Promise\.any\(attempts\)/);
});

test('extension loads listed ETF quotes alongside the fund batch and merges once', () => {
  assert.match(popupSource, /const exchangePromise =/);
  assert.match(popupSource, /FundCore\.mergeExchangeQuotes/);
  assert.match(popupSource, /case 'exchange': return '场内行情'/);
  assert.match(popupSource, /case 'official': return '正式净值'/);
});

test('extension refreshes cleared funds while excluding them from totals', () => {
  assert.match(popupSource, /filter\(fund => \/\^\\d\{6\}\$\/\.test\(fund\.code\)\)/);
  assert.doesNotMatch(popupSource, /filter\(fund => \(parseFloat\(fund\.share\) \|\| 0\) > 0\)/);
  assert.match(popupSource, /if\(share > 0\)/);
});

test('extension commits one completed refresh snapshot', () => {
  const refreshSource = popupSource.slice(
    popupSource.indexOf('async function refreshFunds()'),
    popupSource.indexOf('// ================== 列表渲染与拖拽')
  );
  assert.match(refreshSource, /let pendingFunds =/);
  assert.match(refreshSource, /myFunds = pendingFunds;[\s\S]*renderCurrentFunds\(\)/);
  assert.equal((refreshSource.match(/renderCurrentFunds\(\)/g) || []).length, 1);
});

test('extension uses date-aware today estimate checks', () => {
  assert.match(popupSource, /FundCore\.isTodayEstimate\(item\)/);
  assert.match(popupSource, /FundCore\.isTodayEstimate\(f\)/);
});

test('yesterday NAV is not rendered as today intraday performance', () => {
  assert.match(popupSource, /hasTodayEstimate/);
  assert.match(popupSource, /hasTodayEstimate[^\n]*\?[^\n]*profitToday/);
  assert.match(popupSource, /FundCore\.estimateDayProfit\(item, share\)/);
  assert.match(popupSource, /FundCore\.estimateDayProfit\(f, share\)/);
});

test('popup includes an update status element', () => {
  assert.match(htmlSource, /id="update_status"/);
});

test('manifest permits direct Sina requests', () => {
  assert.ok(manifest.host_permissions.includes('https://stock.finance.sina.com.cn/*'));
  assert.match(
    manifest.content_security_policy.extension_pages,
    /stock\.finance\.sina\.com\.cn/
  );
});

test('manifest permits both listed ETF quote providers', () => {
  assert.ok(manifest.host_permissions.includes('https://qt.gtimg.cn/*'));
  assert.ok(manifest.host_permissions.includes('https://push2.eastmoney.com/*'));
  assert.match(manifest.content_security_policy.extension_pages, /qt\.gtimg\.cn/);
  assert.match(manifest.content_security_policy.extension_pages, /push2\.eastmoney\.com/);
});
