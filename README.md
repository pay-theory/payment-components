# Pay Theory Web SDK

[![Codacy Badge](https://app.codacy.com/project/badge/Grade/d446eeab0c444274bfa00aceca3f0875)](https://www.codacy.com/gh/pay-theory/payment-components?utm_source=github.com&utm_medium=referral&utm_content=pay-theory/payment-components&utm_campaign=Badge_Grade)
[![Codacy Badge](https://app.codacy.com/project/badge/Coverage/d446eeab0c444274bfa00aceca3f0875)](https://www.codacy.com/gh/pay-theory/payment-components/dashboard?utm_source=github.com&utm_medium=referral&utm_content=pay-theory/payment-components&utm_campaign=Badge_Coverage)
[![Known Vulnerabilities](https://snyk.io/test/github/pay-theory/payment-components/badge.svg?targetFile=package.json)](https://snyk.io/test/github/pay-theory/payment-components?targetFile=package.json)
[![NPM](https://img.shields.io/npm/v/@paytheory/payment-components.svg)](https://www.npmjs.com/package/@paytheory/payment-components)

The Pay Theory Web SDK is a set of fields and components that can be used to collect payment information to tokenize and create payment methods or payments.

For documentation on the SDK, visit [docs.paytheory.com](https://docs.paytheory.com).

## TypeScript types

`src/paytheory-sdk.ts` is the canonical public contract. `npm run build-types` emits two standalone
declaration files from it:

- `dist/paytheory-sdk.d.ts` is the partner-facing declaration. Declarations tagged `@internal` are
  stripped, so the checkout-portal-only surface (`checkoutContext`, `resendInvoiceEmail`) never
  appears in it. The CDN publication workflows upload this file next to `index.js`.
- `dist-internal/paytheory-sdk.d.ts` keeps the `@internal` declarations. It exists for the Pay
  Theory checkout portal, is never uploaded to the CDN, and is copied into that project from a
  local build.

Partners who load the SDK as a browser script can download the partner declaration into a
TypeScript project (for example, `types/paytheory-sdk.d.ts`) and make sure the directory is
included by `tsconfig.json`:

```json
{
  "include": ["src", "types"]
}
```

The declaration then provides type safety for the existing browser globals:

```typescript
await window.paytheory.transact({
  amount: 2500,
});
```

Partner code may also import individual types from the downloaded file. This is a type-only
import; the SDK implementation must still be loaded through the normal browser script.

```typescript
import type { TransactProps, TransactResult } from './types/paytheory-sdk';
```

SDK implementation modules also import partner-facing types from this canonical contract. Types
used only for internal transport or state remain next to their implementations.

## Handling an unresolved payment

When you supply an `idempotencyKey` and the payment outcome is still uncertain,
`transact()` or `confirm()` can return an `ERROR` with optional receipt details.
`IN_PROGRESS` means the original request is still running. `OUTCOME_UNKNOWN`
means the payment may have completed but its result could not be confirmed.
Neither state indicates a decline.

```typescript
// Use the key already saved for this payment attempt.
const result = await window.paytheory.transact({ amount: 2500, idempotencyKey });
if (result.type === 'ERROR') {
  if (result.receipt_state === 'IN_PROGRESS') {
    showProcessing(result.transaction_id);
  } else if (result.receipt_state === 'OUTCOME_UNKNOWN') {
    showUnconfirmed(result.transaction_id);
  } else {
    showError(result.error);
  }
}
```

The example uses your application's display functions. Keep the original
`transaction_id` for support. Check the original outcome before starting a new
payment. If you retry the same payment, reuse the same key and payment details.
The SDK never automatically resubmits the payment.

Older hosted fields and ordinary errors omit receipt details. Continue handling
the existing `error` string when they are absent. The `errorObserver` callback
continues to receive that string alone. If your application validates response
objects against a strict schema, allow the optional fields on `ERROR` results.
A sale receipt includes `receipt_state` and `transaction_id`. An authorization
receipt uses `authorization_id` in place of `transaction_id`. The two IDs never
appear together.

## License

MIT © [pay theory](https://github.com/pay-theory)
