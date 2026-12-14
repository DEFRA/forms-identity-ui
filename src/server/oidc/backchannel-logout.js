/**
 * Tells each client that keeps a session of its own that the provider has
 * ended that session, by OpenID Connect Back-Channel Logout. A session that
 * is ended directly, rather than by the provider's own sign-out, skips the
 * provider's own notice, so the caller sends it here.
 *
 * A client that cannot be reached is logged and skipped, so that it cannot
 * stop the rest of the work.
 * @param {Provider} provider - the OIDC provider, used to look up each client
 * @param {string} accountId - the account whose sessions were ended; sent as
 * the `sub` of the logout token
 * @param {EndedSession[]} sessions - the ended sessions, each naming the client
 * that held it and the `sid` to send in that client's logout token
 * @param {Logger} logger - records a client that could not be told
 */
export async function sendBackchannelLogout(
  provider,
  accountId,
  sessions,
  logger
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
        logger.error(error, `Failed to send back-channel logout to ${clientId}`)
      }
    })
  )
}

/**
 * @import { Logger } from 'pino'
 * @import { Provider } from 'oidc-provider'
 * @typedef {{ clientId: string, sid: string }} EndedSession
 * @typedef {{ backchannelLogoutUri?: string, backchannelLogout: (sub: string, sid: string) => Promise<void> }} BackchannelClient
 */
