import test from 'node:test';
import assert from 'node:assert/strict';
import '../fund-core.js';

const {
  mergeBatchResult,
  mergeEstimateIntoFunds,
  mergeExchangeQuotes,
  exchangeMarket,
  parseTencentQuotes,
  normalizeEastmoneyExchangeQuotes,
  isTodayEstimate,
  estimateDayProfit,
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
      networth: [{
        pre_nav: '7.1654', growthrate: 0.010453,
        min_time: '09:35:00', pre_date: '2026-07-22'
      }]
    } }
  });
  assert.deepEqual(estimate, {
    code: '162201', gsz: '7.1654', gszzl: '1.05', gztime: '09:35:00',
    dwjz: '7.0913', jzrq: '20260721', estimateDate: '2026-07-22'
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

test('mergeBatchResult switches to an official NAV published for today', () => {
  const [fund] = mergeBatchResult([{ code: '000001' }], {
    success: true,
    data: [{
      FCODE: '000001', SHORTNAME: '华夏成长', GSZ: null, GSZZL: null,
      NAV: 1.455, NAVCHGRT: 3.26, PDATE: '2026-07-22', GZTIME: null
    }]
  }, '2026-07-22T12:00:00+08:00');
  assert.equal(fund.gsz, '1.455');
  assert.equal(fund.gszzl, '3.26');
  assert.equal(fund._source, 'official');
  assert.equal(fund._needsSina, false);
  assert.equal(fund._estimateDate, '2026-07-22');
});

test('exchangeMarket recognizes listed ETFs but not ETF feeder funds or LOFs', () => {
  assert.equal(exchangeMarket?.('510300'), 'sh');
  assert.equal(exchangeMarket?.('588000'), 'sh');
  assert.equal(exchangeMarket?.('159915'), 'sz');
  assert.equal(exchangeMarket?.('007910'), '');
  assert.equal(exchangeMarket?.('162201'), '');
});

test('parseTencentQuotes extracts market price, previous close and trading date', () => {
  const fields = Array(33).fill('');
  fields[1] = '沪深300ETF';
  fields[2] = '510300';
  fields[3] = '4.649';
  fields[4] = '4.787';
  fields[30] = '20260819142344';
  fields[32] = '-2.88';
  const [quote] = parseTencentQuotes?.(`v_sh510300="${fields.join('~')}";`);
  assert.deepEqual(quote, {
    code: '510300', price: '4.649', previousClose: '4.787',
    changeRate: '-2.88', quoteTime: '2026-08-19 14:23:44',
    estimateDate: '2026-08-19', source: 'tencent'
  });
});

test('normalizeEastmoneyExchangeQuotes accepts a batch quote response', () => {
  assert.deepEqual(normalizeEastmoneyExchangeQuotes?.({ data: { diff: [{
    f2: 4.649, f3: -2.88, f12: '510300', f18: 4.787, f124: 1787120624
  }] } }, '2026-08-19T14:23:44+08:00'), [{
    code: '510300', price: '4.649', previousClose: '4.787',
    changeRate: '-2.88', quoteTime: '2026-08-19T14:23:44+08:00',
    estimateDate: '2026-08-19', source: 'eastmoney-quote'
  }]);
});

test('mergeExchangeQuotes overrides valuation with the listed ETF market price', () => {
  const [fund] = mergeExchangeQuotes?.([{
    code: '510300', gsz: '4.6517', gszzl: '-2.84', _source: 'intraday'
  }], [{
    code: '510300', price: '4.649', previousClose: '4.787',
    changeRate: '-2.88', quoteTime: '2026-08-19 14:23:44',
    estimateDate: '2026-08-19'
  }], '2026-08-19T14:23:45+08:00');
  assert.equal(fund.gsz, '4.649');
  assert.equal(fund.dwjz, '4.787');
  assert.equal(fund.gszzl, '-2.88');
  assert.equal(fund._source, 'exchange');
  assert.equal(fund._needsSina, false);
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

test('isTodayEstimate uses the estimate trading date instead of request time', () => {
  assert.equal(isTodayEstimate?.({
    _source: 'sina', _estimateDate: '2026-07-31',
    _updatedAt: '2026-08-01T09:00:00+08:00'
  }, new Date('2026-08-01T09:01:00+08:00')), false);
});

test('estimateDayProfit derives the previous NAV from estimate growth rate', () => {
  const profit = estimateDayProfit?.({
    gsz: '1.2608', gszzl: '3.26', dwjz: '1.2540',
    _source: 'sina', _estimateDate: '2026-07-31',
    _updatedAt: '2026-07-31T15:00:00+08:00'
  }, 100, new Date('2026-07-31T15:01:00+08:00'));
  assert.ok(Math.abs(profit - 3.98045) < 0.0001);
});

test('estimateDayProfit returns zero for a stale estimate', () => {
  assert.equal(estimateDayProfit?.({
    gsz: '1.2608', gszzl: '3.26', dwjz: '1.2540',
    _source: 'sina', _estimateDate: '2026-07-31'
  }, 100, new Date('2026-08-01T09:00:00+08:00')), 0);
});

test('official NAV and exchange quotes count as current-day values', () => {
  const now = new Date('2026-08-19T15:30:00+08:00');
  assert.equal(isTodayEstimate?.({ _source: 'official', _estimateDate: '2026-08-19' }, now), true);
  assert.equal(isTodayEstimate?.({ _source: 'exchange', _estimateDate: '2026-08-19' }, now), true);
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
