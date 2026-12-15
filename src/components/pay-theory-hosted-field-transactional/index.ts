/* eslint-disable no-unused-vars */
/* eslint-disable no-empty-function */

import common from '../../common';
import {
  achFieldTypes,
  BANK_IFRAME,
  CARD_IFRAME,
  cardFieldTypes,
  CASH_IFRAME,
  cashFieldTypes,
  defaultFeeMode,
  eftFieldTypes,
  ElementTypes,
  TransactingType,
  transactingWebComponentMap,
} from '../../common/data';
import {
  CashBarcodeMessage,
  ConfirmationMessage,
  ERROR_STEP,
  ErrorMessage,
  FailedTransactionMessage,
  PayTheoryDataObject,
  SuccessfulTransactionMessage,
  TokenizedPaymentMethodFailureMessage,
  TokenizedPaymentMethodMessage,
} from '../../common/format';
import {
  AsyncMessage,
  handleTypedError,
  postMessageToHostedField,
  sendAsyncPostMessage,
} from '../../common/message';
import { ErrorType, ResponseMessageTypes } from '../../common/sdk-runtime-values';
import type {
  CheckoutContextQuery,
  ErrorResponse,
  FieldState,
  HostedFieldType,
  Metadata,
  PaymentFeeMode,
  ServiceFeeState,
  SupportedCountry,
  TokenizeProps,
  TransactProps,
} from '../../paytheory-sdk';
import PayTheoryHostedField from '../pay-theory-hosted-field';

type TokenMessageType = `pt-static:connection_token` | `pt-static:reset_host`;

/** Internal state map, keyed by any hosted field name, before it is reported as a `StateObject`. */

export type FieldStateGroup = Partial<Record<HostedFieldType, FieldState>> & {
  service_fee?: ServiceFeeState;
};

/** Internal field-state message enriched with its source element and connection status. */
export interface IncomingFieldState extends FieldState {
  element?: ElementTypes;
  isConnected?: boolean;
}

/** Internal hosted-field transaction payload derived from the canonical public transaction input. */
export interface TransactDataObject {
  amount: TransactProps['amount'];
  payorInfo: NonNullable<TransactProps['payorInfo']>;
  payTheoryData: PayTheoryDataObject;
  metadata?: Metadata;
  fee_mode?: PaymentFeeMode;
  confirmation?: TransactProps['confirmation'];
}

interface ConstructorProps {
  transactingIFrameId: typeof CARD_IFRAME | typeof BANK_IFRAME | typeof CASH_IFRAME;
  stateGroup: FieldStateGroup;
  transactingType: TransactingType;
}

interface ConnectedMessage {
  type: 'pt-static:connected';
  element: ElementTypes;
}

interface HostedFieldReadyResponse {
  type: 'READY';
  element: ElementTypes;
}

class PayTheoryHostedFieldTransactional extends PayTheoryHostedField {
  // Used to fetch the pt-token attribute to initialize the hosted field
  protected _apiKey: string | undefined;
  protected _challengeOptions: object | undefined;
  protected _checkoutContext: CheckoutContextQuery | undefined;
  protected _session: string | undefined;

  // Used to track the metadata that is passed in for a session
  protected _metadata: Metadata | undefined;

  // Used to track if the transact or tokenize function has been called, and we are awaiting a response
  protected _initialized = false;
  protected _completed = false;

  // Used to track if the element was the one that was used when transact was called
  protected _isTransactingElement = false;

  // Used to track if the element is ready to communicate with the transacting iframe
  protected _isReady = false;
  protected _readyPort: MessagePort | undefined;

  // Used to track if the socket is connected
  protected _isConnected = false;

  // The token request on its way to the transacting iframe. Every caller that
  // needs the socket (an action, the fee-calc reconnect, the error handler,
  // cancel) shares it, so two reconnects never race in the iframe (PRD-1195).
  protected _tokenRequest: {
    type: TokenMessageType;
    promise: Promise<ErrorResponse | HostedFieldReadyResponse>;
  } | null = null;

  // How long a caller waits for the iframe to answer a token request
  static TOKEN_REQUEST_TIMEOUT_MS = 30_000;

  // List of fields that are a part of this group used to transact for this transactional element
  protected _fieldTypes: ElementTypes[];

  // Used to track what elements are being used for the transaction
  protected _processedElements: Partial<ElementTypes[]> = [];

  // Used to track the state of the elements that are being used for the transaction of this transactional element
  protected _stateGroup: FieldStateGroup;

  // Used to track the error message for the element
  protected _error: string | undefined;

  // Used to track if the transactional element is valid
  protected _requiredValidFields: ElementTypes[];
  protected _isValid = false;

  // Help to track the transacting type of the transactional element
  protected _transactingIFrameId: typeof CARD_IFRAME | typeof BANK_IFRAME | typeof CASH_IFRAME;
  protected _transactingType: TransactingType;

  // Function used to remove event listeners
  protected _removeEventListeners: (() => void) | undefined;
  protected _removeHostTokenListener: (() => void) | undefined;
  protected _removeFeeListener: (() => void) | undefined;
  protected _removeFeeCalcReconnect: (() => void) | undefined;

  // Used for backwards compatibility with feeMode
  protected _feeMode: PaymentFeeMode | undefined;

  protected _fee: number | undefined;

  constructor(props: ConstructorProps) {
    super();
    this.transact = this.transact.bind(this) as () => Promise<
      | ConfirmationMessage
      | SuccessfulTransactionMessage
      | FailedTransactionMessage
      | CashBarcodeMessage
      | ErrorMessage
    >;
    this.resetToken = this.resetToken.bind(this) as () => Promise<
      ErrorResponse | HostedFieldReadyResponse
    >;
    this.capture = this.capture.bind(this) as () => Promise<
      FailedTransactionMessage | ErrorMessage
    >;
    this.cancel = this.cancel.bind(this) as () => Promise<true | ErrorResponse>;
    this.tokenize = this.tokenize.bind(this) as () => Promise<
      TokenizedPaymentMethodMessage | TokenizedPaymentMethodFailureMessage | ErrorMessage
    >;
    this.sendValidMessage = this.sendValidMessage.bind(this) as () => void;
    this.sendStateMessage = this.sendStateMessage.bind(this) as () => void;
    this.sendValidMessage = this.sendValidMessage.bind(this) as () => void;
    this.sendPtToken = this.sendPtToken.bind(this) as () => Promise<
      HostedFieldReadyResponse | ErrorResponse
    >;
    this.handleFeeMessage = this.handleFeeMessage.bind(this) as (message: {
      type: string;
      body: { fee: number; payment_type: string };
      field: ElementTypes;
    }) => void;
    this.handleFeeCalcReconnect = this.handleFeeCalcReconnect.bind(this) as (message: {
      type: string;
      field: ElementTypes;
    }) => Promise<void>;
    this._transactingIFrameId = props.transactingIFrameId;
    this._stateGroup = props.stateGroup;
    this._transactingType = props.transactingType;
  }

  // Start a token request, or join the one already on its way.
  sendTokenOnce(type: TokenMessageType): Promise<ErrorResponse | HostedFieldReadyResponse> {
    const inFlight = this._tokenRequest;
    if (inFlight) {
      // The first connection carries the field list; a reset does not. Send it
      // once the reset settles rather than dropping it.
      if (type === 'pt-static:connection_token' && inFlight.type === 'pt-static:reset_host') {
        return inFlight.promise.then(() => this.sendTokenOnce(type));
      }
      return inFlight.promise;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<ErrorResponse>(resolve => {
      timer = setTimeout(
        () =>
          resolve(
            handleTypedError(
              ErrorType.NO_TOKEN,
              'Timed out waiting for the hosted field to connect',
            ),
          ),
        PayTheoryHostedFieldTransactional.TOKEN_REQUEST_TIMEOUT_MS,
      );
    });
    const promise: Promise<ErrorResponse | HostedFieldReadyResponse> = Promise.race([
      this.sendTokenAsync(type),
      timedOut,
    ]).finally(() => {
      clearTimeout(timer);
      if (this._tokenRequest?.promise === promise) this._tokenRequest = null;
    });
    this._tokenRequest = { type, promise };
    return promise;
  }

  async sendTokenAsync(type: TokenMessageType): Promise<ErrorResponse | HostedFieldReadyResponse> {
    try {
      const ptToken = this._checkoutContext
        ? await common.fetchCheckoutPtToken(this._checkoutContext, this._session)
        : await common.fetchPtToken(this._apiKey ?? '', this._session);
      if (ptToken) {
        this._challengeOptions = ptToken.challengeOptions;
        const transactingIFrame = document.getElementById(this._transactingIFrameId) as
          HTMLIFrameElement | undefined;
        if (transactingIFrame) {
          const message: AsyncMessage = {
            type: type,
            data: {
              token: ptToken['pt-token'],
              origin: ptToken.origin,
              fields: this._processedElements,
            },
            async: true,
          };
          const response = await sendAsyncPostMessage<ErrorMessage | ConnectedMessage>(
            message,
            transactingIFrame,
          );
          if (response.type === ERROR_STEP) {
            return handleTypedError(ErrorType.NO_TOKEN, 'Unable validate connection token');
          }

          // Mark it as ready if it is the transacting element
          if (!this._isReady) {
            this._isReady = true;
            this.sendReadyMessage();
          }

          this._isConnected = true;

          return {
            type: 'READY',
            element: response.element,
          };
        } else {
          return handleTypedError(ErrorType.NO_TOKEN, 'Unable to find transacting iframe');
        }
      } else {
        return handleTypedError(ErrorType.NO_TOKEN, 'Unable to fetch pt-token');
      }
    } catch (e) {
      return handleTypedError(ErrorType.NO_TOKEN, 'Unable to fetch pt-token');
    }
  }

  async resetToken() {
    return this.sendTokenOnce(`pt-static:reset_host`);
  }

  async sendPtToken() {
    return this.sendTokenOnce(`pt-static:connection_token`);
  }

  handleFeeMessage(message: {
    type: string;
    body: {
      fee: number;
      payment_type: string;
    };
    field: ElementTypes;
  }) {
    if (this._fieldTypes.includes(message.field)) {
      this._fee = message.body.fee;
      this.sendStateMessage();
    }
  }

  async handleFeeCalcReconnect(message: { type: string; field: ElementTypes }) {
    if (this._fieldTypes.includes(message.field)) {
      const result = await this.resetToken();
      if (result.type === ResponseMessageTypes.READY) {
        postMessageToHostedField(this._transactingIFrameId, {
          type: 'pt-static:update-amount',
          amount: this._amount,
        });
      }
    }
  }

  connectedCallback() {
    // Set up a listener for the hosted field to message saying it is ready for the pt-token to be sent
    this._removeHostTokenListener = common.handleHostedFieldMessage(
      (event: { type: unknown; element: ElementTypes }) => {
        return (
          event.type === 'pt-static:pt_token_ready' &&
          this._transactingIFrameId.includes(event.element)
        );
      },
      () => this.sendPtToken(),
    );

    this._removeFeeListener = common.handleHostedFieldMessage(
      (event: { type: unknown }) => event.type === 'pt-static:calculated_fee',
      (message: {
        type: string;
        body: { fee: number; payment_type: string };
        field: ElementTypes;
      }) => {
        this.handleFeeMessage(message);
      },
    );

    this._removeFeeCalcReconnect = common.handleHostedFieldMessage(
      (event: { type: unknown }) => event.type === 'pt-static:fee_calc_reconnect',
      (message: { type: string; field: ElementTypes }) => this.handleFeeCalcReconnect(message),
    );

    super.connectedCallback();
  }

  disconnectedCallback() {
    if (this._removeEventListeners) this._removeEventListeners();
    if (this._removeHostTokenListener) this._removeHostTokenListener();
    if (this._removeFeeListener) this._removeFeeListener();
    if (this._removeFeeCalcReconnect) this._removeFeeCalcReconnect();
  }

  async transact(data: TransactDataObject, element: PayTheoryHostedFieldTransactional) {
    data.fee_mode = data.fee_mode ?? this._feeMode ?? defaultFeeMode;
    data.metadata = data.metadata ?? this._metadata;
    this._isTransactingElement = true;
    const response = await common.sendTransactingMessage(element, data.payTheoryData.billing_info);
    if (response.type === ERROR_STEP) {
      this._isTransactingElement = false;
      return response;
    }
    const message: AsyncMessage = {
      type: 'pt-static:payment-detail',
      data: data,
      async: true,
    };
    const transactingIFrame = document.getElementById(
      this._transactingIFrameId,
    ) as HTMLIFrameElement;
    return sendAsyncPostMessage<
      | ConfirmationMessage
      | SuccessfulTransactionMessage
      | FailedTransactionMessage
      | CashBarcodeMessage
      | ErrorMessage
    >(message, transactingIFrame);
  }

  capture() {
    const message: AsyncMessage = {
      type: 'pt-static:confirm',
      async: true,
    };
    const transactingIFrame = document.getElementById(
      this._transactingIFrameId,
    ) as HTMLIFrameElement;
    return sendAsyncPostMessage<
      SuccessfulTransactionMessage | FailedTransactionMessage | ErrorMessage
    >(message, transactingIFrame);
  }

  async cancel(): Promise<true | ErrorResponse> {
    const transactingIFrame = document.getElementById(this._transactingIFrameId) as
      HTMLIFrameElement | undefined;
    if (transactingIFrame) {
      transactingIFrame.contentWindow.postMessage(
        {
          type: `pt-static:cancel`,
        },
        common.hostedFieldsEndpoint,
      );
      const result = await this.resetToken();
      if (result.type === ResponseMessageTypes.READY) {
        this._isTransactingElement = false;
        this.initialized = false;
        // Successfully sent the cancel message and reset the token
        return true;
      } else {
        // Successfully sent the cancel message but failed to reset the token
        return handleTypedError(ErrorType.CANCEL_FAILED, 'Failed to reset token');
      }
    } else {
      // Failed to find the transacting iframe to send the cancel message
      return handleTypedError(ErrorType.CANCEL_FAILED, 'Failed to find transacting iframe');
    }
  }

  async tokenize(
    data: TokenizeProps,
    element: PayTheoryHostedFieldTransactional,
  ): Promise<TokenizedPaymentMethodMessage | TokenizedPaymentMethodFailureMessage | ErrorMessage> {
    this._isTransactingElement = true;
    this._initialized = true;
    const response = await common.sendTransactingMessage(element, data.billingInfo);
    if (response.type === ERROR_STEP) {
      this._isTransactingElement = false;
      return response;
    }
    const message: AsyncMessage = {
      type: 'pt-static:tokenize-detail',
      data: data,
      async: true,
    };
    const transactingIFrame = document.getElementById(
      this._transactingIFrameId,
    ) as HTMLIFrameElement;
    return sendAsyncPostMessage<
      TokenizedPaymentMethodMessage | TokenizedPaymentMethodFailureMessage | ErrorMessage
    >(message, transactingIFrame);
  }

  sendStateMessage() {
    // Make a copy of the state group
    const newState: FieldStateGroup = {
      ...this._stateGroup,
      service_fee: {
        amount: this._amount,
        card_fee: undefined,
        ach_fee: undefined,
        bank_fee: undefined,
      },
    };

    if (this._fee !== undefined && this._transactingType !== 'cash') {
      newState.service_fee[`${this._transactingType}_fee`] = this._fee;
      // This is for backwards compatibility with the bank fee
      if (this._transactingType === 'bank') {
        newState.service_fee.ach_fee = this._fee;
      }
    }

    // Loop through all the other transacting elements and add their state to the state group or use the default state
    for (const [key, value] of Object.entries(transactingWebComponentMap)) {
      if (key !== this._transactingType) {
        const transactingTypesState = value.ids.reduce((acc: unknown, id: string) => {
          const element = document.getElementsByName(id);
          if (element.length > 0) {
            const transactingElement = element[0] as PayTheoryHostedFieldTransactional;
            // Check for service fee and add it to the state group
            if (transactingElement.fee && transactingElement.transactingType !== 'cash') {
              newState.service_fee[`${transactingElement.transactingType}_fee`] =
                transactingElement.fee;
              // This is for backwards compatibility with the bank fee
              if (transactingElement.transactingType === 'bank') {
                newState.service_fee.ach_fee = transactingElement.fee;
              }
            }
            return transactingElement.stateGroup;
          } else {
            return acc;
          }
        }, value.defaultState);
        Object.assign(newState, transactingTypesState);
      }
    }
    // Send the state message
    window.postMessage(
      {
        type: 'pay-theory:state',
        data: newState,
      },
      window.location.origin,
    );
  }

  sendValidMessage() {
    // If element is valid include it in the valid string
    let valid: string = this._isValid ? this._transactingType : '';
    // Check to see if all other transacting elements are valid
    for (const [key, value] of Object.entries(transactingWebComponentMap)) {
      if (key !== this._transactingType) {
        value.ids.forEach((id: string) => {
          const elements = document.getElementsByName(id);
          if (elements.length > 0) {
            const transactingElement = elements[0] as PayTheoryHostedFieldTransactional;
            if (transactingElement.valid) {
              // If other transacting elements are valid include them in the valid string
              valid = valid + ' ' + transactingElement._transactingType;
            }
          }
        });
      }
    }

    // Ensure that if we pass a valid string that includes bank that we also pass back ACH for backwards compatibility
    if (valid.includes('bank')) {
      valid = valid + ' ach';
    }

    // Send the updated valid string
    window.postMessage(
      {
        type: 'pay-theory:valid',
        data: valid,
      },
      window.location.origin,
    );
  }

  sendReadyMessage() {
    let sendReadyMessage = true;
    // Check to see if all other transacting elements are ready
    for (const [key, value] of Object.entries(transactingWebComponentMap)) {
      if (key !== this._transactingType) {
        value.ids.forEach((id: string) => {
          const element = document.getElementsByName(id);
          if (element.length > 0) {
            const transactingElement = element[0] as PayTheoryHostedFieldTransactional | undefined;
            if (!transactingElement?.ready) {
              sendReadyMessage = false;
            }
          }
        });
      }
    }
    // If all other transacting elements are ready, send the ready message
    if (sendReadyMessage) {
      window.postMessage(
        {
          type: 'pay-theory:ready',
          data: true,
        },
        window.location.origin,
      );

      if (this._readyPort) {
        this._readyPort.postMessage({
          type: 'pay-theory:ready-channel',
          data: true,
        });
      }
    }
  }

  set apiKey(value: string) {
    this._apiKey = value;
  }

  set checkoutContext(value: CheckoutContextQuery | undefined) {
    this._checkoutContext = value;
  }

  set readyPort(value: MessagePort) {
    this._readyPort = value;
  }

  set metadata(value: Metadata | undefined) {
    this._metadata = value;
  }

  get initialized() {
    return this._initialized;
  }

  set initialized(value: boolean) {
    this._initialized = value;
  }

  set processedElements(value: Partial<ElementTypes[]>) {
    this._processedElements = value;
  }

  get ready() {
    return this._isReady;
  }

  get connected() {
    return this._isConnected;
  }

  set connected(value: boolean) {
    this._isConnected = value;
  }

  get stateGroup() {
    return this._stateGroup;
  }

  set state(value: IncomingFieldState | undefined) {
    // Check to see if the state object has an element property and if it is in the state group
    if (value?.element in this._stateGroup) {
      // Update the state group with the new state
      this._stateGroup[value.element] = value;
      this.sendStateMessage();

      // Check to see if the field has error messages and if so set the error message or clear it if the field is dirty
      const invalid = value.errorMessages.length > 0;
      if (value.isDirty && invalid) {
        this.error = value.errorMessages[0];
      } else if (value.isDirty) {
        this.error = '';
      }

      // Check for update to field validity and if there is an update, update the isValid property and send the valid message
      const fieldsToCheck = [...this._processedElements];
      // Make sure we are checking the state for all the fields in the combined card field
      if (fieldsToCheck.includes('credit-card')) {
        fieldsToCheck.push('card-number');
        fieldsToCheck.push('card-exp');
        fieldsToCheck.push('card-cvv');
      }
      const calculatedValid = this._requiredValidFields.reduce((acc, curr) => {
        if (fieldsToCheck.includes(curr)) {
          return (
            acc &&
            this._stateGroup[curr].isDirty &&
            this._stateGroup[curr].errorMessages.length === 0
          );
        } else {
          return acc;
        }
      }, true);
      if (this._isValid !== calculatedValid) {
        this._isValid = calculatedValid;
        this.sendValidMessage();
      }
    }
  }

  get error() {
    return this._error;
  }

  set error(value) {
    if (this._error !== value) {
      this._error = value;
      window.postMessage(
        {
          type: 'pt:error',
          error: value,
        },
        window.location.origin,
      );
    }
  }

  get fieldTypes() {
    return this._fieldTypes;
  }

  set removeEventListeners(value: () => void) {
    this._removeEventListeners = value;
  }

  set feeMode(value: PaymentFeeMode | undefined) {
    this._feeMode = value;
  }

  get feeMode() {
    return this._feeMode;
  }

  get fee() {
    return this._fee;
  }

  set fee(value: number | undefined) {
    this._fee = value;
    // Send the state message if the fee is updated
    this.sendStateMessage();
  }

  get transactingType() {
    return this._transactingType;
  }

  get valid() {
    return this._isValid;
  }

  get complete() {
    return this._completed;
  }

  set complete(value: boolean) {
    this._completed = value;
  }

  set amount(value: number | undefined) {
    this._amount = value;
    if (this._isReady) {
      // If the element is ready, send the amount to the transacting iframe
      postMessageToHostedField(this._transactingIFrameId, {
        type: 'pt-static:update-amount',
        amount: value,
      });
    }
  }

  get amount() {
    return this._amount;
  }

  set session(value: string) {
    this._session = value;
  }

  set country(value: SupportedCountry) {
    this._country = value;
    // When the country is set we should also set the required fields for the element
    switch (this._transactingIFrameId) {
      case CARD_IFRAME:
        this._fieldTypes = [...cardFieldTypes.transacting, ...cardFieldTypes.siblings];
        this._requiredValidFields = ['card-number', 'card-cvv', 'card-exp', 'billing-zip'];
        break;
      case BANK_IFRAME:
        if (value === 'CAN') {
          this._fieldTypes = [...eftFieldTypes.transacting, ...eftFieldTypes.siblings];
          this._requiredValidFields = [
            'account-number',
            'account-name',
            'account-type',
            'institution-number',
            'transit-number',
          ];
        } else {
          this._fieldTypes = [...achFieldTypes.transacting, ...achFieldTypes.siblings];
          this._requiredValidFields = [
            'account-number',
            'account-name',
            'account-type',
            'routing-number',
          ];
        }
        break;
      case CASH_IFRAME:
        this._fieldTypes = [...cashFieldTypes.transacting, ...cashFieldTypes.siblings];
        this._requiredValidFields = ['cash-name', 'cash-contact'];
        break;
    }
  }
}

export default PayTheoryHostedFieldTransactional;
