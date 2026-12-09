import Joi from 'joi'

import {
  SESSION_KEY_RECOVERED_ACCOUNT,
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
import * as accountService from '~/src/server/services/account-service.js'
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
  checkNewEmailResend: 'recover/check-new-email/resend',
  emailChanged: 'recover/email-changed'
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

/**
 * The account whose email address this interaction changed, or null. It is
 * kept in the session when the last code is checked, so it never comes from
 * the browser.
 * @param {Request<any>} request
 * @param {string} uid
 */
function getRecoveredAccountId(request, uid) {
  const recovered = /** @type {{ uid: string, accountId: string } | null} */ (
    request.yar.get(SESSION_KEY_RECOVERED_ACCOUNT)
  )

  return recovered?.uid === uid ? recovered.accountId : null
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
 * phone number on the account, gives a new email address and proves they
 * hold that too. A page then confirms the new email address, and its button
 * signs the user in and returns them to the client.
 *
 * When the email address and phone number do not match an account, the
 * first step shows a page that says so. From there the user can enter
 * different details, or create a new sign-in with the details they typed:
 * that starts the usual sign-in, with a code sent to the email address and
 * the phone number filled in on the phone page. Every route runs behind the
 * interaction gate. The order of the steps is enforced by
 * the API; the checks here only decide which page to show.
 *
 * Requirements that apply to every route, and are not repeated on each one:
 * - The interaction gate: the uid in the address must be a sign-in that
 *   this browser started and that has not expired. Otherwise the gate sends
 *   the user back to the client or shows the timed-out page, and the
 *   handler does not run.
 * - Every POST must carry the crumb (CSRF token) from the page that holds
 *   the form.
 *
 * "The first page" in the route comments means GET recover/cant-access. A
 * route whose own requirements are not met redirects there, so the user
 * starts the journey again.
 */
export default /** @type {ServerRoute[]} */ (
  /** @type {unknown[]} */ ([
    /**
     * Shows the first page of the journey: a form for the email address the
     * user can no longer access and the phone number on their account.
     *
     * When: the user follows the "I can't access my email" link on the
     * sign-in email page, the "try again" link on the no-match page, or the
     * back link on the "Check your phone" page. Every later route also
     * redirects here when its own requirements are not met.
     *
     * Needs: nothing beyond the interaction gate. No recovery state is read.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Starts the recovery. Checks the email address and phone number from
     * the first page and asks the API to send a code to the phone number.
     *
     * When: the user submits the form on the first page.
     *
     * Needs: nothing beyond the gate and the crumb. No earlier step is
     * required, so the form can be submitted again to start over.
     *
     * Responses:
     * - The details match an account and the code was sent: redirects to
     *   recover/check-phone.
     * - The details do not match an account: shows the no-match page. That
     *   page has no address of its own; it is only ever rendered here.
     * - Too many codes were requested: shows the locked-out page.
     * - A field is empty or badly formatted: shows the first page again
     *   with the errors.
     * @satisfies {ServerRoute<{ Payload: { email?: string, phone?: string }, Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Leaves the recovery journey and starts the usual sign-in, so the user
     * can create a new sign-in with an email address they can access.
     *
     * When: the user presses the "create a new sign-in" button on the
     * no-match page. That form carries the phone number the user typed on
     * the first page as a hidden field.
     *
     * Needs: nothing beyond the gate and the crumb. The route does not
     * check that a no-match happened. It only stores the phone number in
     * the session against this uid and redirects to the sign-in email page.
     * The stored number is used to fill in the sign-in phone page, where
     * it is validated when the user submits it.
     * @satisfies {ServerRoute<{ Payload: { phone?: string }, Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Shows the "Check your phone" page, where the user enters the code
     * from the text message.
     *
     * When: by redirect after the first page sent a code, and after the
     * code was sent again (the success banner is then shown once). Also
     * from the back links on the "Get security code" and "Enter your new
     * email address" pages.
     *
     * Needs: a phone code record for this interaction that is not consumed.
     * Without one, redirects to the first page. When the code has already
     * been verified, redirects on to recover/new-email, so this page cannot
     * be used to enter the same code twice.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Checks the code from the text message. A correct code proves the user
     * holds the phone number on the account.
     *
     * When: the user submits the form on the "Check your phone" page.
     *
     * Needs: a phone code to have been sent for this interaction. The API
     * decides whether the code is correct and still usable.
     *
     * Responses:
     * - The code is correct: redirects to recover/new-email.
     * - The code has expired or was already used: redirects to
     *   recover/check-phone/expired.
     * - The code is empty, badly formatted or wrong: shows the page again
     *   with the error. If there is no longer an unconsumed phone code
     *   record to show the page for, redirects to the first page.
     * @satisfies {ServerRoute<{ Payload: { code?: string }, Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Shows the "code expired" page for the phone code. Its button links to
     * recover/get-security-code, where the user can ask for a new code.
     *
     * When: only by redirect from POST recover/check-phone, when the API
     * reports that the code has expired or was already used.
     *
     * Needs: a phone code record for this interaction, in any state. The
     * record is expected to be expired or consumed here, so the consumed
     * check made by the other phone pages is not applied. Without a record,
     * redirects to the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Shows the "Get security code" page: the last digits of the phone
     * number and a button that sends the code again. The page exists
     * because sending a code changes state, so it must be a POST from a
     * form and cannot be done by the link itself.
     *
     * When: the user follows the "send the security code again" link in the
     * help text on the "Check your phone" page, or presses the button on
     * the phone "code expired" page.
     *
     * Needs: a phone code record for this interaction that has not been
     * verified. It may be expired or consumed, because this page is how
     * such a code is replaced. With no record, or once the code has been
     * verified, redirects to the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Sends the phone code again, to the number given on the first page.
     *
     * When: the user presses the button on the "Get security code" page.
     *
     * Needs: the recovery to have been started for this interaction. The
     * API decides whether a new phone code may be sent.
     *
     * Responses:
     * - The code was sent: sets the one-time success banner flag and
     *   redirects to recover/check-phone.
     * - Too many codes were requested: shows the locked-out page.
     * - The API refused the request (the recovery is not at this step):
     *   redirects to the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Shows the "Enter your new email address" page.
     *
     * When: by redirect after the phone code was checked, and from GET
     * recover/check-phone when the code was verified earlier. Also from the
     * "use a different email address" link and the back link on the "Check
     * your email" page, and by redirect when the email code could not be
     * sent again.
     *
     * Needs: a phone code record for this interaction that is verified and
     * not consumed, which shows the user has proved they hold the phone
     * number. Otherwise redirects to the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Takes the new email address and asks the API to send a code to it.
     *
     * When: the user submits the form on the "Enter your new email address"
     * page.
     *
     * Needs: the phone code to have been verified for this interaction.
     * The handler does not check this itself; the API refuses the request
     * when it is not true.
     *
     * Responses:
     * - The code was sent: redirects to recover/check-new-email.
     * - Too many codes were requested: shows the locked-out page.
     * - The address is empty, badly formatted, the same as the current
     *   address, or used by another sign-in: shows the page again with the
     *   error.
     * - The API refused the request (the phone code is not verified):
     *   redirects to the first page.
     * @satisfies {ServerRoute<{ Payload: { email?: string }, Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Shows the "Check your email" page, where the user enters the code
     * sent to the new email address.
     *
     * When: by redirect after the new email address was accepted and its
     * code sent, and after the code was sent again (the success banner is
     * then shown once).
     *
     * Needs: an email code record for this interaction that is not
     * consumed, and a phone code record that is verified and not consumed.
     * When that is not true there are two cases. If this session has
     * already completed the recovery for this uid (the user pressed Back
     * on the "email changed" page), redirects to recover/email-changed.
     * Otherwise redirects to the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.checkNewEmail}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const otp = await getEmailStep(uid)

        if (!otp) {
          // Back from the page that confirms the change returns to it, as
          // the code has been used
          return h.redirect(
            pagePath(
              uid,
              getRecoveredAccountId(request, uid)
                ? PAGE.emailChanged
                : PAGE.cantAccess
            )
          )
        }

        return checkNewEmailView(h, uid, otp.target, {
          showResendNotification: takeResendNotification(request)
        })
      }
    }),
    /**
     * Checks the code sent to the new email address. This is the step that
     * completes the recovery: when the code is correct, the API changes the
     * email address on the account and ends the account's other sessions in
     * the same call. The user is not signed in here; that happens on POST
     * recover/email-changed.
     *
     * When: the user submits the form on the "Check your email" page.
     *
     * Needs: the phone code to have been verified and an email code to
     * have been sent for this interaction. The API enforces both.
     *
     * Responses:
     * - The code is correct: sends back-channel logout to the clients of
     *   the ended sessions, stores the account id in the session against
     *   this uid, and redirects to recover/email-changed.
     * - The code has expired or was already used: redirects to
     *   recover/check-new-email/expired.
     * - Another sign-in took the new address after the code was sent:
     *   shows the "Enter your new email address" page with the error.
     * - The code is empty, badly formatted or wrong: shows the page again
     *   with the error. If the email step is no longer valid, redirects to
     *   the first page.
     * @satisfies {ServerRoute<{ Payload: { code?: string }, Pres: InteractionPres, Query: { language?: string } }>}
     */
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
            request.server.app.oidcProvider,
            result.accountId,
            result.endedSessions,
            request.logger
          )
          // the user is signed in from the page that confirms the change
          request.yar.set(SESSION_KEY_RECOVERED_ACCOUNT, {
            uid,
            accountId: result.accountId
          })

          return h.redirect(pagePath(uid, PAGE.emailChanged))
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
    /**
     * Shows the "code expired" page for the email code. Its button posts to
     * recover/check-new-email/resend, which sends a new code straight away.
     *
     * When: only by redirect from POST recover/check-new-email, when the
     * API reports that the code has expired or was already used.
     *
     * Needs: an email code record for this interaction, in any state. The
     * record is expected to be expired or consumed here. Without a record,
     * redirects to the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    /**
     * Sends the email code again, to the new address the user gave. There
     * is no page at this address; it only accepts the POST.
     *
     * When: the user presses "send the security code again" in the help
     * text on the "Check your email" page, or the button on the email
     * "code expired" page.
     *
     * Needs: a new email address to have been submitted for this
     * interaction. The API decides whether a new email code may be sent.
     *
     * Responses:
     * - The code was sent: sets the one-time success banner flag and
     *   redirects to recover/check-new-email.
     * - Too many codes were requested: shows the locked-out page.
     * - The API refused the request, which includes the case where another
     *   sign-in took the address after the first code was sent: redirects
     *   to recover/new-email so the user can give another address.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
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
    }),
    /**
     * Shows the page that confirms the email address was changed, with the
     * new address and the button that continues to the service.
     *
     * When: by redirect after the email code was correct, and from GET
     * recover/check-new-email when the user presses Back from this page.
     *
     * Needs: the session to hold the recovered account for this uid, which
     * only POST recover/check-new-email sets, and that account to exist.
     * The account id is never read from the request. Otherwise redirects to
     * the first page.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
    ({
      method: 'GET',
      path: `/interaction/{uid}/${PAGE.emailChanged}`,
      options: commonOptions,
      async handler(request, h) {
        const { uid } = request.pre.details
        const accountId = getRecoveredAccountId(request, uid)
        const account = accountId
          ? await accountService.getAccount(accountId)
          : null

        if (!account) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        return addTitleFlagToViewModel(h, 'interaction/recover-email-changed', {
          uid,
          email: account.email
        })
      }
    }),
    /**
     * Signs the user in to the recovered account and returns them to the
     * client. This is the last step of the journey.
     *
     * When: the user presses the button on the "email changed" page.
     *
     * Needs: the session to hold the recovered account for this uid, which
     * only POST recover/check-new-email sets. Otherwise redirects to the
     * first page. The session entry is cleared before the sign-in is
     * finished, so it can be used once.
     * @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>}
     */
    ({
      method: 'POST',
      path: `/interaction/{uid}/${PAGE.emailChanged}`,
      options: postOptions(crumbPayload),
      handler(request, h) {
        const { uid } = request.pre.details
        const accountId = getRecoveredAccountId(request, uid)

        if (!accountId) {
          return h.redirect(pagePath(uid, PAGE.cantAccess))
        }

        // finishLogin saves the session
        request.yar.clear(SESSION_KEY_RECOVERED_ACCOUNT)

        return finishLogin(request, h, accountId)
      }
    })
  ])
)

/**
 * @import { Request, ResponseToolkit, ServerRoute } from '@hapi/hapi'
 * @import { InteractionDetails, InteractionPres } from '~/src/server/routes/interaction.js'
 * @import { FieldError } from '~/src/server/services/recovery-service.js'
 */
