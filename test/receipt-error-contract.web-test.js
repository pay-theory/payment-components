import { expect } from '@open-wc/testing';
import sinon from 'sinon';
import { transact, confirm } from '../src/field-set/actions.ts';
import { parseResponse } from '../src/common/format.ts';
import { errorObserver } from '../src/common/observe.ts';
import { CARD_NUMBER } from '../src/common/data.ts';

const error = 'SYSTEM_ERROR: Unable to complete payment request.';
const legacy = { type: 'pt-static:error', error, field: CARD_NUMBER };

describe('unresolved payment receipts', () => {
  it('keeps an opaque support reference independent of receipt details', () => {
    const error_id = '0123456789abcdef0123456789abcdef';
    const receipt = { receipt_state: 'OUTCOME_UNKNOWN', authorization_id: 'auth-original' };
    const result = { type: 'ERROR', error };
    expect(parseResponse({ ...legacy, error_id })).to.deep.equal({ ...result, error_id });
    expect(parseResponse({ ...legacy, error_id, ...receipt })).to.deep.equal({
      ...result,
      ...receipt,
      error_id,
    });
    expect(parseResponse({ ...legacy, error_id: 'invalid', ...receipt })).to.deep.equal({
      ...result,
      ...receipt,
    });
  });

  for (const receipt_state of ['IN_PROGRESS', 'OUTCOME_UNKNOWN']) {
    it(`returns the original transaction for ${receipt_state} and keeps the observer string`, async () => {
      const receipt = { receipt_state, transaction_id: 'txn-original' };
      const reply = { ...legacy, ...receipt, internal: 'ignored' };
      const adapter = document.createElement('div');
      adapter.setAttribute('name', CARD_NUMBER);
      Object.assign(adapter, {
        ready: true,
        valid: true,
        connected: true,
        resetToken: sinon.stub().resolves({ type: 'READY' }),
        transact: sinon.stub().resolves(reply),
        capture: sinon.stub().resolves(reply),
      });
      document.body.appendChild(adapter);
      let unsubscribe;
      const observed = new Promise(resolve => {
        unsubscribe = errorObserver((...args) => resolve(args));
      });
      try {
        const result = await transact({ amount: 100, idempotencyKey: 'key-original' });
        expect(result).to.deep.equal({ type: 'ERROR', error, ...receipt });
        expect(await observed).to.deep.equal([error]);
        expect(adapter.transact.calledOnce).to.equal(true);
        expect(adapter.transact.firstCall.args[0].payTheoryData.idempotency_key).to.equal(
          'key-original',
        );
        expect(adapter.capture.called).to.equal(false);
        expect(adapter.resetToken.calledOnce).to.equal(true);
      } finally {
        unsubscribe();
        adapter.remove();
      }
    });
  }

  it('keeps the original payment ID when the error occurs during confirmation', async () => {
    const receipt = { receipt_state: 'OUTCOME_UNKNOWN', transaction_id: 'txn-original' };
    const adapter = document.createElement('div');
    adapter.setAttribute('name', CARD_NUMBER);
    Object.assign(adapter, {
      connected: true,
      resetToken: sinon.stub().resolves({ type: 'READY' }),
      capture: sinon.stub().resolves({ ...legacy, ...receipt }),
    });
    document.body.appendChild(adapter);
    try {
      expect(await confirm()).to.deep.equal({ type: 'ERROR', error, ...receipt });
      expect(adapter.capture.calledOnce).to.equal(true);
    } finally {
      adapter.remove();
    }
  });

  it('preserves only the supplied authorization ID on an authorization receipt', () => {
    const receipt = { receipt_state: 'OUTCOME_UNKNOWN', authorization_id: 'auth-1' };
    expect(parseResponse({ ...legacy, ...receipt })).to.deep.equal({
      type: 'ERROR',
      error,
      ...receipt,
    });
  });

  for (const [name, extra] of [
    ['legacy', {}],
    ['no state', { transaction_id: 'txn-1' }],
    ['unexpected state', { receipt_state: 'FAILED', transaction_id: 'txn-1' }],
    ['no identifier', { receipt_state: 'IN_PROGRESS' }],
    [
      'ambiguous IDs',
      { receipt_state: 'IN_PROGRESS', transaction_id: 'txn-1', authorization_id: 'auth-1' },
    ],
    ['invalid transaction ID', { receipt_state: 'IN_PROGRESS', transaction_id: 'bad id' }],
    ['invalid authorization ID', { receipt_state: 'OUTCOME_UNKNOWN', authorization_id: 42 }],
    ['oversize identifier', { receipt_state: 'IN_PROGRESS', transaction_id: 't'.repeat(129) }],
  ]) {
    it(`keeps the original error shape for ${name}`, () => {
      expect(parseResponse({ ...legacy, ...extra })).to.deep.equal({ type: 'ERROR', error });
    });
  }
});
