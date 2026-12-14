import Boom from '@hapi/boom'

import * as identityApi from '~/src/server/lib/identity-api.js'
import { getServiceToken } from '~/src/server/lib/service-token.js'
import {
  CODE_SENT,
  LOCKED_OUT,
  OTP_ISSUED
} from '~/src/server/services/outcomes.js'

/**
 * Turns a code request answer into a journey outcome, or undefined when the
 * status is neither of the two that mean a code request was handled
 * @param {{ status: string, lockedUntil?: string }} result
 * @returns {{ outcome: 'code-sent' } | { outcome: 'locked-out', lockedUntil: Date } | undefined}
 */
export function codeRequestOutcome(result) {
  if (result.status === OTP_ISSUED) {
    return { outcome: CODE_SENT }
  }
  if (result.status === LOCKED_OUT) {
    return {
      outcome: LOCKED_OUT,
      lockedUntil: new Date(/** @type {string} */ (result.lockedUntil))
    }
  }

  return undefined
}

/**
 * The fault for a code request status that neither OTP request expects
 * @param {{ status?: unknown }} result
 */
function unexpectedStatus(result) {
  return Boom.badImplementation(
    `Unexpected code request status: ${String(result.status)}`
  )
}

/**
 * Wrapper for requesting an OTP via email
 * @param {string} uid
 * @param {string} email
 * @param {PurposeType} purpose
 * @param {{ accountId?: string, language: string, serviceName?: string }} options
 * Options:
 * accountId: the ID of the account
 * language: the language preference
 * serviceName: optional service name
 * @returns {Promise<{ outcome: 'code-sent', email: string } | { outcome: 'locked-out', lockedUntil: Date }>}
 */
export async function requestOtpViaEmail(
  uid,
  email,
  purpose,
  { accountId, serviceName, language }
) {
  const result = await identityApi.requestOtpViaEmail(
    { uid, email, purpose, accountId, serviceName, language },
    await getServiceToken()
  )

  const outcome = codeRequestOutcome(result)
  if (!outcome) {
    throw unexpectedStatus(result)
  }
  if (outcome.outcome === CODE_SENT) {
    return { ...outcome, email }
  }

  return outcome
}

/**
 * Wrapper for requesting an OTP via SMS
 * @param {string} uid
 * @param {PurposeType} purpose
 * @param {{ accountId: string, language: string, serviceName?: string }} options
 * Options:
 * accountId: the ID of the account
 * language: the language preference
 * serviceName: optional service name
 * @returns {Promise<{ outcome: 'code-sent' } | { outcome: 'locked-out', lockedUntil: Date }>}
 */
export async function requestOtpViaSms(
  uid,
  purpose,
  { accountId, language, serviceName }
) {
  const result = await identityApi.requestOtpViaSms(
    { uid, purpose, accountId, language, serviceName },
    await getServiceToken()
  )

  const outcome = codeRequestOutcome(result)
  if (!outcome) {
    throw unexpectedStatus(result)
  }

  return outcome
}

/**
 * @import { PurposeType } from '~/src/server/common/constants/purposes.js'
 */
