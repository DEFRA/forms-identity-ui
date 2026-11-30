/* eslint-disable jsdoc/reject-any-type -- hapi request refs are invariant, so only any-ref helpers can be shared by payload-narrowed routes */
/**
 * Tells each client that keeps a session of its own that the provider has
 * ended that session, by OpenID Connect Back-Channel Logout. A session that
 * is ended directly, rather than by the provider's own sign-out, skips the
 * provider's own notice, so the caller sends it here.
 *
 * A client that cannot be reached is logged and skipped, so that it cannot
 * stop the rest of the work.
 * @param {Request<any>} request
 * @param {Provider} provider
 * @param {string} accountId - the `sub` of the logout token
 * @param {EndedSession[]} sessions
 */
export async function sendBackchannelLogout(
  request,
  provider,
  accountId,
  sessions
) {
  await Promise.all(
    sessions.map(async ({ clientId, sid }) => {
      try {
        // `backchannelLogout` is on the client but missing from its types
        const client = /** @type {BackchannelClient | undefined} */ (
          await provider.Client.find(clientId)
        )

        if (client?.backchannelLogoutUri) {
          await client.backchannelLogout(accountId, sid)
        }
      } catch (error) {
        request.logger.error(
          error,
          `Failed to send back-channel logout to ${clientId}`
        )
      }
    })
  )
}
/* eslint-enable jsdoc/reject-any-type */

/**
 * @import { Request } from '@hapi/hapi'
 * @import { Provider } from 'oidc-provider'
 * @typedef {{ clientId: string, sid: string }} EndedSession
 * @typedef {{ backchannelLogoutUri?: string, backchannelLogout: (sub: string, sid: string) => Promise<void> }} BackchannelClient
 */
