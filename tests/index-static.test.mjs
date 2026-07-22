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

test('web page consumes progressive Sina results and removes long races', () => {
  assert.match(source, /FundCore\.consumeNdjson/);
  assert.match(source, /requestLegacySinaEstimates/);
  assert.doesNotMatch(source, /setTimeout\(\(\) => r\(myFunds\), 10000\)/);
  assert.doesNotMatch(source, /setTimeout\(\(\) => r\(myFunds\), 15000\)/);
});

test('web page does not present yesterday NAV as intraday performance', () => {
  assert.match(source, /hasTodayEstimate/);
  assert.match(source, /ok && hasTodayEstimate/);
});

test('drag sorting is an optional enhancement', () => {
  assert.match(source, /if \(window\.Sortable\)/);
});
