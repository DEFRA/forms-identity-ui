/**
 * Outcomes named once, so a typo cannot silently change a journey. Exported
 * because the route handlers branch on the same names, and the API returns
 * these same verdicts as its `status`.
 */
export const INVALID_EMAIL = 'invalid-email'
export const CODE_SENT = 'code-sent'
export const LOCKED_OUT = 'locked-out'
export const INVALID_CODE = 'invalid-code'
export const INVALID_CODE_FORMAT = 'invalid-code-format'
export const INVALID_CODE_CONSUMED_OR_EXPIRED =
  'invalid-code-consumed-or-expired'
export const PHONE_REQUIRED = 'phone-required'
export const INVALID_PHONE = 'invalid-phone'
export const ALREADY_IN_USE = 'already-in-use'
export const SAME_AS_CURRENT = 'same-as-current'
export const VALID = 'valid'
export const SIGNED_IN = 'signed-in'
export const RESTART = 'restart'
export const NOT_MATCHED = 'not-matched'
// the API's verdict on a code request; `code-sent` above is the journey
// outcome the UI turns it into
export const OTP_ISSUED = 'otp-issued'

/**
 * The error message key for a code the API refused: a badly formatted code
 * has its own message, and any other refusal is reported as a wrong code
 * @param {string} status - the API's verdict on the code
 * @returns {string}
 */
export function codeErrorKey(status) {
  return status === INVALID_CODE_FORMAT
    ? 'otp.codeFormatError'
    : 'signin.code.errorInvalid'
}

/**
 * Journey outcomes: plain data the route handlers translate into
 * responses (views, redirects, or completing the OIDC interaction)
 * @typedef {{ outcome: 'invalid-email', email: string, errorKey: string }
 *   | { outcome: 'code-sent', email: string }} EmailOutcome
 * @typedef {{ outcome: 'invalid-code', errorKey: string }
 *   | { outcome: 'invalid-code-consumed-or-expired' }
 *   | { outcome: 'signed-in', accountId: string }
 *   | { outcome: 'valid' }
 *   | { outcome: 'phone-required' }} CodeOutcome
 * @typedef {{ outcome: 'invalid-phone', phone: string, errorKey: string }
 *   | { outcome: 'signed-in', accountId: string }
 *   | { outcome: 'restart' }} PhoneOutcome
 */
