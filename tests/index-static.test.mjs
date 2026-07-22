import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('web page loads local chart dependencies without parser blocking', () => {
  assert.match(source, /<script defer src="chart\.min\.js"><\/script>/);
  assert.match(source, /<script defer src="hammer\.min\.js"><\/script>/);
  assert.match(source, /<script defer src="chartjs-plugin-zoom\.min\.js"><\/script>/);
});

test('web page hydrates a separate quote cache before refresh', () => {
  assert.match(source, /QUOTE_CACHE_KEY\s*=\s*'my_fund_quote_cache_v1'/);
  assert.match(source, /render\(myFunds\);[\s\S]*refreshFunds\(\)/);
  assert.match(source, /id="update_status"/);
});

test('web page consumes streamed Sina results and removes long races', () => {
  assert.match(source, /FundCore\.consumeNdjson/);
  assert.match(source, /requestLegacySinaEstimates/);
  assert.doesNotMatch(source, /setTimeout\(\(\) => r\(myFunds\), 10000\)/);
  assert.doesNotMatch(source, /setTimeout\(\(\) => r\(myFunds\), 15000\)/);
});

test('web page commits one completed refresh snapshot', () => {
  const refreshSource = source.slice(
    source.indexOf('async function refreshFunds()'),
    source.indexOf('function initData()')
  );
  const callback = refreshSource.match(
    /await FundCore\.consumeNdjson\(response, estimate => \{([\s\S]*?)\n\s*\}\);/
  );
  assert.match(refreshSource, /let pendingFunds =/);
  assert.match(refreshSource, /myFunds = pendingFunds;[\s\S]*render\(myFunds\)/);
  assert.ok(callback, 'expected the NDJSON callback');
  assert.doesNotMatch(callback[1], /render\(myFunds\)/);
});

test('web page checks estimate dates before showing today values', () => {
  assert.match(source, /FundCore\.isTodayEstimate\(item\)/);
});

test('web page does not present yesterday NAV as intraday performance', () => {
  assert.match(source, /hasTodayEstimate/);
  assert.match(source, /ok && hasTodayEstimate/);
});

test('drag sorting is an optional enhancement', () => {
  assert.match(source, /if \(window\.Sortable\)/);
});
