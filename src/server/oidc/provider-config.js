import { setUserId } from '@defra/forms-common'
import { errors } from 'oidc-provider'

import { config } from '~/src/config/index.js'
import { logger } from '~/src/server/common/helpers/logging/logger.js'
import {
  CLIENT_AUTH_METHOD,
  EN_GB,
  SIGNING_ALG
} from '~/src/server/constants.js'
import { languageFromUiLocales, t } from '~/src/server/i18n/index.js'
import { getAccount } from '~/src/server/lib/identity-api.js'
import { getServiceToken } from '~/src/server/lib/service-token.js'
import { cookieKeys, signingJwks } from '~/src/server/oidc/keys.js'
import { context } from '~/src/server/plugins/nunjucks/context.js'
import { view } from '~/src/server/plugins/nunjucks/render.js'

// All required at startup — the service refuses to boot without them.
// The provider signs with the first key of each list and accepts all of
// them, so each list has the signing key first.
const SIGNING_JWKS = signingJwks(process.env, config.get('oidc.jwksSigningKey'))
const COOKIE_KEYS = cookieKeys(process.env, config.get('oidc.cookieSigningKey'))

const COOKIE_SECURE = config.get('oidc.cookieSecure')
const RUNNER_JWKS = /** @type {{ keys: JWK[] }} */ (
  JSON.parse(config.get('oidc.runnerJwks'))
)
const RUNNER_REDIRECT_URIS = config.get('oidc.runnerRedirectUris')
const RUNNER_POST_LOGOUT_REDIRECT_URIS = config.get(
  'oidc.runnerPostLogoutRedirectUris'
)
const RUNNER_BACKCHANNEL_LOGOUT_URI = config.get(
  'oidc.runnerBackchannelLogoutUri'
)
const RUNNER_INITIATE_LOGIN_URI = config.get('oidc.runnerInitiateLoginUri')

const RUNNER_CLIENT_ID = 'runner'

/**
 * The clients this provider registers. A lookup of any other id goes to the
 * identity API, so code that takes an id from a request checks it here first.
 */
export const REGISTERED_CLIENT_IDS = new Set([RUNNER_CLIENT_ID])

/**
 * The APIs this provider issues access tokens for.
 */
const RESOURCE_SERVERS = new Set(config.get('oidc.resourceServers'))

/**
 * The APIs whose access tokens carry the email of the account
 */
const EMAIL_CLAIM_RESOURCE_SERVERS = new Set(
  config.get('oidc.emailClaimResourceServers')
)

for (const resourceServer of EMAIL_CLAIM_RESOURCE_SERVERS) {
  if (!RESOURCE_SERVERS.has(resourceServer)) {
    throw new Error(
      `OIDC_EMAIL_CLAIM_RESOURCE_SERVERS names ${resourceServer}, which is not in OIDC_RESOURCE_SERVERS`
    )
  }
}

const TTL_SECONDS = {
  AuthorizationCode: config.get('oidc.ttl.authorizationCode'),
  IdToken: config.get('oidc.ttl.idToken'),
  AccessToken: config.get('oidc.ttl.accessToken'),
  // Fixed from sign-in: refreshing does not replace the refresh token, so
  // its expiry never moves
  RefreshToken: config.get('oidc.ttl.refreshToken'),
  Interaction: config.get('oidc.ttl.interaction'),
  Session: config.get('oidc.ttl.session'),
  Grant: config.get('oidc.ttl.grant')
}

/**
 * The URI for the Cancel link on the sign-out page. It is the client's
 * post-logout redirect URI, with the client's `state` and `cancelled=true`.
 * The provider has already checked this URI against the client's registered
 * URIs. This makes sure that the link only goes back to the client that sent
 * the user. The client uses `cancelled=true` to know that the user did not
 * sign out.
 * @param {KoaContextWithOIDC} ctx
 * @returns {string | undefined}
 */
function cancelUriFor(ctx) {
  const postLogoutRedirectUri = ctx.oidc.params?.post_logout_redirect_uri
  const state = ctx.oidc.params?.state

  if (typeof postLogoutRedirectUri !== 'string') {
    return undefined
  }

  const cancelUri = new URL(postLogoutRedirectUri)

  if (typeof state === 'string') {
    cancelUri.searchParams.set('state', state)
  }
  cancelUri.searchParams.set('cancelled', 'true')

  return cancelUri.href
}

/**
 * The ui_locales value (language) passed in the OIDC parameters.
 * @param {KoaContextWithOIDC} ctx
 * @returns {string}
 */
function uiLocales(ctx) {
  return languageFromUiLocales(ctx.oidc.params?.ui_locales) ?? EN_GB
}

/**
 * The claims added to an access token. The email of the account is added to
 * the access tokens of the APIs that need it, so that they can trust it rather
 * than take it from the request.
 *
 * The provider loads the account before it issues an access token, through
 * `findAccount`, so the email comes from that account with no further call to
 * forms-identity-api.
 * @param {KoaContextWithOIDC} ctx
 * @param {AccessToken | ClientCredentials} token
 * @returns {Promise<{ email: string } | undefined>}
 */
export async function extraTokenClaims(ctx, token) {
  if (
    token.kind !== 'AccessToken' ||
    // The provider sets a single audience, the API the token is for
    typeof token.aud !== 'string' ||
    !EMAIL_CLAIM_RESOURCE_SERVERS.has(token.aud)
  ) {
    return undefined
  }

  const account = ctx.oidc.account

  // Only the account the token is for can give the email
  if (!token.accountId || account?.accountId !== token.accountId) {
    logger.warn(
      `[accessTokenEmailMissing] no account loaded for the access token of ${token.aud}, so the token has no email`
    )
    return undefined
  }

  const { email } = await account.claims('access_token', '', {}, [])

  if (typeof email !== 'string' || !email) {
    logger.warn(
      `[accessTokenEmailMissing] the account has no email, so the access token of ${token.aud} has no email`
    )
    return undefined
  }

  return { email }
}

/**
 * Builds the oidc-provider configuration
 * @param {AdapterConstructor} adapter
 * @returns {Configuration}
 */
export function buildProviderConfig(adapter) {
  return {
    adapter,
    clients: [
      {
        client_id: RUNNER_CLIENT_ID,
        redirect_uris: RUNNER_REDIRECT_URIS,
        post_logout_redirect_uris: RUNNER_POST_LOGOUT_REDIRECT_URIS,
        // The runner holds its own session, so the provider tells it when
        // the citizen's session ends. `sid` lets it end just that session.
        backchannel_logout_uri: RUNNER_BACKCHANNEL_LOGOUT_URI,
        backchannel_logout_session_required: true,
        // Where the account pages send a user who has no session. The client
        // starts its own sign in there, so that its session and the provider
        // session start together and for the same account.
        initiate_login_uri: RUNNER_INITIATE_LOGIN_URI,
        response_types: ['code'],
        grant_types: ['authorization_code', 'refresh_token'],
        // The client proves itself by signing a short-lived assertion with a
        // private key we never hold — only its public half, below. Nothing
        // this service stores can impersonate the client, and there is no
        // shared secret to distribute or rotate in step.
        token_endpoint_auth_method: CLIENT_AUTH_METHOD,
        id_token_signed_response_alg: SIGNING_ALG,
        jwks: RUNNER_JWKS
      }
    ],
    jwks: { keys: SIGNING_JWKS },
    clientAuthMethods: [CLIENT_AUTH_METHOD],
    pkce: { required: () => true },
    // A refresh returns a new access token but keeps the same refresh token.
    // Rotation guards against a stolen refresh token, which is a risk for
    // public clients; this client authenticates with a private key, so a
    // refresh token is of no use to anyone without that key.
    rotateRefreshToken: false,
    // Discovery is a promise to every relying party, so it states what this
    // deployment does and nothing more: one client, the authorization code
    // flow, `offline_access` beside the claims below, and RS256 for the
    // tokens signed here and for the assertions a client signs
    responseTypes: ['code'],
    // A refresh token is issued only when the client asks for
    // `offline_access` with `prompt=consent` (OpenID Connect Core, section
    // 11). That grant outlives the provider session, and sign-out keeps it,
    // so the client revokes its refresh token at the revocation endpoint when
    // the user signs out. Without `offline_access`, every token ends with the
    // provider session.
    scopes: ['openid', 'offline_access'],
    // The client may pass a service name the sign in is for, so the security code email
    // can display it.
    extraParams: ['service_name'],
    enabledJWA: {
      idTokenSigningAlgValues: [SIGNING_ALG],
      clientAuthSigningAlgValues: [SIGNING_ALG]
    },
    discovery: {
      revocation_endpoint_auth_methods_supported: [CLIENT_AUTH_METHOD],
      revocation_endpoint_auth_signing_alg_values_supported: [SIGNING_ALG]
    },
    // oidc-provider blocks outgoing requests (such as back-channel logout) to
    // loopback and private addresses. Locally the runner is on localhost, so
    // the protection is only lifted outside production.
    ...(config.get('isProduction')
      ? {}
      : {
          fetch: (
            /** @type {string | URL | Request} */ url,
            /** @type {RequestInit | undefined} */ options
          ) =>
            globalThis.fetch(url, {
              ...options,
              // @ts-expect-error undici option not in the DOM types
              dispatcher: undefined
            })
        }),
    features: {
      rpInitiatedLogout: {
        enabled: true,
        // The page shows the provider's own sign-out form. The provider's
        // confirm step then does the full sign-out. It checks the xsrf value,
        // ends the session, clears the cookie and redirects to the client.
        // It keeps `offline_access` grants, which the client ends at the
        // revocation endpoint.
        logoutSource(ctx, form) {
          ctx.type = 'html'
          const language = uiLocales(ctx)
          ctx.body = view('signout.html', {
            context: {
              ...context(null),
              form,
              cancelUri: cancelUriFor(ctx),
              language,
              currentPath: ctx.URL.href,
              /**
               * @param {string} key
               * @param {Record<string, unknown>} [opts]
               */
              t: (key, opts) => t(key, language, opts),
              isResponseOK: true,
              useLocalesAsLanguageParam: true
            }
          })
          return Promise.resolve()
        }
      },
      backchannelLogout: { enabled: true },
      revocation: { enabled: true },
      devInteractions: { enabled: false },
      // To allow signed params to be passed in pushed authorization requests
      pushedAuthorizationRequests: {
        enabled: true,
        requirePushedAuthorizationRequests: true
      },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, resourceIndicator) {
          if (!RESOURCE_SERVERS.has(resourceIndicator)) {
            throw new errors.InvalidTarget()
          }

          return {
            // Data is filtered on the APIs by `sub`, so scopes aren't
            // required for now
            scope: '',
            audience: resourceIndicator,
            accessTokenFormat: 'jwt',
            accessTokenTTL: TTL_SECONDS.AccessToken,
            jwt: { sign: { alg: SIGNING_ALG } }
          }
        }
      }
    },
    interactions: {
      url(_ctx, interaction) {
        return `/interaction/${interaction.uid}`
      }
    },
    ttl: TTL_SECONDS,
    // The provider puts `amr` in an ID token only when a scope lists it. It
    // is set only for a sign-in that went through account recovery (see
    // ACCOUNT_RECOVERY_AMR), and the client needs it to say so.
    claims: { openid: ['sub', 'amr'], email: ['email'] },
    extraTokenClaims,
    async findAccount(_ctx, id) {
      setUserId(id)

      const account = await getAccount(id, await getServiceToken())

      if (!account) {
        return undefined
      }

      return {
        accountId: account.id,
        claims() {
          return Promise.resolve({
            sub: account.id,
            email: account.email
          })
        }
      }
    },
    cookies: {
      keys: COOKIE_KEYS,
      long: { secure: COOKIE_SECURE, sameSite: 'lax' },
      short: { secure: COOKIE_SECURE, sameSite: 'lax' }
    },
    renderError(ctx, _out, error) {
      // Provider errors (persistence down, malformed protocol requests…)
      // render the standard 500 page instead of oidc-provider's unstyled
      // default, matching the error-pages plugin
      logger.error(
        error,
        `[oidcError] provider error rendered - path: ${ctx.path}`
      )
      ctx.type = 'html'
      ctx.body = view('500.html', { context: context(null) })
    }
  }
}

/**
 * @import { AccessToken, AdapterConstructor, ClientCredentials, Configuration, JWK, KoaContextWithOIDC } from 'oidc-provider'
 */
