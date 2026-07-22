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

test('extension consumes streamed Sina results with a legacy fallback', () => {
  assert.match(popupSource, /FundCore\.consumeNdjson/);
  assert.match(popupSource, /requestLegacySinaEstimates/);
  assert.doesNotMatch(popupSource, /await fillSinaEstimates\(\)/);
});

test('extension commits one completed refresh snapshot', () => {
  const refreshSource = popupSource.slice(
    popupSource.indexOf('async function refreshFunds()'),
    popupSource.indexOf('// ================== 列表渲染与拖拽')
  );
  const callback = refreshSource.match(
    /await FundCore\.consumeNdjson\(response, estimate => \{([\s\S]*?)\n\s*\}\);/
  );
  assert.match(refreshSource, /let pendingFunds =/);
  assert.match(refreshSource, /myFunds = pendingFunds;[\s\S]*renderCurrentFunds\(\)/);
  assert.ok(callback, 'expected the NDJSON callback');
  assert.doesNotMatch(callback[1], /renderCurrentFunds\(\)/);
});

test('extension uses date-aware today estimate checks', () => {
  assert.match(popupSource, /FundCore\.isTodayEstimate\(item\)/);
  assert.match(popupSource, /FundCore\.isTodayEstimate\(f\)/);
});

test('yesterday NAV is not rendered as today intraday performance', () => {
  assert.match(popupSource, /hasTodayEstimate/);
  assert.match(popupSource, /hasTodayEstimate[^\n]*\?[^\n]*profitToday/);
});

test('popup includes an update status element', () => {
  assert.match(htmlSource, /id="update_status"/);
});

test('manifest permits the Worker proxy', () => {
  assert.ok(manifest.host_permissions.includes('https://myfund-sina.laidou-api.workers.dev/*'));
  assert.match(
    manifest.content_security_policy.extension_pages,
    /myfund-sina\.laidou-api\.workers\.dev/
  );
});
