import { expect } from '@open-wc/testing';
import sinon from 'sinon';
import PayTheoryMessenger from '../src/messenger/pay-theory-messenger.ts';
import {
  PT_MESSENGER_TRANSFER_COMPLETE,
  PT_WALLET_TYPE_APPLE,
} from '../src/messenger/constants.ts';
import { MessengerState } from '../src/messenger/state-manager.ts';

// PRD-787: processWalletTransaction must forward idempotencyKey as idempotency_key
// so Apple Pay / Google Pay payments can be safely retried.

describe('Wallet transaction idempotencyKey (PRD-787)', () => {
  let messenger;
  let sendMessage;

  // Minimal happy-path wallet payload; tests add idempotencyKey as needed.
  const basePayload = () => ({
    amount: 1000,
    digitalWalletPayload: { token: 'wallet-token' },
    walletType: PT_WALLET_TYPE_APPLE,
  });

  const transferComplete = {
    type: PT_MESSENGER_TRANSFER_COMPLETE,
    body: { transaction: { status: 'SUCCESS', transaction_id: 'txn_1' } },
  };

  beforeEach(() => {
    messenger = new PayTheoryMessenger({ apiKey: 'test-wallet-idempotency' });
    // Stub the connection so processWalletTransaction reaches the send step.
    messenger.ensureConnected = async () => ({ success: true });
    // Walk the legal state path IDLE -> INITIALIZING -> CONNECTED.
    messenger.state.setState(MessengerState.INITIALIZING);
    messenger.state.setState(MessengerState.CONNECTED);

    // Capture what gets sent to the backend.
    sendMessage = sinon.stub().resolves(transferComplete);
    messenger.channel = { sendMessage, disconnect: () => {} };
  });

  afterEach(() => {
    PayTheoryMessenger.clearInstances();
    messenger = null;
  });

  it('sends the idempotency_key when a key is provided', async () => {
    await messenger.processWalletTransaction({ ...basePayload(), idempotencyKey: 'key-123' });

    expect(sendMessage.calledOnce).to.be.true;
    const sentPayload = sendMessage.firstCall.args[1];
    expect(sentPayload.idempotency_key).to.equal('key-123');
  });

  it('sends no key (undefined) when none is provided, without erroring', async () => {
    const result = await messenger.processWalletTransaction(basePayload());

    expect(sendMessage.calledOnce).to.be.true;
    const sentPayload = sendMessage.firstCall.args[1];
    expect(sentPayload.idempotency_key).to.equal(undefined);
    // Still a normal success, not an error response.
    expect(result.type).to.not.equal('error');
  });
});
