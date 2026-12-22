'use strict';
const assert = require('assert');
const { getOpenDhanPositions } = require('../js/futures_bot_runtime.js');

(async () => {
  const mk = (impl) => ({ isConfigured: () => true, getPositions: impl });

  const open = await getOpenDhanPositions(mk(async () => [
    { securityId: '1', tradingSymbol: 'A', netQty: 65 },
    { securityId: '2', tradingSymbol: 'B', netQty: 0 },
    { securityId: '3', tradingSymbol: 'C', netQty: -65 },
  ]));
  assert.deepStrictEqual(open.map((p) => p.securityId), ['1', '3'], 'filters netQty != 0');

  const wrapped = await getOpenDhanPositions(mk(async () => ({ data: [{ securityId: '9', netQty: 65 }] })));
  assert.strictEqual(wrapped.length, 1, 'handles {data:[...]} shape');

  const flat = await getOpenDhanPositions(mk(async () => []));
  assert.deepStrictEqual(flat, [], 'flat account returns empty array');

  const failed = await getOpenDhanPositions(mk(async () => { throw new Error('network'); }));
  assert.strictEqual(failed, null, 'errors return null so callers fail closed');

  const noClient = await getOpenDhanPositions(null);
  assert.strictEqual(noClient, null, 'missing client returns null');

  console.log('LIVE_GUARD_HELPER_TESTS_PASSED');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
