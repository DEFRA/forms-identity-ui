import { sendBackchannelLogout } from '~/src/server/oidc/backchannel-logout.js'

describe('sendBackchannelLogout', () => {
  /**
   * A provider whose clients are found by client ID
   * @param {Record<string, object>} clients
   */
  function providerWith(clients) {
    return /** @type {never} */ ({
      Client: {
        find: jest.fn((/** @type {string} */ clientId) =>
          Promise.resolve(clients[clientId])
        )
      }
    })
  }

  function requestWithLogger() {
    return /** @type {never} */ ({ logger: { error: jest.fn() } })
  }

  it('tells each client that has a back-channel logout URI', async () => {
    const runner = {
      backchannelLogoutUri: 'https://runner/logout',
      backchannelLogout: jest.fn().mockResolvedValue(undefined)
    }
    const designer = {
      backchannelLogoutUri: 'https://designer/logout',
      backchannelLogout: jest.fn().mockResolvedValue(undefined)
    }

    await sendBackchannelLogout(
      requestWithLogger(),
      providerWith({ runner, designer }),
      'acc-1',
      [
        { clientId: 'runner', sid: 'sid-1' },
        { clientId: 'designer', sid: 'sid-2' }
      ]
    )

    expect(runner.backchannelLogout).toHaveBeenCalledWith('acc-1', 'sid-1')
    expect(designer.backchannelLogout).toHaveBeenCalledWith('acc-1', 'sid-2')
  })

  it('skips a client without a back-channel logout URI, or that is unknown', async () => {
    const client = { backchannelLogout: jest.fn() }

    await sendBackchannelLogout(
      requestWithLogger(),
      providerWith({ client }),
      'acc-1',
      [
        { clientId: 'client', sid: 'sid-1' },
        { clientId: 'unknown', sid: 'sid-2' }
      ]
    )

    expect(client.backchannelLogout).not.toHaveBeenCalled()
  })

  it('logs a client that cannot be told and still tells the others', async () => {
    const error = new Error('runner unreachable')
    const runner = {
      backchannelLogoutUri: 'https://runner/logout',
      backchannelLogout: jest.fn().mockRejectedValue(error)
    }
    const designer = {
      backchannelLogoutUri: 'https://designer/logout',
      backchannelLogout: jest.fn().mockResolvedValue(undefined)
    }
    const request = /** @type {{ logger: { error: jest.Mock } }} */ (
      requestWithLogger()
    )

    await sendBackchannelLogout(
      /** @type {never} */ (request),
      providerWith({ runner, designer }),
      'acc-1',
      [
        { clientId: 'runner', sid: 'sid-1' },
        { clientId: 'designer', sid: 'sid-2' }
      ]
    )

    expect(request.logger.error).toHaveBeenCalledWith(
      error,
      'Failed to send back-channel logout to runner'
    )
    expect(designer.backchannelLogout).toHaveBeenCalledWith('acc-1', 'sid-2')
  })

  it('does nothing when no sessions were ended', async () => {
    const provider = /** @type {{ Client: { find: jest.Mock } }} */ (
      providerWith({})
    )

    await sendBackchannelLogout(
      requestWithLogger(),
      /** @type {never} */ (provider),
      'acc-1',
      []
    )

    expect(provider.Client.find).not.toHaveBeenCalled()
  })
})
