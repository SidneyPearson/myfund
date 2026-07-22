import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [popupSource, indexSource] = await Promise.all([
  readFile(new URL('../popup.js', import.meta.url), 'utf8'),
  readFile(new URL('../index.html', import.meta.url), 'utf8')
]);

test('extension uses a daily HTTPS trend cache', () => {
  assert.match(popupSource, /FundCore\.trendCacheKey/);
  assert.doesNotMatch(popupSource, /pingzhongdata\/\$\{fund\.code\}\.js\?t=/);
  assert.doesNotMatch(popupSource, /http:\/\/fund\.eastmoney\.com\/pingzhongdata/);
});

test('web page uses a daily trend cache without cache busting', () => {
  assert.match(indexSource, /FundCore\.trendCacheKey/);
  assert.doesNotMatch(indexSource, /pingzhongdata\/\$\{code\}\.js\?t=/);
  assert.match(indexSource, /localStorage\.setItem\(cacheKey/);
});
