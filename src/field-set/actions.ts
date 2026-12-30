import common from '../common';
import { MERCHANT_FEE, transactingWebComponentIds } from '../common/data';
import { findTransactingElement } from '../common/dom';
import { localizeCashBarcodeUrl, ModifiedTransactProps, parseResponse } from '../common/format';
import { sendObserverMessage } from '../common/message';
import { ErrorType, ResponseMessageTypes } from '../common/sdk-runtime-values';
import type {
  CashBarcodeResponse,
  ConfirmationResponse,
  ErrorResponse,
  FailedTransactionResponse,
  FailedTokenizationResponse,
  SuccessfulTransactionResponse,
  TokenizedPaymentMethodResponse,
  TokenizeProps,
  TransactProps,
} from '../paytheory-sdk';
import PayTheoryHostedFieldTransactional, {
  TransactDataObject,
} from '../components/pay-theory-hosted-field-transactional';
import * as valid from './validation';
// Used to element to update the token on error or failure or mark as complete on success
const updateElementFromAction = (
  message:
    | ErrorResponse
    | ConfirmationResponse
    | SuccessfulTransactionResponse
    | FailedTransactionResponse
    | FailedTokenizationResponse
    | CashBarcodeResponse
    | TokenizedPaymentMethodResponse,
  iframe: PayTheoryHostedFieldTransactional,
) => {
  if (message.type === ResponseMessageTypes.ERROR || message.type === ResponseMessageTypes.FAILED) {
    iframe.initialized = false;
    iframe.resetToken().catch(e => {
      console.error(e);
    });
  } else if (message.type !== ResponseMessageTypes.CONFIRMATION) {
    iframe.complete = true;
  }
};

// Before an action, make sure the hosted field's socket is connected. resetToken()
// joins a reconnect already on its way (the fee calculation may have started one),
// and one retry covers a reconnect that lost to another request. This runs before
// any payment message is sent, so a retry can never send a payment twice.
const reconnectIfDisconnected = async (
  iframe: PayTheoryHostedFieldTransactional,
): Promise<ErrorResponse | null> => {
  if (iframe.connected) return null;
  let result = await iframe.resetToken();
  if (result.type === ResponseMessageTypes.ERROR && !iframe.connected) {
    result = await iframe.resetToken();
  }
  if (result.type === ResponseMessageTypes.ERROR && !iframe.connected) {
    return common.handleError(
      /^[A-Z][A-Z0-9_]*:/.test(result.error) ? result.error : `SOCKET_ERROR: ${result.error}`,
      result.error_id,
    );
  }
  return null;
};

const transactingFieldCheck = (field: PayTheoryHostedFieldTransactional): ErrorResponse | null => {
  const isInitialized = field.initialized;
  field.initialized = true;
  // Check to see if the field has already been used to complete an action
  if (field.complete) {
    return common.handleTypedError(
      ErrorType.ACTION_COMPLETE,
      'these fields have already been used to complete an action',
    );
    // Check to see if the field has already been initialized for an action
  } else if (isInitialized) {
    return common.handleTypedError(
      ErrorType.ACTION_IN_PROGRESS,
      'this function has already been called',
    );
    // Check to see if the field is valid and ready
  } else if (!field.valid) {
    // Reset the initialized flag so the field can be used again
    field.initialized = false;
    return common.handleTypedError(ErrorType.NOT_VALID, 'The transaction element is invalid');
    // Check to see if the field has connected to the socket and is ready
  } else if (!field.ready) {
    // Reset the initialized flag so the field can be used again
    field.initialized = false;
    return common.handleTypedError(ErrorType.NOT_READY, 'The transaction element is not ready');
  }
  return null;
};

export const transact = async (
  props: TransactProps,
): Promise<
  | ErrorResponse
  | ConfirmationResponse
  | SuccessfulTransactionResponse
  | FailedTransactionResponse
  | CashBarcodeResponse
> => {
  const transactingElement = findTransactingElement();
  if (transactingElement) {
    // Run field check and return error if one is found before proceeding
    const checkResult = transactingFieldCheck(transactingElement);
    if (checkResult) {
      return checkResult;
    } else {
      const reconnectError = await reconnectIfDisconnected(transactingElement);
      if (reconnectError) {
        // Nothing was sent: let the merchant try again
        transactingElement.initialized = false;
        return reconnectError;
      }
      // Setting to true so that the transact function can't be called again until the transaction is complete
      transactingElement.initialized = true;
      const newProps = common.parseInputParams(props) as ModifiedTransactProps;
      const { payorInfo, customerInfo, shippingDetails } = newProps;
      newProps.payorInfo = payorInfo ?? customerInfo ?? shippingDetails ?? {};
      // Adding line for backwards compatability. Default to what was passed into the transact function, then the one passed into create, then the default
      newProps.feeMode = newProps.feeMode
        ? newProps.feeMode
        : transactingElement.feeMode
          ? transactingElement.feeMode
          : MERCHANT_FEE;
      // @ts-expect-error Adding line for backwards compatibility
      newProps.feeMode = newProps.feeMode === 'interchange' ? MERCHANT_FEE : newProps.feeMode;
      // Check for validity of the transaction parameters
      const validity = valid.validTransactionParams(newProps);
      if (validity) return validity;
      const { amount, payTheoryData, metadata = {}, feeMode, confirmation = false } = newProps;
      const formattedPayor = valid.formatPayorObject(newProps.payorInfo ?? {});

      try {
        const data: TransactDataObject = {
          amount,
          payorInfo: formattedPayor,
          payTheoryData,
          metadata,
          fee_mode: feeMode,
          confirmation,
        };
        const response = await transactingElement.transact(data, transactingElement);
        let parsedResponse = parseResponse(response) as
          | ErrorResponse
          | ConfirmationResponse
          | SuccessfulTransactionResponse
          | FailedTransactionResponse
          | CashBarcodeResponse;
        if (parsedResponse.type === ResponseMessageTypes.CASH) {
          parsedResponse = await localizeCashBarcodeUrl(parsedResponse);
        }
        updateElementFromAction(parsedResponse, transactingElement);
        sendObserverMessage(parsedResponse);
        return parsedResponse;
      } catch (e: unknown) {
        if (e instanceof Error) {
          return common.handleError(e.message);
        } else {
          return common.handleError('An unknown error occurred');
        }
      }
    }
  } else {
    return common.handleTypedError(
      ErrorType.TRANSACTING_FIELD_ERROR,
      'No transacting fields found',
    );
  }
};

export const confirm = async (): Promise<
  ErrorResponse | SuccessfulTransactionResponse | FailedTransactionResponse
> => {
  const transactingElement = findTransactingElement();
  if (transactingElement) {
    const reconnectError = await reconnectIfDisconnected(transactingElement);
    if (reconnectError) return reconnectError;
    try {
      const response = await transactingElement.capture();
      const parsedResult = parseResponse(response) as
        ErrorResponse | SuccessfulTransactionResponse | FailedTransactionResponse;
      updateElementFromAction(parsedResult, transactingElement);
      sendObserverMessage(parsedResult, true);
      return parsedResult;
    } catch (e: unknown) {
      if (e instanceof Error) {
        return common.handleError(e.message);
      } else {
        return common.handleError('An unknown error occurred');
      }
    }
  } else {
    return common.handleTypedError(
      ErrorType.TRANSACTING_FIELD_ERROR,
      'No transacting fields found',
    );
  }
};

export const cancel = async (): Promise<true | ErrorResponse> => {
  const transactingElement = findTransactingElement();
  if (transactingElement) {
    try {
      return await transactingElement.cancel();
    } catch (e: unknown) {
      if (e instanceof Error) {
        return common.handleError(e.message);
      } else {
        return common.handleError('An unknown error occurred');
      }
    }
  }
};

export const tokenizePaymentMethod = async (
  props: TokenizeProps,
): Promise<TokenizedPaymentMethodResponse | FailedTokenizationResponse | ErrorResponse> => {
  const transactingElement = findTransactingElement();
  if (transactingElement) {
    // Run field check and return error if one is found before proceeding
    const checkResult = transactingFieldCheck(transactingElement);
    if (checkResult) {
      return checkResult;
    } else {
      const reconnectError = await reconnectIfDisconnected(transactingElement);
      if (reconnectError) {
        // Nothing was sent: let the merchant try again
        transactingElement.initialized = false;
        return reconnectError;
      }
      transactingElement.initialized = true;
      const {
        payorInfo = {},
        payorId,
        metadata = {},
        billingInfo,
        skipValidation,
        expandedResponse,
      } = props;
      //validate the input param types
      let error = valid.isValidTokenizeParams(payorInfo, metadata);
      if (error) return error;
      //validate the payorInfo
      error = valid.isValidPayorInfo(payorInfo);
      if (error) return error;
      // validate the payorId
      error = valid.isValidPayorDetails(payorInfo, payorId);
      if (error) return error;
      // validate the billingInfo
      error = valid.isValidBillingInfo(billingInfo);
      if (error) return error;
      const formattedPayor = valid.formatPayorObject(payorInfo);
      try {
        const data: TokenizeProps = {
          payorInfo: formattedPayor,
          metadata,
          payorId,
          billingInfo,
          skipValidation,
          expandedResponse,
        };
        const result = await transactingElement.tokenize(data, transactingElement);
        //console.log('Tokenize Response', result);
        const parsedResult = parseResponse(result);
        updateElementFromAction(parsedResult, transactingElement);
        // If the tokenization was successful but the validation was skipped, reset the fields
        // This allows the user to modify the fields and tokenize again without getting an error
        if (parsedResult.type === ResponseMessageTypes.TOKENIZED && skipValidation) {
          for (const id of transactingWebComponentIds) {
            const elements = document.getElementsByName(id);
            if (elements.length) {
              const transactingElement = elements[0] as PayTheoryHostedFieldTransactional;
              transactingElement.initialized = false;
              transactingElement.complete = false;
              transactingElement.connected = false;
            }
          }
        }
        sendObserverMessage(parsedResult);
        return parsedResult as
          TokenizedPaymentMethodResponse | FailedTokenizationResponse | ErrorResponse;
      } catch (e: unknown) {
        if (e instanceof Error) {
          return common.handleError(e.message);
        } else {
          return common.handleError('An unknown error occurred');
        }
      }
    }
  } else {
    return common.handleTypedError(
      ErrorType.TRANSACTING_FIELD_ERROR,
      'No transacting fields found',
    );
  }
};

export const activateCardPresentDevice = (): ErrorResponse | true => {
  return true;
};

export const updateAmount = async (amount: number): Promise<ErrorResponse | true> => {
  const error = valid.isValidAmount(amount);
  if (error) {
    return error;
  }

  const foundFields: PayTheoryHostedFieldTransactional[] = [];
  // Loop through the hosted fields and check if they are ready and connected. If so add to the foundFields array
  for (const id of transactingWebComponentIds) {
    const elements = document.getElementsByName(id);
    if (elements.length) {
      const transactingElement = elements[0] as PayTheoryHostedFieldTransactional;
      if (!transactingElement.ready) {
        return common.handleTypedError(
          ErrorType.NOT_READY,
          'Not all fields are ready to update the amount',
        );
      }
      const reconnectError = await reconnectIfDisconnected(transactingElement);
      if (reconnectError) return reconnectError;
      foundFields.push(transactingElement);
    }
  }

  // Return an error if there are no fields to update the amount for
  if (foundFields.length === 0) {
    return common.handleTypedError(
      ErrorType.NO_FIELDS,
      'There are no PayTheory fields to update the amount for',
    );
  }

  // Loop through the foundFields and update the amount for each
  for (const transactingElement of foundFields) {
    if (transactingElement.amount !== amount) {
      // Set the amount to the new amount and reset the fee so it can be recalculated
      transactingElement.amount = amount;
      transactingElement.fee = undefined;
    }
  }

  return true;
};
