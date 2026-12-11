import { expect } from '@open-wc/testing';
import sinon from 'sinon';
import { fixture, data } from './support/real-fields-fixture.js';
import * as actions from '../src/field-set/actions.ts';
import { CARD_NUMBER } from '../src/common/data.ts';

// PRD-1195: after the hosted field's socket closes, transact() and the debounced
// fee calculation both asked the iframe to reconnect. The iframe cancelled the
// first request ("superseded"), so the payment failed with NO_TOKEN.

// The peer logs a request when it replies; held requests show up on release.
const resets = f => f.ledger.filter(row => row.message.type === 'pt-static:reset_host');
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

describe('one token request at a time per transacting element (PRD-1195)', () => {
  let f;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => f.cleanup());

  it('a fee-calc reconnect during a transact reconnect joins it: one reset, one pt-token, both READY', async () => {
    const element = f.mount(data.CARD_NUMBER);
    const frames = await f.prepare(element, {}, true);
    const fromTransact = element.resetToken();
    const fromFeeCalc = element.handleFeeCalcReconnect({ field: 'card-number' });
    await settle();
    await f.command(frames[0], 'release');
    expect((await fromTransact).type).to.equal('READY');
    await fromFeeCalc;
    expect(resets(f)).to.have.length(1);
    expect(f.fetch.calledOnce).to.equal(true);
    expect(element.connected).to.equal(true);
  });

  it('starts a fresh request once the shared one has settled', async () => {
    const element = f.mount(data.CARD_NUMBER);
    await f.prepare(element);
    expect((await element.resetToken()).type).to.equal('READY');
    expect((await element.resetToken()).type).to.equal('READY');
    expect(resets(f)).to.have.length(2);
  });

  it('sends the first connection token after an in-flight reset instead of dropping it', async () => {
    const element = f.mount(data.CARD_NUMBER);
    const frames = await f.prepare(element, {}, true);
    const reset = element.resetToken();
    const connect = element.sendPtToken();
    await settle();
    await f.command(frames[0], 'release');
    expect((await reset).type).to.equal('READY');
    expect((await connect).type).to.equal('READY');
    expect(
      f.ledger.map(row => row.message.type).filter(type => type.startsWith('pt-static:')),
    ).to.deep.equal(['pt-static:reset_host', 'pt-static:connection_token']);
  });

  it('gives up after the timeout and lets the next caller start over', async () => {
    const element = f.mount(data.CARD_NUMBER);
    const frames = await f.prepare(element, {}, true);
    let Element = element.constructor;
    while (!Object.prototype.hasOwnProperty.call(Element, 'TOKEN_REQUEST_TIMEOUT_MS'))
      Element = Object.getPrototypeOf(Element);
    const original = Element.TOKEN_REQUEST_TIMEOUT_MS;
    Element.TOKEN_REQUEST_TIMEOUT_MS = 50;
    try {
      expect((await element.resetToken()).error).to.equal(
        'NO_TOKEN: Timed out waiting for the hosted field to connect',
      );
      await f.command(frames[0], 'configure', { replies: {}, held: false });
      expect((await element.resetToken()).type).to.equal('READY');
      // The held request never got an answer; only the new one did.
      expect(resets(f)).to.have.length(1);
    } finally {
      Element.TOKEN_REQUEST_TIMEOUT_MS = original;
    }
  });
});

describe('actions reconnect before sending anything (PRD-1195)', () => {
  let field;
  beforeEach(() => {
    field = document.createElement('div');
    field.setAttribute('name', CARD_NUMBER);
    Object.assign(field, {
      initialized: false,
      complete: false,
      valid: true,
      ready: true,
      connected: false,
      feeMode: 'merchant_fee',
      resetToken: sinon.stub(),
      transact: sinon.stub(),
      tokenize: sinon.stub(),
    });
    document.body.appendChild(field);
  });
  afterEach(() => {
    field.remove();
    sinon.restore();
  });

  it('retries a reconnect that lost to another request once, then pays', async () => {
    field.resetToken
      .onFirstCall()
      .resolves({ type: 'ERROR', error: 'NO_TOKEN: Unable validate connection token' });
    field.resetToken.onSecondCall().callsFake(async () => {
      field.connected = true;
      return { type: 'READY' };
    });
    field.transact.resolves({
      type: 'pt-static:complete',
      paymentType: 'card',
      expandedResponse: false,
      body: { status: 'SUCCEEDED', id: 'paid' },
    });
    expect((await actions.transact({ amount: 100 })).type).to.equal('SUCCESS');
    expect(field.resetToken.calledTwice).to.equal(true);
    expect(field.transact.calledOnce).to.equal(true);
  });

  for (const [action, method] of [
    ['transact', 'transact'],
    ['tokenizePaymentMethod', 'tokenize'],
  ])
    it(`${action}: a reconnect that fails twice sends nothing and the merchant can call again`, async () => {
      field.resetToken.resolves({
        type: 'ERROR',
        error: 'NO_TOKEN: Unable validate connection token',
      });
      expect((await actions[action]({ amount: 100 })).error).to.equal(
        'SOCKET_ERROR: NO_TOKEN: Unable validate connection token',
      );
      expect(field[method].called).to.equal(false);
      expect(field.initialized).to.equal(false);
      expect((await actions[action]({ amount: 100 })).error).not.to.match(/^ACTION_IN_PROGRESS/);
    });
});
