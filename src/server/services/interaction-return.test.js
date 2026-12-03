import { SESSION_KEY_INTERACTION_RETURNS } from '~/src/server/common/constants/session-names.js'
import {
  forgetInteractionReturn,
  rememberInteractionReturn,
  takeExpiredInteractionReturn
} from '~/src/server/services/interaction-return.js'

const CALLBACK = 'http://localhost:3009/auth/callback'

/**
 * A session that keeps values in memory
 */
function fakeYar() {
  const store = new Map()

  return /** @type {Yar & { set: jest.Mock }} */ (
    /** @type {unknown} */ ({
      get: (/** @type {string} */ key) => store.get(key),
      set: jest.fn((/** @type {string} */ key, /** @type {unknown} */ value) =>
        store.set(key, value)
      )
    })
  )
}

/**
 * @param {string} uid
 * @param {Record<string, unknown>} [params]
 */
function details(uid, params = { redirect_uri: CALLBACK, state: `s-${uid}` }) {
  return { uid, params }
}

describe('interaction return', () => {
  it('gives the redirect URI with an error response and the state', () => {
    const yar = fakeYar()
    rememberInteractionReturn(yar, details('uid-1'))

    const target = new URL(String(takeExpiredInteractionReturn(yar, 'uid-1')))

    expect(target.origin + target.pathname).toBe(CALLBACK)
    expect(Object.fromEntries(target.searchParams)).toEqual({
      error: 'login_required',
      error_description: 'The sign-in interaction has expired',
      state: 's-uid-1',
      iss: 'http://localhost:3011'
    })
  })

  it('gives the address once', () => {
    const yar = fakeYar()
    rememberInteractionReturn(yar, details('uid-1'))

    takeExpiredInteractionReturn(yar, 'uid-1')

    expect(takeExpiredInteractionReturn(yar, 'uid-1')).toBeUndefined()
  })

  it('gives nothing for an interaction it did not remember', () => {
    expect(takeExpiredInteractionReturn(fakeYar(), 'uid-1')).toBeUndefined()
  })

  it('gives nothing for a forgotten interaction', () => {
    const yar = fakeYar()
    rememberInteractionReturn(yar, details('uid-1'))
    rememberInteractionReturn(yar, details('uid-2'))

    forgetInteractionReturn(yar, 'uid-1')

    expect(takeExpiredInteractionReturn(yar, 'uid-1')).toBeUndefined()
    expect(takeExpiredInteractionReturn(yar, 'uid-2')).toBeDefined()
  })

  it.each([
    ['no redirect URI', { state: 'state-1' }],
    ['no state', { redirect_uri: CALLBACK }],
    [
      'a redirect URI that is not a string',
      { redirect_uri: [CALLBACK], state: 'state-1' }
    ]
  ])('does not remember an interaction with %s', (_name, params) => {
    const yar = fakeYar()

    rememberInteractionReturn(yar, details('uid-1', params))

    expect(yar.set).not.toHaveBeenCalled()
    expect(takeExpiredInteractionReturn(yar, 'uid-1')).toBeUndefined()
  })

  it('writes the session only the first time an interaction is seen', () => {
    const yar = fakeYar()

    rememberInteractionReturn(yar, details('uid-1'))
    rememberInteractionReturn(yar, details('uid-1'))

    expect(yar.set).toHaveBeenCalledTimes(1)
  })

  it('keeps the 5 most recent interactions', () => {
    const yar = fakeYar()

    for (const uid of ['a', 'b', 'c', 'd', 'e', 'f']) {
      rememberInteractionReturn(yar, details(uid))
    }

    expect(Object.keys(yar.get(SESSION_KEY_INTERACTION_RETURNS) ?? {})).toEqual(
      ['b', 'c', 'd', 'e', 'f']
    )
  })

  it('does not write the session when forgetting an interaction it does not hold', () => {
    const yar = fakeYar()

    forgetInteractionReturn(yar, 'uid-1')

    expect(yar.set).not.toHaveBeenCalled()
  })
})

/**
 * @import { Yar } from '@hapi/yar'
 */
