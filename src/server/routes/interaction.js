import { setUserId } from '@defra/forms-common'
import Boom from '@hapi/boom'
import { StatusCodes } from 'http-status-codes'
import Joi from 'joi'
import { errors } from 'oidc-provider'

import { config } from '~/src/config/index.js'
import {
  SESSION_KEY_REGISTRATION_PHONE,
  sessionNames
} from '~/src/server/common/constants/session-names.js'
import {
  formatDuration,
  formatHoursUntil
} from '~/src/server/common/helpers/duration.js'
import { CY, EN_GB } from '~/src/server/constants.js'
import {
  getLanguage,
  overrideLanguageFromUiLocales,
  setLanguage
} from '~/src/server/i18n/index.js'
import { signinFormCsp } from '~/src/server/plugins/blankie.js'
import * as accountService from '~/src/server/services/account-service.js'
import {
  forgetInteractionReturn,
  rememberInteractionReturn,
  takeExpiredInteractionReturn
} from '~/src/server/services/interaction-return.js'
import {
  INVALID_CODE_CONSUMED_OR_EXPIRED,
  INVALID_EMAIL,
  INVALID_PHONE,
  LOCKED_OUT,
  PHONE_REQUIRED,
  SIGNED_IN
} from '~/src/server/services/outcomes.js'
import * as signinService from '~/src/server/services/signin-service.js'

// how long the timed-out page tells the user they had, taken from the
// setting that actually ends the interaction so the two cannot disagree
const INTERACTION_TTL_SECONDS = config.get('oidc.ttl.interaction')

// how long ago the sign-in-again page says the user last accessed their
// account, taken from the setting that ends the provider session
const SESSION_TTL_SECONDS = config.get('oidc.ttl.session')

export const uidParams = Joi.object({ uid: Joi.string().required() })
const emailQuery = Joi.object({ resend: Joi.boolean().optional() })
const languageSchema = Joi.string().valid(EN_GB, CY).optional()
export const querySchema = Joi.object()
  .keys({ language: languageSchema })
  .unknown(true)

/**
 * Each form posts exactly one field plus the crumb. A duplicated key makes
 * hapi parse the field as an array, so its type is pinned at the boundary —
 * the handlers and the signin service only ever see a string or nothing.
 * @param {string} field
 */
export function formPayload(field) {
  return Joi.object({
    crumb: Joi.string().optional(),
    [field]: Joi.string().allow('').optional()
  })
}

/* eslint-disable jsdoc/reject-any-type -- hapi request refs are invariant, so only any-ref helpers can be shared by payload-narrowed routes */

/**
 * Add property 'isSignIn' to the model so the page titling can be tailored to these flows
 * @param {ResponseToolkit<any>} h
 * @param {string} viewName
 * @param { object | undefined } model
 * @returns {ResponseObject}
 */
export function addTitleFlagToViewModel(h, viewName, model) {
  return h.view(viewName, { ...model, isSignIn: true })
}

/**
 * Security gate. Checks that this browser is the one that started the
 * sign-in: the uid in the URL must match the signed cookie the provider
 * set. Without this check, anyone could guess a uid and see another
 * person's sign-in details, such as their email address.
 *
 * Every /interaction route must run this as a pre step — the server
 * refuses to start if one is missing it (see assertInteractionRoutesGated
 * below).
 *
 * If the sign-in has expired or the cookie is missing, the user is sent back
 * to the client, which starts a new sign-in. When the session does not say
 * which client the sign-in came from, the user sees the timed-out page. Any
 * other failure becomes a 500 error page.
 * @param {Request<any>} request
 * @param {ResponseToolkit<any>} h
 */
export async function requireInteraction(request, h) {
  const provider = request.server.app.oidcProvider

  try {
    setLanguage(request)
    const details = await provider.interactionDetails(
      request.raw.req,
      request.raw.res
    )

    // The language can be overridden by the client's ui_locales parameter
    overrideLanguageFromUiLocales(request, details)

    // The user is already signed in when the interaction only asks for consent
    setUserId(details.session?.accountId)

    rememberInteractionReturn(request.yar, details)

    return details
  } catch (err) {
    if (err instanceof errors.SessionNotFound) {
      // The uid in the address is the only link to the deleted interaction.
      // A uid that this session never saw finds nothing.
      const expiredReturn = takeExpiredInteractionReturn(
        request.yar,
        String(request.params.uid)
      )

      if (expiredReturn) {
        return h.redirect(expiredReturn).takeover()
      }

      return addTitleFlagToViewModel(h, 'interaction/timed-out', {
        interactionDuration: formatDuration(
          INTERACTION_TTL_SECONDS,
          getLanguage(request.query, request.yar)
        )
      })
        .code(StatusCodes.GONE)
        .takeover()
    }
    throw err
  }
}

/** The pre entry every /interaction route must carry */
export const GATE = {
  method: requireInteraction,
  assign: /** @type {const} */ ('details')
}

export const commonOptions = {
  validate: { params: uidParams, query: querySchema },
  plugins: { blankie: signinFormCsp },
  pre: [GATE]
}

/**
 * Startup guard called from the router: the server refuses to boot if any
 * /interaction route is missing the gate, so forgetting the pre entry on a
 * new route is a crash on first start (and in every test that builds the
 * server), never a deployed security hole.
 * @param {Server} server
 */
export function assertInteractionRoutesGated(server) {
  let checked = 0

  for (const route of server.table()) {
    if (!route.path.startsWith('/interaction')) {
      continue
    }

    checked++

    const pre = /** @type {unknown[]} */ (route.settings.pre ?? []).flat()
    const gated = pre.some(
      (entry) =>
        entry === requireInteraction ||
        (typeof entry === 'object' &&
          entry !== null &&
          'method' in entry &&
          entry.method === requireInteraction)
    )

    if (!gated) {
      throw new Error(
        `Route ${route.method.toUpperCase()} ${route.path} is missing the interaction gate (requireInteraction pre)`
      )
    }
  }

  // The guard recognises its routes by path, so a rename or a prefixed
  // mount would leave it silently inspecting nothing at all. Finding none
  // means the guard has lost track of them, not that there are none.
  if (!checked) {
    throw new Error(
      'Found no interaction routes to check for the gate — the guard is looking for paths under /interaction'
    )
  }
}

/**
 * Forgets where a finished interaction came from, so that a page of the
 * finished sign-in, reached with Back, shows the timed-out page and does not
 * start another sign-in. The provider writes the response itself and the
 * handler returns h.abandon, so hapi skips onPreResponse, where yar saves the
 * session. The session is therefore saved here, which also saves any other
 * change the handler made to it.
 * @param {Request<any>} request
 * @param {ResponseToolkit<any>} h
 * @param {string} uid
 */
async function forgetFinishedInteraction(request, h, uid) {
  forgetInteractionReturn(request.yar, uid)
  await request.yar.commit(h)
}

/**
 * Completes the OIDC interaction with a signed-in account. The provider
 * writes the resume redirect straight to the socket, so the handler must
 * return h.abandon.
 *
 * The provider puts `amr` in the ID token of this sign-in. Each sign-in
 * replaces it, so a sign-in with none gives an ID token with none.
 * @param {Request<any>} request
 * @param {ResponseToolkit<any>} h
 * @param {string} accountId
 * @param {string[]} [amr] - how the user authenticated (see ACCOUNT_RECOVERY_AMR)
 */
export async function finishLogin(request, h, accountId, amr) {
  setUserId(accountId)

  await forgetFinishedInteraction(request, h, request.pre.details.uid)

  await request.server.app.oidcProvider.interactionFinished(
    request.raw.req,
    request.raw.res,
    { login: { accountId, ...(amr && { amr }) } },
    { mergeWithLastSubmission: false }
  )
  return h.abandon
}

/**
 * Records which scopes the account grants the client.
 * @param {Provider} provider
 * @param {InteractionDetails} details
 * @returns {Promise<string>}
 */
async function saveConsentGrant(provider, details) {
  // The scope is the authorization request's own, already validated by the
  // provider
  const { client_id: clientId, scope } = details.params
  const accountId = details.session?.accountId

  if (typeof clientId !== 'string' || typeof scope !== 'string' || !accountId) {
    throw Boom.internal(
      'Consent interaction has no client_id, scope or account'
    )
  }

  // The grant can reach the end of its lifetime between the authorization
  // request and this page. The account then gets a new grant, so that the
  // sign-in continues.
  const existingGrant = details.grantId
    ? await provider.Grant.find(details.grantId)
    : undefined

  const grant = existingGrant ?? new provider.Grant({ accountId, clientId })

  grant.addOIDCScope(scope)
  return grant.save()
}

/**
 * Gets the account from the ID token that the client sends in
 * `id_token_hint`. The client sends it when the user is still signed in
 * there. The provider checked the token before the interaction started. This
 * function checks it again, so that the account always comes from a token
 * that the provider issued.
 * @param {Provider} provider
 * @param {InteractionDetails} details
 * @returns {Promise<{ id: string, email: string } | undefined>} undefined
 *   when there is no hint or no account
 */
async function getAccountFromIdTokenHint(provider, details) {
  const { id_token_hint: idTokenHint, client_id: clientId } = details.params

  if (typeof idTokenHint !== 'string' || typeof clientId !== 'string') {
    return undefined
  }

  const client = await provider.Client.find(clientId)

  if (!client) {
    return undefined
  }

  const { payload } = await provider.IdToken.validate(idTokenHint, client)

  if (typeof payload.sub !== 'string') {
    return undefined
  }

  const account = await accountService.getAccount(payload.sub)

  return account ?? undefined
}

/**
 * Sends the user on after a code request. The email page and the
 * sign-in-again page both request a code, so both use this function.
 * @param {Request<any>} request
 * @param {ResponseToolkit<any>} h
 * @param {string} uid
 * @param {EmailOutcome} result
 */
function codeRequestResponse(request, h, uid, result) {
  // the email page shows the error, so that the user can correct the address
  if (result.outcome === INVALID_EMAIL) {
    return h.view('interaction/email', {
      uid,
      email: result.email,
      errorKey: result.errorKey
    })
  }

  if (result.outcome === LOCKED_OUT) {
    return h.view('interaction/locked-out', {
      retryAfter: formatHoursUntil(
        result.lockedUntil,
        getLanguage(request.query, request.yar)
      )
    })
  }

  if (request.query.resend) {
    request.yar.flash(sessionNames.codeResendSuccessNotification, true)
  }

  return h.redirect(`/interaction/${uid}/code`)
}

/**
 *
 * @param {Request<{ Pres: InteractionPres, Query: { language?: string }; }>} request
 * @param {ResponseToolkit<{ Pres: InteractionPres, Query: { language?: string }; }>} h
 * @param {string} viewName - the view name
 */
async function commonOTPHandler(request, h, viewName) {
  const { uid } = request.pre.details
  const email = await signinService.getSigninEmail(uid)

  if (!email) {
    return h.redirect(`/interaction/${uid}`)
  }

  return addTitleFlagToViewModel(h, `interaction/${viewName}`, { email })
}

/**
 * Sign-in interaction pages. Every route runs behind the requireInteraction
 * pre (request.pre.details); handlers hand raw request data to the signin
 * service and translate the returned outcome into a response. Rendering is
 * optimistic; every submission is enforced by the API's otps state machine —
 * identity only ever derives from server-side state. Crumb protects every
 * POST (the hidden field is in each form); the protocol endpoints in the
 * oidc plugin are the only crumb-exempt routes.
 *
 * Payload and pre shapes are typed per route (satisfies annotations), so
 * handlers read request.payload and request.pre without casts; hapi types
 * server.route() with default request refs only, so the narrowed routes
 * collapse to ServerRoute[] at this export boundary.
 */
export default /** @type {ServerRoute[]} */ (
  /** @type {unknown[]} */ ([
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}',
      options: {
        validate: { params: uidParams, query: querySchema },
        pre: [GATE]
      },
      async handler(request, h) {
        const details = request.pre.details
        const provider = request.server.app.oidcProvider

        // Consent is auto-granted: this provider serves exactly one
        // first-party client, so there is no permission to ask the user
        // about. oidc-provider leaves consent policy to the deployment
        // (devInteractions is disabled), which is why the grant is built
        // here rather than by the library.
        if (details.prompt.name === 'consent') {
          // The saved grant id is the complete consent result — the login
          // half was submitted in the earlier step and merges in via
          // mergeWithLastSubmission.
          const grantId = await saveConsentGrant(provider, details)
          await forgetFinishedInteraction(request, h, details.uid)
          await provider.interactionFinished(
            request.raw.req,
            request.raw.res,
            { consent: { grantId } },
            { mergeWithLastSubmission: true }
          )
          return h.abandon
        }

        // login and consent are the only prompts this provider's
        // configuration can produce — anything else means the provider and
        // this handler have drifted apart, which is our bug, not the user's
        if (details.prompt.name !== 'login') {
          throw Boom.badImplementation(
            `Unsupported interaction prompt: ${details.prompt.name}`
          )
        }

        // the client sends the user's identity when they are still signed in
        // there
        if (details.params.id_token_hint) {
          return h.redirect(`/interaction/${details.uid}/sign-in-again`)
        }

        return h.redirect(`/interaction/${details.uid}/email`)
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}/sign-in-again',
      options: commonOptions,
      async handler(request, h) {
        const details = request.pre.details
        const provider = request.server.app.oidcProvider

        const account = await getAccountFromIdTokenHint(provider, details)

        if (!account) {
          return h.redirect(`/interaction/${details.uid}/email`)
        }

        return h.view('interaction/sign-in-again', {
          uid: details.uid,
          sessionDuration: formatDuration(
            SESSION_TTL_SECONDS,
            getLanguage(request.query, request.yar)
          )
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: '/interaction/{uid}/sign-in-again',
      options: {
        validate: {
          params: uidParams,
          payload: Joi.object({ crumb: Joi.string().optional() }),
          query: querySchema
        },
        plugins: { blankie: signinFormCsp },
        pre: [GATE],
        auth: false
      },
      async handler(request, h) {
        const details = request.pre.details
        const provider = request.server.app.oidcProvider

        // the address comes from the account, never from the form
        const account = await getAccountFromIdTokenHint(provider, details)

        if (!account) {
          return h.redirect(`/interaction/${details.uid}/email`)
        }

        const result = await signinService.submitEmail(
          details,
          account.email,
          getLanguage(request.query, request.yar)
        )

        return codeRequestResponse(request, h, details.uid, result)
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}/email',
      options: {
        validate: { params: uidParams, query: querySchema },
        pre: [GATE]
      },
      handler(request, h) {
        const details = request.pre.details

        return addTitleFlagToViewModel(h, 'interaction/email', {
          uid: details.uid
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { email?: string }, Pres: InteractionPres, Query: { language?: string, resend?: boolean } }>} */
    ({
      method: 'POST',
      path: '/interaction/{uid}/email',
      options: {
        validate: {
          params: uidParams,
          payload: formPayload('email'),
          query: querySchema.concat(emailQuery)
        },
        pre: [GATE],
        auth: false
      },
      async handler(request, h) {
        const details = request.pre.details
        const { email } = request.payload
        const result = await signinService.submitEmail(
          details,
          email,
          getLanguage(request.query, request.yar)
        )

        return codeRequestResponse(request, h, details.uid, result)
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}/code',
      options: commonOptions,
      async handler(request, h) {
        const details = request.pre.details
        // display-only, from the API's stored record — the same source
        // verification uses
        const email = await signinService.getSigninEmail(details.uid)

        // no code has been requested yet, so there is nothing to check and
        // no address to show: start the journey where it actually begins
        if (!email) {
          return h.redirect(`/interaction/${details.uid}`)
        }

        const showResendNotification = request.yar
          .flash(sessionNames.codeResendSuccessNotification)
          .at(0)

        return addTitleFlagToViewModel(h, 'interaction/code', {
          uid: details.uid,
          email,
          showResendNotification
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { code?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: '/interaction/{uid}/code',
      options: {
        validate: {
          params: uidParams,
          payload: formPayload('code'),
          query: querySchema
        },
        plugins: { blankie: signinFormCsp },
        pre: [GATE],
        auth: false
      },
      async handler(request, h) {
        const details = request.pre.details
        const { code } = request.payload
        const result = await signinService.submitCode(details.uid, code)

        if (result.outcome === SIGNED_IN) {
          return finishLogin(request, h, result.accountId)
        }
        if (result.outcome === PHONE_REQUIRED) {
          return h.redirect(`/interaction/${details.uid}/phone`)
        }
        if (result.outcome === INVALID_CODE_CONSUMED_OR_EXPIRED) {
          return h.redirect(`/interaction/${details.uid}/code/expired`)
        }

        const email = await signinService.getSigninEmail(details.uid)

        // the record backing this page is gone (expired, or never requested),
        // so re-rendering would offer another attempt that cannot succeed
        if (!email) {
          return h.redirect(`/interaction/${details.uid}`)
        }

        return addTitleFlagToViewModel(h, 'interaction/code', {
          uid: details.uid,
          email,
          errorKey: result.errorKey
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}/code/expired',
      options: commonOptions,
      async handler(request, h) {
        return commonOTPHandler(request, h, 'code-expired')
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}/code/resend',
      options: commonOptions,
      async handler(request, h) {
        return commonOTPHandler(request, h, 'code-resend')
      }
    }),
    /** @satisfies {ServerRoute<{ Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'GET',
      path: '/interaction/{uid}/phone',
      options: commonOptions,
      handler(request, h) {
        const { uid } = request.pre.details
        const registration =
          /** @type {{ uid: string, phone: string } | null} */ (
            request.yar.get(SESSION_KEY_REGISTRATION_PHONE)
          )

        return addTitleFlagToViewModel(h, 'interaction/phone', {
          uid,
          // the number typed on the recovery page, when the user chose to
          // create a new sign-in with it
          phone: registration?.uid === uid ? registration.phone : undefined
        })
      }
    }),
    /** @satisfies {ServerRoute<{ Payload: { phone?: string }, Pres: InteractionPres, Query: { language?: string } }>} */
    ({
      method: 'POST',
      path: '/interaction/{uid}/phone',
      options: {
        validate: {
          params: uidParams,
          payload: formPayload('phone'),
          query: querySchema
        },
        plugins: { blankie: signinFormCsp },
        pre: [GATE],
        auth: false
      },
      async handler(request, h) {
        const details = request.pre.details
        const { phone } = request.payload
        // Account creation happens in forms-identity-api: its POST /accounts
        // verifies the interaction's OTP state, creates the account with the
        // validated phone (existing accounts sign in at the code step and
        // never reach this page) and returns signed-in with the account id
        const result = await signinService.submitPhone(details.uid, phone)

        if (result.outcome === SIGNED_IN) {
          request.yar.clear(SESSION_KEY_REGISTRATION_PHONE)
          return finishLogin(request, h, result.accountId)
        }
        if (result.outcome === INVALID_PHONE) {
          return addTitleFlagToViewModel(h, 'interaction/phone', {
            uid: details.uid,
            phone: result.phone,
            errorKey: result.errorKey
          })
        }

        // out of order / replay — restart the journey at the email page
        return h.redirect(`/interaction/${details.uid}`)
      }
    })
  ])
)

/**
 * @import { Request, ResponseObject, ResponseToolkit, Server, ServerRoute } from '@hapi/hapi'
 * @import { Provider } from 'oidc-provider'
 * @import { EmailOutcome } from '~/src/server/services/signin-service.js'
 * @typedef {Awaited<ReturnType<Provider['interactionDetails']>> & { service_name: string, ui_locales?: string }} InteractionDetails
 * @typedef {{ details: InteractionDetails }} InteractionPres
 */
