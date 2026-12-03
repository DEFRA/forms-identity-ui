import Boom from '@hapi/boom'
import Joi from 'joi'

import { PURPOSE } from '~/src/server/common/constants/purposes.js'
import * as identityApi from '~/src/server/lib/identity-api.js'
import { getServiceToken } from '~/src/server/lib/service-token.js'
import {
  ALREADY_IN_USE,
  CODE_SENT,
  INVALID_CODE,
  INVALID_CODE_CONSUMED_OR_EXPIRED,
  INVALID_CODE_FORMAT,
  INVALID_EMAIL,
  INVALID_PHONE,
  LOCKED_OUT,
  NOT_MATCHED,
  OTP_ISSUED,
  RESTART,
  SAME_AS_CURRENT,
  SIGNED_IN,
  VALID
} from '~/src/server/services/outcomes.js'

const emailSchema = Joi.string().email().required()

/**
 * The outcome of a field check: the error message key for each field that
 * failed, in page order
 * @typedef {{ field: string, errorKey: string }} FieldError
 */

/**
 * Journey outcomes for the account recovery pages ("I can't access my
 * email"). Plain data that the route handlers turn into responses.
 * @typedef {{ outcome: 'invalid', email: string, phone: string, errors: FieldError[] }
 *   | { outcome: 'not-matched', email: string, phone: string }
 *   | { outcome: 'code-sent' }
 *   | { outcome: 'locked-out', lockedUntil: Date }} DetailsOutcome
 * @typedef {{ outcome: 'code-sent' }
 *   | { outcome: 'locked-out', lockedUntil: Date }
 *   | { outcome: 'restart' }} ResendOutcome
 * @typedef {{ outcome: 'valid' }
 *   | { outcome: 'invalid-code', errorKey: string }
 *   | { outcome: 'invalid-code-consumed-or-expired' }} PhoneCodeOutcome
 * @typedef {{ outcome: 'code-sent' }
 *   | { outcome: 'invalid-email', email: string, errorKey: string }
 *   | { outcome: 'locked-out', lockedUntil: Date }
 *   | { outcome: 'restart' }} NewEmailOutcome
 * @typedef {{ outcome: 'signed-in', accountId: string, endedSessions: EndedSession[] }
 *   | { outcome: 'invalid-code', errorKey: string }
 *   | { outcome: 'invalid-code-consumed-or-expired' }
 *   | { outcome: 'invalid-email', errorKey: string }} CompleteOutcome
 * @typedef {{ language: string, serviceName?: string }} MessageOptions
 * @import { EndedSession } from '~/src/server/oidc/backchannel-logout.js'
 */

/**
 * The error message key for an email address, or undefined when it is valid
 * @param {string} email - trimmed
 * @param {string} requiredKey - the message for an empty field
 */
function emailErrorKey(email, requiredKey) {
  if (!email) {
    return requiredKey
  }

  return emailSchema.validate(email).error
    ? 'common.emailAddressFormatError'
    : undefined
}

/**
 * Turns a code request answer into a journey outcome. Any other answer is a
 * fault, so the user is never told to check for a code that is not coming.
 * @param {{ status: string, lockedUntil?: string }} result
 * @returns {{ outcome: 'code-sent' } | { outcome: 'locked-out', lockedUntil: Date } | null} null for invalid
 */
function codeRequestOutcome(result) {
  if (result.status === OTP_ISSUED) {
    return { outcome: CODE_SENT }
  }
  if (result.status === LOCKED_OUT) {
    return {
      outcome: LOCKED_OUT,
      lockedUntil: new Date(/** @type {string} */ (result.lockedUntil))
    }
  }
  if (result.status === 'invalid') {
    return null
  }

  throw Boom.badImplementation(
    `Unexpected recovery code request status: ${result.status}`
  )
}

/**
 * The error message key for a code the API refused
 * @param {string} status
 */
function codeErrorKeyFor(status) {
  return status === INVALID_CODE_FORMAT
    ? 'otp.codeFormatError'
    : 'signin.code.errorInvalid'
}

/**
 * Checks the email address and phone number entered on the first page and
 * returns an error for each field that fails, in page order.
 *
 * The phone number format is checked here only when the email address has
 * an error. In that case the first recovery step cannot run, so the API's
 * phone check is called on its own to report both errors together. When the
 * email address is valid, a phone number that is present is not checked
 * here: the first recovery step checks its format.
 * @param {string} email - the email address, trimmed
 * @param {string} phone - the phone number, trimmed
 * @returns {Promise<FieldError[]>} the field errors; empty when the first
 *   recovery step can be called
 */
async function detailsErrors(email, phone) {
  /** @type {FieldError[]} */
  const errors = []

  const emailError = emailErrorKey(email, 'common.emailAddressRequired')
  if (emailError) {
    errors.push({ field: 'email', errorKey: emailError })
  }

  if (!phone) {
    errors.push({ field: 'phone', errorKey: 'common.phoneNumberRequired' })
  } else if (emailError) {
    const check = await identityApi.checkRecoveryPhone(
      { phone },
      await getServiceToken()
    )
    if (check.status === INVALID_PHONE) {
      errors.push({ field: 'phone', errorKey: 'common.phoneNumberFormatError' })
    }
  } else {
    /* Nothing to do here */
  }

  return errors
}

/**
 * First page: checks both fields, then asks the API to send a code to the
 * phone number. Both fields are checked together, so the error summary
 * lists every error. The phone number format is checked by the API: by its
 * phone check when the email address has an error, and by the first
 * recovery step otherwise.
 * @param {string} uid
 * @param {{ email?: string, phone?: string }} fields
 * @param {MessageOptions} options
 * @returns {Promise<DetailsOutcome>}
 */
export async function submitDetails(uid, fields, options) {
  const email = (fields.email ?? '').trim()
  const phone = (fields.phone ?? '').trim()

  const errors = await detailsErrors(email, phone)
  if (errors.length) {
    return { outcome: 'invalid', email, phone, errors }
  }

  const result = await identityApi.startRecovery(
    { uid, email, phone, ...options },
    await getServiceToken()
  )

  if (result.status === INVALID_PHONE) {
    return {
      outcome: 'invalid',
      email,
      phone,
      errors: [{ field: 'phone', errorKey: 'common.phoneNumberFormatError' }]
    }
  }

  // the email address and phone number do not match an account, so the
  // user can enter different details or create a new sign-in
  if (result.status === NOT_MATCHED) {
    return { outcome: NOT_MATCHED, email, phone }
  }

  const outcome = codeRequestOutcome(result)

  if (!outcome) {
    throw Boom.badImplementation('The recovery start was refused')
  }

  return outcome
}

/**
 * "Get security code" page: sends the phone code again
 * @param {string} uid
 * @param {MessageOptions} options
 * @returns {Promise<ResendOutcome>}
 */
export async function resendPhoneCode(uid, options) {
  const result = await identityApi.resendRecoveryPhoneCode(
    { uid, ...options },
    await getServiceToken()
  )

  return codeRequestOutcome(result) ?? { outcome: RESTART }
}

/**
 * "Check your phone" page: checks the code from the text message
 * @param {string} uid
 * @param {string | undefined} code
 * @returns {Promise<PhoneCodeOutcome>}
 */
export async function submitPhoneCode(uid, code) {
  const trimmed = (code ?? '').trim()

  if (!trimmed) {
    return { outcome: INVALID_CODE, errorKey: 'otp.enterCode' }
  }

  const result = await identityApi.verifyRecoveryPhone(
    { uid, code: trimmed },
    await getServiceToken()
  )

  if (result.status === VALID) {
    return { outcome: VALID }
  }
  if (result.status === INVALID_CODE_CONSUMED_OR_EXPIRED) {
    return { outcome: INVALID_CODE_CONSUMED_OR_EXPIRED }
  }

  return { outcome: INVALID_CODE, errorKey: codeErrorKeyFor(result.status) }
}

/**
 * The error message key for a new email address the API refused
 * @param {string} status
 */
function newEmailErrorKey(status) {
  return status === SAME_AS_CURRENT
    ? 'account.newEmail.errorSameAsCurrent'
    : 'account.newEmail.errorAlreadyTaken'
}

/**
 * "Enter your new email address" page: asks the API to send a code to the
 * new address
 * @param {string} uid
 * @param {string | undefined} email
 * @param {MessageOptions} options
 * @returns {Promise<NewEmailOutcome>}
 */
export async function submitNewEmail(uid, email, options) {
  const trimmed = (email ?? '').trim()
  const errorKey = emailErrorKey(trimmed, 'recovery.newEmail.required')

  if (errorKey) {
    return { outcome: INVALID_EMAIL, email: trimmed, errorKey }
  }

  const result = await identityApi.requestRecoveryEmail(
    { uid, email: trimmed, ...options },
    await getServiceToken()
  )

  if (result.status === SAME_AS_CURRENT || result.status === ALREADY_IN_USE) {
    return {
      outcome: INVALID_EMAIL,
      email: trimmed,
      errorKey: newEmailErrorKey(result.status)
    }
  }

  return codeRequestOutcome(result) ?? { outcome: RESTART }
}

/**
 * "Check your email" page: sends the email code again
 * @param {string} uid
 * @param {MessageOptions} options
 * @returns {Promise<ResendOutcome>}
 */
export async function resendEmailCode(uid, options) {
  const result = await identityApi.resendRecoveryEmailCode(
    { uid, ...options },
    await getServiceToken()
  )

  if (result.status === SAME_AS_CURRENT || result.status === ALREADY_IN_USE) {
    // The new address was taken after the first code was sent
    return { outcome: RESTART }
  }

  return codeRequestOutcome(result) ?? { outcome: RESTART }
}

/**
 * "Check your email" page: checks the email code. The API changes the email
 * address in the same call and returns the account to sign in.
 * @param {string} uid
 * @param {string | undefined} code
 * @param {string} language - the language of the email sent to the previous address
 * @returns {Promise<CompleteOutcome>}
 */
export async function submitEmailCode(uid, code, language) {
  const trimmed = (code ?? '').trim()

  if (!trimmed) {
    return { outcome: INVALID_CODE, errorKey: 'otp.enterCode' }
  }

  const result = await identityApi.completeRecovery(
    { uid, code: trimmed, language },
    await getServiceToken()
  )

  if (result.status === SIGNED_IN) {
    return {
      outcome: SIGNED_IN,
      accountId: result.accountId,
      endedSessions: result.endedSessions ?? []
    }
  }
  if (result.status === INVALID_CODE_CONSUMED_OR_EXPIRED) {
    return { outcome: INVALID_CODE_CONSUMED_OR_EXPIRED }
  }
  if (result.status === SAME_AS_CURRENT || result.status === ALREADY_IN_USE) {
    // Another account started to use the address after the code was sent
    return {
      outcome: INVALID_EMAIL,
      errorKey: newEmailErrorKey(result.status)
    }
  }

  return { outcome: INVALID_CODE, errorKey: codeErrorKeyFor(result.status) }
}

/**
 * The OTP record for a step of the recovery, for display and to check the
 * order of the steps
 * @param {string} uid
 * @param {'phone' | 'email'} step
 */
export async function getRecoveryOtp(uid, step) {
  return identityApi.getOtp(
    uid,
    await getServiceToken(),
    step === 'phone'
      ? PURPOSE.RECOVERY_VERIFY_PHONE
      : PURPOSE.RECOVERY_VERIFY_EMAIL
  )
}
