import { config } from '~/src/config/index.js'
import { SESSION_KEY_INTERACTION_RETURNS } from '~/src/server/common/constants/session-names.js'

const OIDC_ISSUER = config.get('oidc.issuer')

/**
 * How many interactions the session remembers. A user can have a sign-in
 * open in more than one tab, and the oldest are dropped first.
 */
const MAX_REMEMBERED = 5

/**
 * The error the client receives when the interaction has ended before the
 * user signed in. `login_required` tells the client that the user must
 * authenticate again (OpenID Connect Core, section 3.1.2.6).
 */
const EXPIRED_ERROR = 'login_required'
const EXPIRED_ERROR_DESCRIPTION = 'The sign-in interaction has expired'

/**
 * @param {Yar} yar
 * @returns {Partial<Record<string, InteractionReturn>>}
 */
function getReturns(yar) {
  return yar.get(SESSION_KEY_INTERACTION_RETURNS) ?? {}
}

/**
 * Remembers where an interaction came from, so that the user can be sent
 * back to the client once the provider has deleted the interaction. The
 * redirect URI and state come from the authorization request, which the
 * provider has already checked against the registered client.
 * @param {Yar} yar
 * @param {{ uid: string, params: Record<string, unknown> }} details
 */
export function rememberInteractionReturn(yar, { uid, params }) {
  const { redirect_uri: redirectUri, state } = params
  const returns = getReturns(yar)

  if (
    uid in returns ||
    typeof redirectUri !== 'string' ||
    typeof state !== 'string'
  ) {
    return
  }

  // Objects keep string keys in insertion order, so the first entries are
  // the oldest
  const kept = Object.entries(returns).slice(-(MAX_REMEMBERED - 1))

  yar.set(
    SESSION_KEY_INTERACTION_RETURNS,
    Object.fromEntries([...kept, [uid, { redirectUri, state }]])
  )
}

/**
 * Forgets an interaction. It is called when the sign-in finishes, so that
 * returning to a page of a finished sign-in does not start another one.
 * @param {Yar} yar
 * @param {string} uid
 */
export function forgetInteractionReturn(yar, uid) {
  const returns = getReturns(yar)

  if (!(uid in returns)) {
    return
  }

  yar.set(
    SESSION_KEY_INTERACTION_RETURNS,
    Object.fromEntries(Object.entries(returns).filter(([key]) => key !== uid))
  )
}

/**
 * The address that sends the user back to the client after the interaction
 * has expired: the client's redirect URI with an error response and the
 * original state (RFC 6749, section 4.1.2.1). The client matches the state
 * to the sign-in it started, and starts a new one. The interaction is
 * forgotten, so the address is given once.
 * @param {Yar} yar
 * @param {string} uid
 * @returns {string | undefined} undefined when the session does not hold the interaction
 */
export function takeExpiredInteractionReturn(yar, uid) {
  const interactionReturn = getReturns(yar)[uid]

  if (!interactionReturn) {
    return undefined
  }

  forgetInteractionReturn(yar, uid)

  const target = new URL(interactionReturn.redirectUri)
  target.searchParams.set('error', EXPIRED_ERROR)
  target.searchParams.set('error_description', EXPIRED_ERROR_DESCRIPTION)
  target.searchParams.set('state', interactionReturn.state)
  // RFC 9207: the client can check which provider sent the response
  target.searchParams.set('iss', OIDC_ISSUER)

  return target.href
}

/**
 * @typedef {object} InteractionReturn
 * @property {string} redirectUri - the client's redirect URI from the authorization request
 * @property {string} state - the client's state from the authorization request
 */

/**
 * @import { Yar } from '@hapi/yar'
 */
