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

test('extension consumes progressive Sina results without blocking batch render', () => {
  assert.match(popupSource, /FundCore\.consumeNdjson/);
  assert.match(popupSource, /requestLegacySinaEstimates/);
  assert.doesNotMatch(popupSource, /await fillSinaEstimates\(\)/);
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
