import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { normalizeCodes, extractEstimate } from '../worker.js';

test('normalizeCodes validates and deduplicates codes', () => {
  const url = new URL('https://worker.test/?codes=000001,320007,000001,bad');
  assert.deepEqual(normalizeCodes(url), ['000001', '320007']);
});

test('extractEstimate returns only the latest point and official NAV', () => {
  const result = extractEstimate('000001', {
    result: {
      status: { code: 0 },
      data: {
        worth: '1.445',
        worth_date: '2026-07-21',
        networth: [{ pre_nav: '1.50', growthrate: '0.0123', min_time: '13:45' }]
      }
    }
  });
  assert.deepEqual(result, {
    code: '000001',
    gsz: '1.50',
    gszzl: '1.23',
    gztime: '13:45',
    dwjz: '1.445',
    jzrq: '2026-07-21'
  });
});

test('single request keeps JSON compatibility', async () => {
  const restore = installMocks();
  try {
    const response = await worker.fetch(new Request('https://worker.test/?code=000001'));
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal((await response.json()).code, '000001');
  } finally {
    restore();
  }
});

test('batch request emits one NDJSON result per valid code', async () => {
  const restore = installMocks();
  try {
    const response = await worker.fetch(new Request('https://worker.test/?codes=000001,320007'));
    assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
    const lines = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map(line => line.code).sort(), ['000001', '320007']);
    assert.ok(lines.every(line => !('result' in line) && !('networth' in line)));
  } finally {
    restore();
  }
});

function installMocks() {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.fetch = async url => new Response(JSON.stringify({
    result: {
      status: { code: 0 },
      data: {
        worth: '1',
        worth_date: '2026-07-21',
        networth: [{
          pre_nav: String(url).includes('000001') ? '1.1' : '2.2',
          growthrate: '0.01',
          min_time: '13:45'
        }]
      }
    }
  }));
  globalThis.caches = {
    default: {
      match: async () => null,
      put: async () => {}
    }
  };
  return () => {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  };
}
