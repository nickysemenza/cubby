/**
 * The bank ledger's payment-notice problem scopes (`bankEvent` keys
 * `work:payment-notice:<emailId>`). The bank owns the key family and the gap
 * it publishes; Purchase money supplies the notice evidence through
 * `BankPaymentNotices` when the kernel module is composed.
 */
export const paymentNoticePrefix = "work:payment-notice:";
