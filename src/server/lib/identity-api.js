import { config } from '~/src/config/index.js'
import { PURPOSE } from '~/src/server/common/constants/purposes.js'
import { TRANSPORT } from '~/src/server/common/constants/transport.js'
import {
  bearerHeaders,
  delJson,
  getJson,
  isBadRequestError,
  isNotFoundError,
  patchJson,
  postJson
} from '~/src/server/common/helpers/fetch.js'
import { hashId } from '~/src/server/common/helpers/hash-id.js'

const baseUrl = config.get('identityApi.url')

/**
 * Downstream client for forms-identity-api (internal network). Thin
 * transport wrappers only — journey decisions live in the signin service.
 *
 * The interaction uid is also the `_interaction` cookie value, so every call
 * keys the OTP record by a digest of it rather than the uid itself. The API
 * treats the uid as an opaque string, and the digest is deterministic, so it
 * stores and matches the digest with no change of its own. All four sites
 * have to agree: a digest on one side and a plaintext uid on the other gives
 * a 404, not an error.
 * @typedef {{ status: 'otp-issued' } | { status: 'locked-out', lockedUntil: string }} RequestResult
 * @typedef {{ status: 'invalid' } | { status: 'invalid-code-format' } | { status: 'invalid-code-consumed-or-expired' } | { status: 'phone-required' } | { status: 'signed-in', accountId: string } | { status: 'valid' }} VerifyResult
 * @typedef {{ status: 'valid' } | { status: 'invalid' } | { status: 'invalid-phone' } | { status: 'signed-in', accountId: string } | { status: 'same-as-current' } | { status: 'already-in-use' }} CompleteResult
 */

/**
 * Mints and emails a security code for the interaction, unless the address
 * has asked for too many and is locked out
 * @param {{ uid: string, email: string, purpose: PurposeType, accountId?: string, serviceName?: string, language: string }} input
 * @param {string} token
 * @returns {Promise<RequestResult>}
 */
export async function requestOtpViaEmail(
  { uid, email, purpose, accountId, serviceName, language },
  token
) {
  const { body } = await postJson(new URL('/otp/request', baseUrl), {
    payload: {
      uid: hashId(uid),
      target: email,
      transport: TRANSPORT.EMAIL.toUpperCase(),
      purpose,
      accountId,
      serviceName,
      language
    },
    headers: bearerHeaders(token)
  })
  return /** @type {RequestResult} */ (body)
}

/**
 * Mints and emails a security code for the interaction.
 * The phone number is not passed here, but read from the account record in the DB.
 * @param {{ uid: string, accountId: string, purpose: PurposeType, language: string, serviceName?: string }} input
 * @param {string} token
 * @returns {Promise<RequestResult>}
 */
export async function requestOtpViaSms(
  { uid, accountId, purpose, language, serviceName },
  token
) {
  const { body } = await postJson(new URL('/otp/request', baseUrl), {
    payload: {
      uid: hashId(uid),
      accountId,
      transport: TRANSPORT.SMS.toUpperCase(),
      purpose,
      language,
      serviceName
    },
    headers: bearerHeaders(token)
  })
  return /** @type {RequestResult} */ (body)
}

/**
 * Verifies a security code
 * @param {{ uid: string, code: string, purpose?: PurposeType, id?: string }} input
 * @param {string} token
 * @returns {Promise<VerifyResult>}
 */
export async function verifyOtp(
  { uid, code, id, purpose = PURPOSE.SIGNIN_VERIFY_EMAIL },
  token
) {
  const { body } = await postJson(new URL('/otp/verify', baseUrl), {
    payload: { uid: hashId(uid), code, purpose, id },
    headers: bearerHeaders(token)
  })
  return /** @type {VerifyResult} */ (body)
}

/**
 * Completes JIT signup with the recovery phone number
 * @param {{ uid: string, phone: string }} input
 * @param {string} token
 * @returns {Promise<CompleteResult>}
 */
export async function completeSignup({ uid, phone }, token) {
  try {
    const { body } = await postJson(new URL('/accounts', baseUrl), {
      payload: { uid: hashId(uid), phone },
      headers: bearerHeaders(token)
    })
    return /** @type {CompleteResult} */ (body)
  } catch (err) {
    if (isBadRequestError(err)) {
      return { status: 'invalid-phone' }
    }
    throw err
  }
}

/**
 * The OTP target (email or sms) that was sent a code (display data for the
 * check-your-email/check-your-phone page)
 * @param {string} uid
 * @param {string} token
 * @param {PurposeType} [purpose]
 * @returns {Promise<string | null>} null when no code has been requested
 */
export async function getOtpTarget(
  uid,
  token,
  purpose = PURPOSE.SIGNIN_VERIFY_EMAIL
) {
  const otp = await getOtp(uid, token, purpose)
  return otp?.target ?? null
}

/**
 * Account lookup backing the provider's claims/userinfo and the account page
 * @param {string} id
 * @param {string} token
 * @returns {Promise<{ id: string, email: string, phone?: string } | null>} null when unknown
 */
export async function getAccount(id, token) {
  try {
    const { body } = await getJson(
      new URL(`/accounts/${encodeURIComponent(id)}`, baseUrl),
      { headers: bearerHeaders(token) }
    )
    return /** @type {{ id: string, email: string, phone?: string }} */ (body)
  } catch (err) {
    if (isNotFoundError(err)) {
      return null
    }
    throw err
  }
}

/**
 * Reports that a user signed out, so forms-identity-api can audit it
 * @param {string} id - the account id, which is also the OIDC `sub`
 * @param {string} token
 * @returns {Promise<void>}
 */
export async function reportSignOut(id, token) {
  await postJson(
    new URL(`/accounts/${encodeURIComponent(id)}/sign-out`, baseUrl),
    { headers: bearerHeaders(token) }
  )
}

/**
 * Information regarding a sign-in code (sucha as target it was sent to (display data for the
 * check-your-email page), whether ist has been consumed, and whether it has been verified.
 * @param {string} uid
 * @param {string} token
 * @param {PurposeType} purpose
 * @returns {Promise<{ target: string, verified: boolean, consumed: boolean } | null >} null when no code has been requested
 */
export async function getOtp(uid, token, purpose) {
  try {
    const { body } = await getJson(
      new URL(`/otp/${hashId(uid)}/${purpose}`, baseUrl),
      {
        headers: bearerHeaders(token)
      }
    )
    const bodyTyped =
      /** @type {{ target: string, verified: boolean, consumed: boolean }} */ (
        body
      )
    return {
      target: bodyTyped.target,
      consumed: bodyTyped.consumed,
      verified: bodyTyped.verified
    }
  } catch (err) {
    if (isNotFoundError(err)) {
      return null
    }
    throw err
  }
}

/**
 * Completes JIT change email address. The language is that of the email sent
 * to the previous address.
 * @param {{ uid: string, accountId: string, language: string }} input
 * @param {string} token
 * @returns {Promise<CompleteResult>}
 */
export async function updateEmail({ uid, accountId, language }, token) {
  const { body } = await patchJson(
    new URL(`/accounts/${hashId(uid)}/${accountId}/email`, baseUrl),
    {
      payload: { language },
      headers: bearerHeaders(token)
    }
  )
  return /** @type {CompleteResult} */ (body)
}

/**
 * Completes JIT change phone number
 * @param {{ uid: string, accountId: string, phone: string }} input
 * @param {string} token
 * @returns {Promise<CompleteResult>}
 */
export async function updatePhone({ uid, accountId, phone }, token) {
  try {
    const { body } = await patchJson(
      new URL(`/accounts/${hashId(uid)}/${accountId}/phone`, baseUrl),
      {
        payload: { phone },
        headers: bearerHeaders(token)
      }
    )
    return /** @type {CompleteResult} */ (body)
  } catch (err) {
    if (isBadRequestError(err)) {
      return { status: 'invalid-phone' }
    }
    throw err
  }
}

/**
 * Deletes the account based on the email that was verified from the OTP
 * @param {{ uid: string, accountId: string }} input
 * @param {string} token
 * @returns {Promise<CompleteResult>}
 */
export async function deleteAccount({ uid, accountId }, token) {
  const { body } = await delJson(
    new URL(`/accounts/${hashId(uid)}/${accountId}`, baseUrl),
    {
      headers: bearerHeaders(token)
    }
  )
  return /** @type {CompleteResult} */ (body)
}

/**
 * @typedef {{ language: string, serviceName?: string }} MessageOptions
 * @typedef {{ status: 'otp-issued' } | { status: 'locked-out', lockedUntil: string } | { status: 'invalid' } | { status: 'invalid-phone' } | { status: 'not-matched' }} RecoveryRequestResult
 * @typedef {{ status: 'valid' } | { status: 'invalid-phone' }} RecoveryPhoneCheckResult
 * @typedef {{ status: 'otp-issued' } | { status: 'locked-out', lockedUntil: string } | { status: 'invalid' } | { status: 'same-as-current' } | { status: 'already-in-use' }} RecoveryEmailResult
 * @typedef {{ status: 'valid' } | { status: 'invalid' } | { status: 'invalid-code-format' } | { status: 'invalid-code-consumed-or-expired' }} RecoveryVerifyResult
 * @typedef {{ status: 'signed-in', accountId: string, endedSessions?: EndedSession[] } | { status: 'invalid' } | { status: 'invalid-code-format' } | { status: 'invalid-code-consumed-or-expired' } | { status: 'same-as-current' } | { status: 'already-in-use' }} RecoveryCompleteResult
 */

/**
 * Posts to one of the account recovery routes. The interaction uid is
 * hashed, as for every other call.
 * @param {string} path
 * @param {{ uid: string } & Record<string, unknown>} payload
 * @param {string} token
 */
async function postRecovery(path, { uid, ...rest }, token) {
  const { body } = await postJson(new URL(path, baseUrl), {
    payload: { uid: hashId(uid), ...rest },
    headers: bearerHeaders(token)
  })
  return body
}

/**
 * Account recovery, first step: checks the email address and phone number
 * and sends a code to the phone number when they match an account. The API
 * answers not-matched, and sends nothing, when they do not.
 * @param {{ uid: string, email: string, phone: string } & MessageOptions} input
 * @param {string} token
 * @returns {Promise<RecoveryRequestResult>}
 */
export async function startRecovery(input, token) {
  return /** @type {RecoveryRequestResult} */ (
    await postRecovery('/recovery/start', input, token)
  )
}

/**
 * Account recovery: checks only the format of a phone number, with the rule
 * the API uses for the first step. It reads no data and sends nothing, so it
 * does not take the interaction uid.
 * @param {{ phone: string }} input
 * @param {string} token
 * @returns {Promise<RecoveryPhoneCheckResult>}
 */
export async function checkRecoveryPhone({ phone }, token) {
  const { body } = await postJson(new URL('/recovery/phone/check', baseUrl), {
    payload: { phone },
    headers: bearerHeaders(token)
  })
  return /** @type {RecoveryPhoneCheckResult} */ (body)
}

/**
 * Account recovery: sends the phone code again
 * @param {{ uid: string } & MessageOptions} input
 * @param {string} token
 * @returns {Promise<RecoveryRequestResult>}
 */
export async function resendRecoveryPhoneCode(input, token) {
  return /** @type {RecoveryRequestResult} */ (
    await postRecovery('/recovery/phone/resend', input, token)
  )
}

/**
 * Account recovery: checks the phone code
 * @param {{ uid: string, code: string }} input
 * @param {string} token
 * @returns {Promise<RecoveryVerifyResult>}
 */
export async function verifyRecoveryPhone(input, token) {
  return /** @type {RecoveryVerifyResult} */ (
    await postRecovery('/recovery/phone/verify', input, token)
  )
}

/**
 * Account recovery: sends a code to the new email address
 * @param {{ uid: string, email: string } & MessageOptions} input
 * @param {string} token
 * @returns {Promise<RecoveryEmailResult>}
 */
export async function requestRecoveryEmail(input, token) {
  return /** @type {RecoveryEmailResult} */ (
    await postRecovery('/recovery/email', input, token)
  )
}

/**
 * Account recovery: sends the email code again
 * @param {{ uid: string } & MessageOptions} input
 * @param {string} token
 * @returns {Promise<RecoveryEmailResult>}
 */
export async function resendRecoveryEmailCode(input, token) {
  return /** @type {RecoveryEmailResult} */ (
    await postRecovery('/recovery/email/resend', input, token)
  )
}

/**
 * Account recovery, last step: checks the email code, changes the email
 * address on the account and returns the account to sign in. The language is
 * that of the email sent to the previous address. The API also ends the
 * other sessions of the account and returns the client sessions it ended.
 * @param {{ uid: string, code: string, language: string }} input
 * @param {string} token
 * @returns {Promise<RecoveryCompleteResult>}
 */
export async function completeRecovery(input, token) {
  return /** @type {RecoveryCompleteResult} */ (
    await postRecovery('/recovery/complete', input, token)
  )
}

/**
 * @import { EndedSession } from '~/src/server/oidc/backchannel-logout.js'
 * @import { PurposeType } from '~/src/server/common/constants/purposes.js'
 */
