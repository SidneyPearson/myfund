import test from 'node:test';
import assert from 'node:assert/strict';
import '../fund-core.js';

const { mergeBatchResult, consumeNdjson, trendCacheKey } = globalThis.FundCore || {};

test('mergeBatchResult keeps official NAV and marks missing GSZ for Sina', () => {
  const funds = [{ code: '000001', name: 'cached', gsz: '1.20', _source: 'cache' }];
  const response = {
    success: true,
    data: [{
      FCODE: '000001', SHORTNAME: '华夏成长', GSZ: null, GSZZL: null,
      NAV: 1.445, NAVCHGRT: 10.64, PDATE: '2026-07-21', GZTIME: null
    }]
  };
  const [fund] = mergeBatchResult(funds, response, '2026-07-22T06:00:00.000Z');
  assert.equal(fund.gsz, '1.445');
  assert.equal(fund._needsSina, true);
  assert.equal(fund._source, 'nav');
});

test('mergeBatchResult identifies intraday GSZ without Sina fallback', () => {
  const [fund] = mergeBatchResult([{ code: '510050' }], {
    success: true,
    data: [{
      FCODE: '510050', SHORTNAME: '上证50ETF', GSZ: 3.0956,
      GSZZL: 0.49, NAV: 3.0805, NAVCHGRT: 2.11,
      PDATE: '2026-07-21', GZTIME: '2026-07-22 13:48'
    }]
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
  assert.equal(
    trendCacheKey('000001', new Date(2026, 6, 22)),
    'fund_trend:000001:2026-07-22'
  );
});
