/* eslint no-console: ["error", { allow: ["warn", "error"] }] */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import common from '../common';
import * as valid from './validation';
import type {
  PayTheoryButtonInput,
  SuccessfulTransactionObject,
  ErrorResponse,
  CashBarcodeObject,
} from '../paytheory-sdk';
import { ModifiedCheckoutDetails } from '../common/format';
import PayTheoryCheckoutButton from '../components/pay-theory-checkout-button';
import PayTheoryOverlay from '../components/pay-theory-overlay';

const PopupCenter = (url: string, title: string, w: number, h: number) => {
  // Fixes dual-screen position                         Most browsers      Firefox
  // @ts-expect-error ignore screen error for firefox
  const dualScreenLeft: number = window.screenLeft ?? screen.left;
  // @ts-expect-error ignore screen error for firefox
  const dualScreenTop: number = window.screenTop ?? screen.top;

  const width = window.innerWidth
    ? window.innerWidth
    : document.documentElement.clientWidth
      ? document.documentElement.clientWidth
      : screen.width;
  const height = window.innerHeight
    ? window.innerHeight
    : document.documentElement.clientHeight
      ? document.documentElement.clientHeight
      : screen.height;

  const left = width / 2 - w / 2 + dualScreenLeft;
  const top = height / 2 - h / 2 + dualScreenTop;
  return window.open(
    url,
    title,
    'toolbar=no,directories=no,status=no,menubar=no,scrollbars=yes,resizable=yes, width=' +
      w +
      ', height=' +
      h +
      ', top=' +
      top +
      ', left=' +
      left,
  );
};

const getCheckoutButton = (): PayTheoryCheckoutButton | undefined => {
  const result = document.getElementById(common.checkoutButtonField);
  if (result) {
    return result as PayTheoryCheckoutButton;
  } else {
    return undefined;
  }
};

const getOverlay = (): PayTheoryOverlay | undefined => {
  const result = document.getElementById(common.payTheoryOverlay);
  if (result) {
    return result as PayTheoryOverlay;
  } else {
    return undefined;
  }
};

export default async (inputParams: PayTheoryButtonInput) => {
  const {
    apiKey,
    style,
    checkoutDetails,
    onReady,
    onClick,
    onError,
    onCancel,
    onSuccess,
    onBarcode,
  } = inputParams;

  // Validate the input parameters
  const modifiedCheckoutDetails = common.parseInputParams(
    checkoutDetails,
  ) as ModifiedCheckoutDetails;
  modifiedCheckoutDetails.feeMode = modifiedCheckoutDetails.feeMode
    ? modifiedCheckoutDetails.feeMode
    : common.defaultFeeMode;
  const { paymentName, callToAction, acceptedPaymentMethods } = modifiedCheckoutDetails;
  let removeErrorListener = Function.prototype;
  let removeHostedErrorListener = Function.prototype;
  // Putting error listener on the window and hosted button so that it can catch errors while it readies the session
  if (onError) {
    removeErrorListener = common.errorObserver(onError);
    removeHostedErrorListener = common.handleHostedFieldMessage(
      common.socketErrorTypeMessage,
      (message: ErrorResponse) => {
        onError(message.error);
      },
    );
  }

  // Validate the input parameters
  let error = valid.validTransactionParams(modifiedCheckoutDetails);
  if (error) return false;
  error = valid.validateHostedCheckoutParams(callToAction, acceptedPaymentMethods, paymentName);
  if (error) return false;

  // eslint-disable-next-line scanjs-rules/property_crypto
  const sessionId = self.crypto.randomUUID();
  // Fetch the PT Token
  const ptToken = await common.fetchPtToken(apiKey, sessionId);

  // Adding logic to onReady to receive the session data for redirecting to the hosted checkout page
  const onReadyWrapper = (data: { sessionId?: string }) => {
    // Remove the error listener because we added it to the button iFrame and do not want it to be called twice
    removeErrorListener();
    removeHostedErrorListener();
    if (data.sessionId) {
      const buttonElement = getCheckoutButton();
      tagFrame.session = data.sessionId;
      buttonElement.session = data.sessionId;
    }

    if (onReady) {
      onReady(true);
    }
  };

  let active = false;
  let completed = false;

  const finish = () => {
    active = false;
    clearTimeout(tagFrame.outcomeTimer);
    clearInterval(tagFrame.closeInterval);
    tagFrame.closeInterval = null;
    tagFrame.checkoutWindow = undefined;
    const container = getCheckoutButton();
    container.checkoutWindow = null;
    container.closeInterval = null;
    getOverlay()?.remove();
  };

  const closed = () => {
    if (!active || !tagFrame.closeInterval) return;
    clearInterval(tagFrame.closeInterval);
    tagFrame.closeInterval = null;
    getOverlay()?.remove();
    if (tagFrame.submissionPending) {
      // The payment may have been accepted. Keep the independent receipt listener alive.
      // eslint-disable-next-line scanjs-rules/call_setTimeout
      tagFrame.outcomeTimer = setTimeout(() => {
        if (!active) return;
        completed = true;
        finish();
        onError?.('Payment outcome could not be confirmed. Please do not pay again.');
      }, 55000);
      return;
    }
    const barcode = tagFrame.buttonBarcode;
    completed = Boolean(barcode);
    finish();
    if (barcode) onBarcode?.(JSON.parse(barcode) as CashBarcodeObject);
    else onCancel?.();
  };

  // Adding logic to onClick to handle opening the page and showing the overlay
  const onClickWrapper = () => {
    if (active || completed) return;
    const buttonElement = getCheckoutButton();

    // Open the hosted checkout page
    const hostedCheckoutUrl = `${common.hostedCheckoutEndpoint}/hosted?sessionId=${buttonElement.session}`;
    const hostedCheckout = PopupCenter(hostedCheckoutUrl, 'PayTheory Checkout', 700, 1000);
    if (!hostedCheckout) {
      onError?.('Unable to open checkout.');
      return;
    }
    active = true;
    tagFrame.submissionPending = false;
    tagFrame.checkoutWindow = hostedCheckout;
    hostedCheckout.focus();

    // Set checkout window to button element properties
    buttonElement.checkoutWindow = hostedCheckout;
    // eslint-disable-next-line scanjs-rules/call_setInterval
    tagFrame.closeInterval = setInterval(() => {
      if (hostedCheckout.closed) closed();
    }, 500);
    buttonElement.closeInterval = tagFrame.closeInterval;

    // Create the overlay and add the properties it needs before showing it
    const overlayElement = document.createElement(common.payTheoryOverlay) as PayTheoryOverlay;
    overlayElement.setAttribute('id', common.payTheoryOverlay);
    overlayElement.onCancel = () => {
      hostedCheckout.close();
      closed();
    };
    overlayElement.onFocus = () => {
      hostedCheckout.focus();
    };
    document.body.appendChild(overlayElement);

    //Add the token to the button component so that it can be used to open the button iframe
    const json = JSON.stringify({ origin: ptToken ? ptToken.origin : window.location.origin });
    const encodedJson = window.btoa(json);
    overlayElement.token = encodeURI(encodedJson);

    if (onClick) {
      onClick();
    }
  };

  const onSuccessWrapper = (message: { data: SuccessfulTransactionObject }) => {
    if (!active || completed) return;
    completed = true;
    const popup = tagFrame.checkoutWindow;
    finish();
    if (popup && !popup.closed) popup.close();
    onSuccess?.(message.data);
  };

  // Create the button element and add the listeners
  const tagFrame = document.createElement(common.checkoutButtonField) as PayTheoryCheckoutButton;
  tagFrame.setAttribute('id', `${common.checkoutButtonField}-wrapper`);
  tagFrame.onClick = onClickWrapper;
  tagFrame.onReady = onReadyWrapper;
  tagFrame.onSuccess = onSuccessWrapper;
  if (onError) tagFrame.onError = onError;
  // Append the button div to the wrapper div
  const buttonDiv = document.getElementById(common.checkoutButtonField);
  buttonDiv.appendChild(tagFrame);

  if (!ptToken || !ptToken['pt-token']) {
    return common.handleError(`NO_TOKEN: No pt-token found`);
  }

  //Add the token to the button component so that it can be used to open the button iframe
  const json = JSON.stringify({
    token: ptToken['pt-token'],
    origin: ptToken.origin,
    // The hosted button reads styles.button; style stays for older hosted builds
    style,
    styles: style ? { button: style } : undefined,
    checkoutDetails: modifiedCheckoutDetails,
  });
  const encodedJson = window.btoa(json);
  tagFrame.token = encodeURI(encodedJson);
};
