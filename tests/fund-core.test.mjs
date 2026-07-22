import test from 'node:test';
import assert from 'node:assert/strict';
import '../fund-core.js';

const {
  mergeBatchResult,
  mergeEstimateIntoFunds,
  isTodayEstimate,
  consumeNdjson,
  trendCacheKey
} = globalThis.FundCore || {};

function navOnlyBatch(code, nav) {
  return {
    success: true,
    data: [{
      FCODE: code, SHORTNAME: '测试基金', GSZ: null, GSZZL: null,
      GZTIME: null, NAV: nav, PDATE: '2026-07-21', NAVCHGRT: -1
    }]
  };
}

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
  assert.equal(fund.gszzl, '');
  assert.equal(fund._officialChange, '10.64');
  assert.equal(fund._needsSina, true);
  assert.equal(fund._source, 'nav');
});

test('normalizeSinaEstimate accepts the legacy full Worker payload', () => {
  const estimate = globalThis.FundCore.normalizeSinaEstimate('162201', {
    result: { status: { code: 0 }, data: {
      worth: '7.0913', worth_date: '20260721',
      networth: [{ pre_nav: '7.1654', growthrate: 0.010453, min_time: '09:35:00' }]
    } }
  });
  assert.deepEqual(estimate, {
    code: '162201', gsz: '7.1654', gszzl: '1.05', gztime: '09:35:00',
    dwjz: '7.0913', jzrq: '20260721'
  });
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

test('batch NAV does not replace a same-day Sina estimate', () => {
  const now = '2026-07-22T06:40:00.000Z';
  const funds = [{
    code: '162201', gsz: '6.7410', gszzl: '-4.94', dwjz: '7.0913',
    _source: 'sina', _updatedAt: now
  }];
  const [fund] = mergeBatchResult(funds, navOnlyBatch('162201', '7.0913'), now);
  assert.equal(fund.gsz, '6.7410');
  assert.equal(fund._source, 'sina');
  assert.equal(fund._needsSina, true);
});

test('overnight estimate falls back to official NAV', () => {
  const funds = [{
    code: '162201', gsz: '7.60', gszzl: '1.20',
    _source: 'cache', _cachedSource: 'sina',
    _updatedAt: '2026-07-21T06:40:00.000Z'
  }];
  const [fund] = mergeBatchResult(
    funds,
    navOnlyBatch('162201', '7.0913'),
    '2026-07-22T06:40:00.000Z'
  );
  assert.equal(fund.gsz, '7.0913');
  assert.equal(fund.gszzl, '');
  assert.equal(fund._source, 'nav');
});

test('isTodayEstimate rejects an overnight cache', () => {
  assert.equal(isTodayEstimate?.({
    _source: 'cache', _cachedSource: 'sina',
    _updatedAt: '2026-07-21T23:59:00+08:00'
  }, new Date('2026-07-22T00:01:00+08:00')), false);
});

test('mergeEstimateIntoFunds updates only the matching fund', () => {
  const result = mergeEstimateIntoFunds?.(
    [{ code: '162201', dwjz: '7.0913' }, { code: '000001', gsz: '1.4' }],
    { code: '162201', gsz: '6.7410', gszzl: '-4.94' },
    '2026-07-22T06:40:00.000Z'
  );
  assert.equal(result?.merged, true);
  assert.equal(result?.funds[0]._source, 'sina');
  assert.equal(result?.funds[1].gsz, '1.4');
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
