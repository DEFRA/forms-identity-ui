import Joi from 'joi'

import { ACCOUNT_RECOVERY_AMR } from '~/src/server/common/constants/authentication-methods.js'
import {
  SESSION_KEY_REGISTRATION_PHONE,
  sessionNames
} from '~/src/server/common/constants/session-names.js'
import { formatHoursUntil } from '~/src/server/common/helpers/duration.js'
import { getPhoneEndDigits } from '~/src/server/common/helpers/phone.js'
import { getLanguage } from '~/src/server/i18n/index.js'
import { sendBackchannelLogout } from '~/src/server/oidc/backchannel-logout.js'
import { signinFormCsp } from '~/src/server/plugins/blankie.js'
import {
  GATE,
  addTitleFlagToViewModel,
  commonOptions,
  finishLogin,
  formPayload,
  querySchema,
  uidParams
} from '~/src/server/routes/interaction.js'
import {
  CODE_SENT,
  INVALID_CODE_CONSUMED_OR_EXPIRED,
  INVALID_EMAIL,
  LOCKED_OUT,
  NOT_MATCHED,
  SIGNED_IN,
  VALID
} from '~/src/server/services/outcomes.js'
import * as recoveryService from '~/src/server/services/recovery-service.js'

/**
 * The pages of the "I can't access my email" journey, relative to
 * /interaction/{uid}
 */
const PAGE = /** @type {const} */ ({
  cantAccess: 'recover/cant-access',
  register: 'recover/register',
  checkPhone: 'recover/check-phone',
  checkPhoneExpired: 'recover/check-phone/expired',
  getSecurityCode: 'recover/get-security-code',
  newEmail: 'recover/new-email',
  checkNewEmail: 'recover/check-new-email',
  checkNewEmailExpired: 'recover/check-new-email/expired',
  checkNewEmailResend: 'recover/check-new-email/resend'
})

/**
 * The address of a page of the journey
 * @param {string} uid
 * @param {string} page
 */
function pagePath(uid, page) {
  return `/interaction/${uid}/${page}`
}

/**
 * Options for a form post, as on the sign-in pages
 * @param {Joi.ObjectSchema} payload
 */
function postOptions(payload) {
  return {
    validate: { params: uidParams, payload, query: querySchema },
    plugins: { blankie: signinFormCsp },
    pre: [GATE],
    auth: /** @type {const} */ (false)
  }
}

const detailsPayload = Joi.object({
  crumb: Joi.string().optional(),
  email: Joi.string().allow('').optional(),
  phone: Joi.string().allow('').optional()
})

const registerPayload = Joi.object({
  crumb: Joi.string().optional(),
  phone: Joi.string().allow('').optional()
})

const crumbPayload = Joi.object({ crumb: Joi.string().optional() })

/* eslint-disable jsdoc/reject-any-type -- hapi request refs are invariant, so only any-ref helpers can be shared by payload-narrowed routes */

/**
 * The language and form name for the messages the API sends
 * @param {Request<any>} request
 * @param {InteractionDetails} details
 */
function messageOptions(request, details) {
  return {
    language: getLanguage(request.query, request.yar),
    serviceName: /** @type {string | undefined} */ (details.params.service_name)
  }
}

/**
 * The locked-out page, shown when too many codes were requested for the
 * phone number or email address
 * @param {Request<any>} request
 * @param {ResponseToolkit<any>} h
 * @param {Date} lockedUntil
 */
function lockedOutView(request, h, lockedUntil) {
  return addTitleFlagToViewModel(h, 'interaction/locked-out', {
    retryAfter: formatHoursUntil(
      lockedUntil,
      getLanguage(request.query, request.yar)
    )
  })
}

/**
 * The error message key for one field, or undefined
 * @param {FieldError[]} errors
 * @param {string} field
 */
function fieldErrorKey(errors, field) {
  return errors.find((error) => error.field === field)?.errorKey
}

/**
 * Takes the success banner flag set when a code was sent again
 * @param {Request<any>} request
 */
function takeResendNotification(request) {
  return Boolean(
    request.yar.flash(sessionNames.codeResendSuccessNotification).at(0)
  )
}

/**
 * The "Check your phone" page
 * @param {ResponseToolkit<any>} h
 * @param {string} uid
 * @param {string} phone - the number the user typed, as the API stored it
 * @param {{ errorKey?: string, showResendNotification?: boolean }} [extra]
 */
function checkPhoneView(h, uid, phone, extra = {}) {
  return addTitleFlagToViewModel(h, 'interaction/recover-check-phone', {
    uid,
    phoneEndDigits: getPhoneEndDigits(phone),
    backLink: { href: pagePath(uid, PAGE.cantAccess) },
    ...extra
  })
}

/**
 * The "Check your email" page
 * @param {ResponseToolkit<any>} h
 * @param {string} uid
 * @param {string} email - the new email address
 * @param {{ errorKey?: string, showResendNotification?: boolean }} [extra]
 */
function checkNewEmailView(h, uid, email, extra = {}) {
  return addTitleFlagToViewModel(h, 'interaction/recover-check-new-email', {
    uid,
    email,
    backLink: { href: pagePath(uid, PAGE.newEmail) },
    ...extra
  })
}

/**
 * The "Enter your new email address" page
 * @param {ResponseToolkit<any>} h
 * @param {string} uid
 * @param {{ email?: string, errorKey?: string }} [extra]
 */
function newEmailView(h, uid, extra = {}) {
  return addTitleFlagToViewModel(h, 'interaction/recover-new-email', {
    uid,
    backLink: { href: pagePath(uid, PAGE.checkPhone) },
    ...extra
  })
}

/* eslint-enable jsdoc/reject-any-type */

/**
 * The phone code record when the journey has reached the phone code step,
 * or null. A step reached out of order starts the journey again.
 * @param {string} uid
 */
async function getPhoneStep(uid) {
  const otp = await recoveryService.getRecoveryOtp(uid, 'phone')
  return otp && !otp.consumed ? otp : null
}

/**
 * The phone code record when the phone code has been checked, or null
 * @param {string} uid
 */
async function getVerifiedPhoneStep(uid) {
  const otp = await getPhoneStep(uid)
  return otp?.verified ? otp : null
}

/**
 * The email code record when a code has been sent to the new address and
 * not used, or null
 * @param {string} uid
 */
async function getEmailStep(uid) {
  const otp = await recoveryService.getRecoveryOtp(uid, 'email')
  return otp && !otp.consumed && (await getVerifiedPhoneStep(uid)) ? otp : null
}

/**
 * Account recovery pages for a user who cannot access the email address on
 * their sign-in ("I can't access my email"). The user proves they hold the
 * phone number on the account, gives a new email address, proves they hold
 * that too, and is then signed in with the email address changed.
 *
 * When the email address and phone number do not match an account, the
 * first step shows a page that says so. From there the user can enter
 * different details, or create a new sign-in with the details they typed:
 * that starts the usual sign-in, with a code sent to the email address and
 * the phone number filled in on the phone page. Every route runs behind the
 * interaction gate. The order of the steps is enforced by
 * the API; the checks here only decide which page to show.
 */
export default /** @type {ServerRoute[]} */ (
  /** @type {unknown[]} */ ([
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.cantAccess}`,
      options: commonOptions,
      handler(request, h) {
        const { uid } = request.pre.details

        return addTitleFlagToViewModel(h, 'interaction/recover-cant-access', {
          uid,
          backLink: { href: `/interaction/${uid}/email` }
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { email?: string, phone?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.cantAccess}`,
      options: postOptions(detailsPayload),
      async handler(request, h) {
        const details = request.pre.details
        const { uid } = details
        const result = await recoveryService.submitDetails(
          uid,
          request.payload,
          messageOptions(request, details)
        )

        if (result.outcome === CODE_SENT) {
          return h.redirect(pagePath(uid, PAGE.checkPhone))
        }
        if (result.outcome === LOCKED_OUT) {
          return lockedOutView(request, h, result.lockedUntil)
        }
        if (result.outcome === NOT_MATCHED) {
          return addTitleFlagToViewModel(h, 'interaction/recover-no-match', {
            uid,
            email: result.email,
            phone: result.phone,
            backLink: { href: pagePath(uid, PAGE.cantAccess) }
          })
        }

        return addTitleFlagToViewModel(h, 'interaction/recover-cant-access', {
          uid,
          email: result.email,
          phone: result.phone,
          errors: result.errors,
          emailErrorKey: fieldErrorKey(result.errors, 'email'),
          phoneErrorKey: fieldErrorKey(result.errors, 'phone'),
          // the page title prefix is shown when errorKey is set
          errorKey: result.errors[0].errorKey,
          backLink: { href: `/interaction/${uid}/email` }
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { phone?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.register}`,
      options: postOptions(registerPayload),
      handler(request, h) {
        const { uid } = request.pre.details
        const phone = (request.payload.phone ?? '').trim()

        // the user has said they cannot access the email address they
        // entered, so nothing is sent to it: they start the usual sign-in
        // with the email field empty and enter an address they can access.
        // The phone number is filled in if they reach the phone page.
        request.yar.set(SESSION_KEY_REGISTRATION_PHONE, { uid, phone })

        return h.redirect(`/interaction/${uid}/email`)
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.checkPhone}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const otp = await getPhoneStep(uid)

        if (!otp) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }
        // the code has been checked already, so go on to the next step
        if (otp.verified) {
          return h.redirect(pagePath(uid, PAGE.newEmail))
        }

        return checkPhoneView(h, uid, otp.target, {
          showResendNotification: takeResendNotification(request)
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { code?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.checkPhone}`,
      options: postOptions(formPayload('code')),
      async handler(request, h) {
        const { uid } = request.pre.details
        const result = await recoveryService.submitPhoneCode(
          uid,
          request.payload.code
        )

        if (result.outcome === VALID) {
          return h.redirect(pagePath(uid, PAGE.newEmail))
        }
        if (result.outcome === INVALID_CODE_CONSUMED_OR_EXPIRED) {
          return h.redirect(pagePath(uid, PAGE.checkPhoneExpired))
        }

        const otp = await getPhoneStep(uid)

        if (!otp) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return checkPhoneView(h, uid, otp.target, {
          errorKey: result.errorKey
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.checkPhoneExpired}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const otp = await recoveryService.getRecoveryOtp(uid, 'phone')

        if (!otp) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return addTitleFlagToViewModel(h, 'interaction/code-expired', {
          sentToPhoneEndDigits: getPhoneEndDigits(otp.target),
          resendHref: pagePath(uid, PAGE.getSecurityCode)
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.getSecurityCode}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const otp = await recoveryService.getRecoveryOtp(uid, 'phone')

        // an expired or used code can be replaced, so only a journey that
        // has not started goes back to the first page
        if (!otp || otp.verified) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return addTitleFlagToViewModel(
          h,
          'interaction/recover-get-security-code',
          {
            uid,
            phoneEndDigits: getPhoneEndDigits(otp.target),
            backLink: { href: pagePath(uid, PAGE.checkPhone) }
          }
        )
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.getSecurityCode}`,
      options: postOptions(crumbPayload),
      async handler(request, h) {
        const details = request.pre.details
        const { uid } = details
        const result = await recoveryService.resendPhoneCode(
          uid,
          messageOptions(request, details)
        )

        if (result.outcome === LOCKED_OUT) {
          return lockedOutView(request, h, result.lockedUntil)
        }
        if (result.outcome !== CODE_SENT) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        request.yar.flash(sessionNames.codeResendSuccessNotification, true)
        return h.redirect(pagePath(uid, PAGE.checkPhone))
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.newEmail}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details

        if (!(await getVerifiedPhoneStep(uid))) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return newEmailView(h, uid)
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { email?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.newEmail}`,
      options: postOptions(formPayload('email')),
      async handler(request, h) {
        const details = request.pre.details
        const { uid } = details
        const result = await recoveryService.submitNewEmail(
          uid,
          request.payload.email,
          messageOptions(request, details)
        )

        if (result.outcome === CODE_SENT) {
          return h.redirect(pagePath(uid, PAGE.checkNewEmail))
        }
        if (result.outcome === LOCKED_OUT) {
          return lockedOutView(request, h, result.lockedUntil)
        }
        if (result.outcome === INVALID_EMAIL) {
          return newEmailView(h, uid, {
            email: result.email,
            errorKey: result.errorKey
          })
        }

        return h.redirect(pagePath(uid, PAGE.cantAccess))
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.checkNewEmail}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const otp = await getEmailStep(uid)

        if (!otp) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return checkNewEmailView(h, uid, otp.target, {
          showResendNotification: takeResendNotification(request)
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { code?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.checkNewEmail}`,
      options: postOptions(formPayload('code')),
      async handler(request, h) {
        const { uid } = request.pre.details
        const result = await recoveryService.submitEmailCode(
          uid,
          request.payload.code,
          getLanguage(request.query, request.yar)
        )

        if (result.outcome === SIGNED_IN) {
          // the API has ended the other sessions of the account, so the
          // clients that keep a session of their own are told
          await sendBackchannelLogout(
            request,
            request.server.app.oidcProvider,
            result.accountId,
            result.endedSessions
          )
          // the client is told, in the signed ID token, that the email
          // address has changed
          return finishLogin(request, h, result.accountId, ACCOUNT_RECOVERY_AMR)
        }
        if (result.outcome === INVALID_CODE_CONSUMED_OR_EXPIRED) {
          return h.redirect(pagePath(uid, PAGE.checkNewEmailExpired))
        }
        if (result.outcome === INVALID_EMAIL) {
          // the new address was taken by another sign-in after the code was
          // sent, so the user must choose another one
          return newEmailView(h, uid, { errorKey: result.errorKey })
        }

        const otp = await getEmailStep(uid)

        if (!otp) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return checkNewEmailView(h, uid, otp.target, {
          errorKey: result.errorKey
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.checkNewEmailExpired}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const otp = await recoveryService.getRecoveryOtp(uid, 'email')

        if (!otp) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return addTitleFlagToViewModel(h, 'interaction/code-expired', {
          uid,
          email: otp.target,
          resendForm: pagePath(uid, PAGE.checkNewEmailResend)
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.checkNewEmailResend}`,
      options: postOptions(crumbPayload),
      async handler(request, h) {
        const details = request.pre.details
        const { uid } = details
        const result = await recoveryService.resendEmailCode(
          uid,
          messageOptions(request, details)
        )

        if (result.outcome === LOCKED_OUT) {
          return lockedOutView(request, h, result.lockedUntil)
        }
        if (result.outcome !== CODE_SENT) {
          return h.redirect(pagePath(uid, PAGE.newEmail))
        }

        request.yar.flash(sessionNames.codeResendSuccessNotification, true)
        return h.redirect(pagePath(uid, PAGE.checkNewEmail))
      }
    })
  ])
)

/**
 * @import { Request, ResponseToolkit, ServerRoute } from '@hapi/hapi'
 * @import { InteractionDetails, InteractionPres } from '~/src/server/routes/interaction.js'
 * @import { FieldError } from '~/src/server/services/recovery-service.js'
 */
