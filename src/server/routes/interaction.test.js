import { getUserId } from '@defra/forms-common'
import { errors } from 'oidc-provider'

import { createServer } from '~/src/server/index.js'
import * as identityApi from '~/src/server/lib/identity-api.js'
import { getServiceToken } from '~/src/server/lib/service-token.js'
import { assertInteractionRoutesGated } from '~/src/server/routes/interaction.js'
import { renderResponse } from '~/test/helpers/component-helpers.js'

jest.mock('~/src/server/lib/identity-api.js', () => ({
  requestOtpViaEmail: jest.fn(),
  requestOtpViaSms: jest.fn(),
  verifyOtp: jest.fn(),
  completeSignup: jest.fn(),
  getAccount: jest.fn(),
  getOtpTarget: jest.fn()
}))

// The signin service retrieves a caller token before each identity API call;
// these tests assert the journey, so the token is a constant. The plugin
// export stays real because createServer registers it.
jest.mock('~/src/server/lib/service-token.js', () => ({
  ...jest.requireActual('~/src/server/lib/service-token.js'),
  getServiceToken: jest.fn()
}))

describe('interaction pages', () => {
  /** @type {Server} */
  let server
  /** @type {jest.SpyInstance} */
  let detailsSpy
  /** @type {jest.SpyInstance} */
  let finishedSpy

  beforeAll(async () => {
    server = await createServer()
    await server.initialize()
  })

  afterAll(async () => {
    await server.stop()
  })

  beforeEach(() => {
    jest.mocked(getServiceToken).mockResolvedValue('token-1')
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue('a@b.com')
    const provider = server.app.oidcProvider
    detailsSpy = jest.spyOn(provider, 'interactionDetails').mockResolvedValue(
      /** @type {never} */ ({
        uid: 'uid-1',
        prompt: { name: 'login' },
        params: {},
        session: undefined
      })
    )
    finishedSpy = jest
      .spyOn(provider, 'interactionFinished')
      .mockImplementation(
        /** @type {never} */ (
          /**
           * @param {unknown} _req
           * @param {ServerResponse} res
           */
          (_req, res) => {
            // the real provider writes the resume redirect itself; the handler
            // then returns h.abandon, so the mock must end the response
            res.writeHead(302, { Location: '/auth/uid-1' })
            res.end()
            return Promise.resolve()
          }
        )
      )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  /**
   * Fetches a page and extracts the crumb from the form + cookie jar
   * @param {string} url
   */
  async function getWithCrumb(url) {
    const res = await server.inject({ method: 'GET', url })
    const crumb = /name="crumb" value="([^"]+)"/.exec(res.payload)?.[1]
    const setCookies = /** @type {string[] | string | undefined} */ (
      res.headers['set-cookie']
    )
    const cookie = (Array.isArray(setCookies) ? setCookies : [setCookies])
      .filter(Boolean)
      .map((c) => String(c).split(';')[0])
      .join('; ')
    return { res, crumb, cookie }
  }

  /**
   * Adds the cookies a response set to a cookie header, so that the next
   * request carries the session the response wrote
   * @param {string} cookie
   * @param {ServerInjectResponse} response
   */
  function withSetCookies(cookie, response) {
    const setCookies = /** @type {string[] | string | undefined} */ (
      response.headers['set-cookie']
    )
    const updated = (Array.isArray(setCookies) ? setCookies : [setCookies])
      .filter(Boolean)
      .map((c) => String(c).split(';')[0])
    const cookies = new Map(
      [...cookie.split('; '), ...updated].map((c) => [c.split('=')[0], c])
    )

    return [...cookies.values()].join('; ')
  }

  it('GET redirects to the email page', async () => {
    const { response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1'
    })

    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toBe('/interaction/uid-1/email')
  })

  it('GET renders the email page for a login prompt', async () => {
    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/email'
    })

    expect(response.statusCode).toBe(200)
    const $heading = container.getByRole('heading', {
      name: 'Enter your email address',
      level: 1
    })
    expect($heading).toBeInTheDocument()
    expect(
      container.getByRole('textbox', { name: 'Enter your email address' })
    ).toBeInTheDocument()
    expect(
      container.getByRole('button', { name: 'Continue' })
    ).toBeInTheDocument()
  })

  it('GET renders the timed-out page when the interaction is dead', async () => {
    detailsSpy.mockRejectedValue(
      new errors.SessionNotFound('session not found')
    )

    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1'
    })

    expect(response.statusCode).toBe(410)
    const $heading = container.getByRole('heading', {
      name: 'For your security, we ended your sign in',
      level: 1
    })
    expect($heading).toBeInTheDocument()
  })

  describe('when the interaction has expired', () => {
    const CALLBACK = 'http://localhost:3009/auth/callback'

    beforeEach(() => {
      detailsSpy.mockResolvedValue(
        /** @type {never} */ ({
          uid: 'uid-1',
          prompt: { name: 'login' },
          params: { redirect_uri: CALLBACK, state: 'state-1' },
          session: undefined
        })
      )
    })

    /**
     * Opens a page of the interaction while it is live, so that the session
     * remembers it, and then ends the interaction
     * @param {string} url
     */
    async function openThenExpire(url) {
      const opened = await getWithCrumb(url)

      detailsSpy.mockRejectedValue(
        new errors.SessionNotFound('session not found')
      )

      return opened
    }

    it('GET sends the user back to the client with an error response', async () => {
      const { cookie } = await openThenExpire('/interaction/uid-1/email')

      const res = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/recover/cant-access',
        headers: { cookie }
      })

      expect(res.statusCode).toBe(302)
      const location = new URL(String(res.headers.location))
      expect(location.origin + location.pathname).toBe(CALLBACK)
      expect(Object.fromEntries(location.searchParams)).toEqual({
        error: 'login_required',
        error_description: 'The sign-in interaction has expired',
        state: 'state-1',
        iss: 'http://localhost:3011'
      })
    })

    it('POST sends the user back to the client with an error response', async () => {
      const { cookie, crumb } = await openThenExpire(
        '/interaction/uid-1/recover/cant-access'
      )

      const res = await server.inject({
        method: 'POST',
        url: '/interaction/uid-1/recover/cant-access',
        headers: { cookie },
        payload: { crumb, email: 'a@b.com', phone: '07700900123' }
      })

      expect(res.statusCode).toBe(302)
      expect(String(res.headers.location)).toContain(
        `${CALLBACK}?error=login_required`
      )
    })

    it('GET shows the timed-out page once the user has been sent back', async () => {
      const { cookie } = await openThenExpire('/interaction/uid-1/email')

      const first = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/email',
        headers: { cookie }
      })

      const res = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/email',
        headers: { cookie: withSetCookies(cookie, first) }
      })

      expect(first.statusCode).toBe(302)
      expect(res.statusCode).toBe(410)
    })

    it('GET shows the timed-out page for an interaction this session did not open', async () => {
      const { cookie } = await openThenExpire('/interaction/uid-1/email')

      const res = await server.inject({
        method: 'GET',
        url: '/interaction/uid-2/email',
        headers: { cookie }
      })

      expect(res.statusCode).toBe(410)
    })

    it('GET shows the timed-out page for an interaction that finished signing in', async () => {
      jest
        .mocked(identityApi.verifyOtp)
        .mockResolvedValue({ status: 'signed-in', accountId: 'acc-1' })
      const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/code')

      await server.inject({
        method: 'POST',
        url: '/interaction/uid-1/code',
        headers: { cookie },
        payload: { crumb, code: '123456' }
      })

      detailsSpy.mockRejectedValue(
        new errors.SessionNotFound('session not found')
      )

      const res = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/code',
        headers: { cookie }
      })

      expect(finishedSpy).toHaveBeenCalled()
      expect(res.statusCode).toBe(410)
    })
  })

  it('GET surfaces a 500, not a timeout, when the interaction lookup fails', async () => {
    detailsSpy.mockRejectedValue(new Error('persistence tier unreachable'))

    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1'
    })

    expect(response.statusCode).toBe(500)
    const $heading = container.getByRole('heading', {
      name: 'Sorry, there is a problem with the service',
      level: 1
    })
    expect($heading).toBeInTheDocument()
    expect(
      container.queryByRole('heading', { name: /we ended your sign in/ })
    ).not.toBeInTheDocument()
  })

  it('POST email requests a code and redirects to the code page', async () => {
    jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
      status: 'otp-issued'
    })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/email')

    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/email',
      headers: { cookie },
      payload: { crumb, email: 'Citizen@Example.com' }
    })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/interaction/uid-1/code')
    expect(identityApi.requestOtpViaEmail).toHaveBeenCalledWith(
      {
        uid: 'uid-1',
        email: 'Citizen@Example.com',
        purpose: 'SIGNIN_VERIFY_EMAIL',
        accountId: undefined,
        language: 'en-GB',
        serviceName: undefined
      },
      'token-1'
    )
  })

  it.each([
    ['a first request', '/interaction/uid-1/email'],
    ['a resend', '/interaction/uid-1/email?resend=true']
  ])(
    'POST email shows the locked-out page for %s while the address is locked out',
    async (_label, url) => {
      // a few seconds under two hours, as it would be by the time the
      // API's answer arrives
      const lockedUntil = new Date(Date.now() + 2 * 60 * 60 * 1000 - 5000)
      jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
        status: 'locked-out',
        lockedUntil: lockedUntil.toISOString()
      })
      const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/email')

      const { container, response } = await renderResponse(server, {
        method: 'POST',
        url,
        headers: { cookie },
        payload: { crumb, email: 'a@b.com' }
      })

      expect(response.statusCode).toBe(200)
      expect(
        container.getByRole('heading', {
          name: 'Too many security codes requested',
          level: 1
        })
      ).toBeInTheDocument()
      expect(
        container.getByText('You have requested too many security codes.')
      ).toBeInTheDocument()
      expect(container.getByText('Try again in 2 hours.')).toBeInTheDocument()
    }
  )

  it('GET email opens in the language the client asked for in ui_locales', async () => {
    detailsSpy.mockResolvedValue(
      /** @type {never} */ ({
        uid: 'uid-1',
        prompt: { name: 'login' },
        params: { ui_locales: 'cy' },
        session: undefined
      })
    )

    const { container } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/email'
    })

    expect(
      container.getByRole('button', { name: 'Parhau' })
    ).toBeInTheDocument()
  })

  it('POST email shows the locked-out page in Welsh when the session is in Welsh', async () => {
    jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
      status: 'locked-out',
      lockedUntil: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/email?language=cy'
    )

    const { container, response } = await renderResponse(server, {
      method: 'POST',
      url: '/interaction/uid-1/email',
      headers: { cookie },
      payload: { crumb, email: 'a@b.com' }
    })

    expect(response.statusCode).toBe(200)
    expect(
      container.getByRole('heading', {
        name: 'Gofynnwyd am ormod o godau diogelwch',
        level: 1
      })
    ).toBeInTheDocument()
    expect(
      container.getByText('Rhowch gynnig arall arni ymhen 2 awr.')
    ).toBeInTheDocument()
  })

  it('POST email resend does not report a new code sent while locked out', async () => {
    jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
      status: 'locked-out',
      lockedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString()
    })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/email')

    const post = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/email?resend=true',
      headers: { cookie },
      payload: { crumb, email: 'a@b.com' }
    })

    // carry any session the POST wrote into the next page, so a flash set
    // by mistake would show up there
    const code = await server.inject({
      method: 'GET',
      url: '/interaction/uid-1/code',
      headers: { cookie: withSetCookies(cookie, post) }
    })

    expect(code.statusCode).toBe(200)
    expect(code.payload).not.toContain('We’ve sent you a new security code.')
  })

  it('POST email resend tells the user on the code page that a new code was sent', async () => {
    jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
      status: 'otp-issued'
    })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/email')

    const post = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/email?resend=true',
      headers: { cookie },
      payload: { crumb, email: 'a@b.com' }
    })

    expect(post.headers.location).toBe('/interaction/uid-1/code')

    const { container } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/code',
      headers: { cookie: withSetCookies(cookie, post) }
    })

    expect(container.getByRole('alert', { name: 'Success' })).toHaveTextContent(
      'We’ve sent you a new security code.'
    )
  })

  it('POST email surfaces a 500 when the API returns an unknown verdict', async () => {
    jest
      .mocked(identityApi.requestOtpViaEmail)
      .mockResolvedValue(/** @type {never} */ ({ status: 'something-else' }))
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/email')

    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/email',
      headers: { cookie },
      payload: { crumb, email: 'a@b.com' }
    })

    expect(res.statusCode).toBe(500)
  })

  it('POST email re-renders with a GDS error for an invalid email', async () => {
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/email')

    const { container, response } = await renderResponse(server, {
      method: 'POST',
      url: '/interaction/uid-1/email',
      headers: { cookie },
      payload: { crumb, email: 'not-an-email' }
    })

    expect(response.statusCode).toBe(200)
    const $errorSummary = container.getByRole('alert')
    expect($errorSummary).toContainElement(
      container.getByRole('heading', { name: 'There is a problem' })
    )
    expect(
      container.getByRole('link', {
        name: 'Enter an email address in the correct format, like name@example.com'
      })
    ).toHaveAttribute('href', '#email')
    expect(identityApi.requestOtpViaEmail).not.toHaveBeenCalled()
  })

  describe('when the client provides the identity of a user who is still signed in there', () => {
    beforeEach(() => {
      const provider = server.app.oidcProvider
      detailsSpy.mockResolvedValue(
        /** @type {never} */ ({
          uid: 'uid-1',
          prompt: { name: 'login' },
          params: { client_id: 'runner', id_token_hint: 'id-token-1' },
          session: undefined
        })
      )
      jest
        .spyOn(provider.Client, 'find')
        .mockResolvedValue(/** @type {never} */ ({ clientId: 'runner' }))
      jest
        .spyOn(provider.IdToken, 'validate')
        .mockResolvedValue({ header: {}, payload: { sub: 'account-1' } })
      jest.mocked(identityApi.getAccount).mockResolvedValue({
        id: 'account-1',
        email: 'current@example.com'
      })
    })

    it('GET sends the user to the sign-in-again page', async () => {
      const response = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/sign-in-again')
    })

    it('GET sign-in-again tells the user they must enter a security code', async () => {
      const { container, response } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-1/sign-in-again'
      })

      expect(response.statusCode).toBe(200)
      expect(
        container.getByRole('heading', {
          name: 'You need to enter a security code',
          level: 1
        })
      ).toBeInTheDocument()
      expect(
        container.getByText(
          'You last accessed your account more than 24 hours ago. For your security, we need to check it’s you.'
        )
      ).toBeInTheDocument()
      expect(
        container.getByText(
          'We will send a security code to your email address.'
        )
      ).toBeInTheDocument()
      expect(
        container.getByRole('button', { name: 'Continue' })
      ).toBeInTheDocument()
      expect(container.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('GET sign-in-again tells the user in Welsh on the Welsh page', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-1/sign-in-again?language=cy'
      })

      expect(
        container.getByRole('heading', {
          name: 'Mae angen i chi roi cod diogelwch',
          level: 1
        })
      ).toBeInTheDocument()
      expect(
        container.getByText(
          "Gwnaethoch gael mynediad i'ch cyfrif ddiwethaf dros 24 awr yn ôl. Er eich diogelwch, mae angen i ni wirio mai chi sydd yno."
        )
      ).toBeInTheDocument()
    })

    it('GET sign-in-again sends the user to the email page when the account is gone', async () => {
      jest.mocked(identityApi.getAccount).mockResolvedValue(null)

      const response = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/sign-in-again'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/email')
    })

    it('GET sign-in-again sends the user to the email page when the client is unknown', async () => {
      jest
        .spyOn(server.app.oidcProvider.Client, 'find')
        .mockResolvedValue(undefined)

      const response = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/sign-in-again'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/email')
      expect(identityApi.getAccount).not.toHaveBeenCalled()
    })

    it('GET sign-in-again sends the user to the email page when the ID token has no subject', async () => {
      jest
        .spyOn(server.app.oidcProvider.IdToken, 'validate')
        .mockResolvedValue({ header: {}, payload: {} })

      const response = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1/sign-in-again'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/email')
      expect(identityApi.getAccount).not.toHaveBeenCalled()
    })

    it("POST sign-in-again sends a code to the account's email address", async () => {
      jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
        status: 'otp-issued'
      })
      const { crumb, cookie } = await getWithCrumb(
        '/interaction/uid-1/sign-in-again'
      )

      const response = await server.inject({
        method: 'POST',
        url: '/interaction/uid-1/sign-in-again',
        headers: { cookie },
        payload: { crumb }
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/code')
      expect(identityApi.requestOtpViaEmail).toHaveBeenCalledWith(
        {
          uid: 'uid-1',
          email: 'current@example.com',
          purpose: 'SIGNIN_VERIFY_EMAIL',
          accountId: undefined,
          language: 'en-GB',
          serviceName: undefined
        },
        'token-1'
      )
    })

    it('POST sign-in-again shows the locked-out page while the address is locked out', async () => {
      jest.mocked(identityApi.requestOtpViaEmail).mockResolvedValue({
        status: 'locked-out',
        lockedUntil: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
      })
      const { crumb, cookie } = await getWithCrumb(
        '/interaction/uid-1/sign-in-again'
      )

      const { container } = await renderResponse(server, {
        method: 'POST',
        url: '/interaction/uid-1/sign-in-again',
        headers: { cookie },
        payload: { crumb }
      })

      expect(
        container.getByRole('heading', {
          name: 'Too many security codes requested',
          level: 1
        })
      ).toBeInTheDocument()
    })

    it("POST sign-in-again shows the email page with an error when the account's email address is not valid", async () => {
      jest.mocked(identityApi.getAccount).mockResolvedValue({
        id: 'account-1',
        email: 'not-an-email'
      })
      const { crumb, cookie } = await getWithCrumb(
        '/interaction/uid-1/sign-in-again'
      )

      const { container } = await renderResponse(server, {
        method: 'POST',
        url: '/interaction/uid-1/sign-in-again',
        headers: { cookie },
        payload: { crumb }
      })

      expect(container.getByRole('alert')).toBeInTheDocument()
      expect(
        container.getByRole('link', {
          name: 'Enter an email address in the correct format, like name@example.com'
        })
      ).toHaveAttribute('href', '#email')
      expect(
        container.getByRole('textbox', { name: 'Enter your email address' })
      ).toHaveValue('not-an-email')
      expect(identityApi.requestOtpViaEmail).not.toHaveBeenCalled()
    })

    it('POST sign-in-again sends the user to the email page when the account is gone', async () => {
      const { crumb, cookie } = await getWithCrumb(
        '/interaction/uid-1/sign-in-again'
      )
      jest.mocked(identityApi.getAccount).mockResolvedValue(null)

      const response = await server.inject({
        method: 'POST',
        url: '/interaction/uid-1/sign-in-again',
        headers: { cookie },
        payload: { crumb }
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/email')
      expect(identityApi.requestOtpViaEmail).not.toHaveBeenCalled()
    })

    it('GET code links to the email page to use a different email address', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-1/code'
      })

      expect(
        container.getByRole('link', { name: 'use a different email address' })
      ).toHaveAttribute('href', './email')
    })
  })

  it('GET sign-in-again sends the user to the email page when the client provides no identity', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/interaction/uid-1/sign-in-again'
    })

    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toBe('/interaction/uid-1/email')
  })

  it('POST email without a crumb is rejected', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/email',
      payload: { email: 'a@b.com' }
    })

    expect(res.statusCode).toBe(403)
  })

  it.each([
    ['email', '/interaction/uid-1/email', '/interaction/uid-1/email'],
    ['code', '/interaction/uid-1/code', '/interaction/uid-1/code'],
    ['phone', '/interaction/uid-1/phone', '/interaction/uid-1/phone']
  ])(
    'POST %s rejects a duplicated field instead of crashing',
    async (field, url, formUrl) => {
      const { crumb, cookie } = await getWithCrumb(formUrl)

      // a duplicated key makes hapi parse the field as an array; only a
      // crafted request does this, but it must not reach the handlers as
      // an unhandled type
      const res = await server.inject({
        method: 'POST',
        url,
        headers: {
          cookie,
          'content-type': 'application/x-www-form-urlencoded'
        },
        payload: `crumb=${crumb}&${field}=one&${field}=two`
      })

      expect(res.statusCode).toBe(400)
    }
  )

  /**
   * The form-action directive of a page's Content-Security-Policy
   * @param {string} url
   */
  async function formActionFor(url) {
    const res = await server.inject({ method: 'GET', url })
    const csp = String(res.headers['content-security-policy'])
    return /form-action ([^;]*)/.exec(csp)?.[1]
  }

  it.each(['/interaction/uid-1/code', '/interaction/uid-1/phone'])(
    'lets %s submit on towards the client that sent the user here',
    async (url) => {
      // completing sign-in 303s through the provider to the client's
      // redirect_uri, and the submitting page's form-action governs the
      // whole redirect chain
      expect(await formActionFor(url)).toContain('http://localhost:3009')
    }
  )

  it.each(['/', '/interaction/uid-1'])(
    'keeps %s submitting only to this service',
    async (url) => {
      expect(await formActionFor(url)).toBe("'self'")
    }
  )

  it('GET code shows the email from the stored record', async () => {
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue('shown@example.com')

    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/code'
    })

    expect(response.statusCode).toBe(200)
    const $heading = container.getByRole('heading', {
      name: 'Check your email',
      level: 1
    })
    expect($heading).toBeInTheDocument()
    expect(
      container.getByText('We have sent an email to:', { exact: false })
    ).toBeInTheDocument()
    expect(container.getByText('shown@example.com')).toBeInTheDocument()
    expect(
      container.getByRole('textbox', {
        name: 'Enter the 6 digit security code'
      })
    ).toBeInTheDocument()
  })

  it('GET code sends the user back to the email step when no code was requested', async () => {
    // reaching the code page first (typed URL, restored tab) leaves nothing
    // to address the email to, and any code entered could only ever fail
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue(null)

    const res = await server.inject({
      method: 'GET',
      url: '/interaction/uid-1/code'
    })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/interaction/uid-1')
  })

  it('never fetches the email for a dead interaction (cookie gate first)', async () => {
    detailsSpy.mockRejectedValue(
      new errors.SessionNotFound('session not found')
    )

    const res = await server.inject({
      method: 'GET',
      url: '/interaction/uid-1/code'
    })

    expect(res.statusCode).toBe(410)
    expect(identityApi.getOtpTarget).not.toHaveBeenCalled()
  })

  it('POST code finishes the interaction when signed in', async () => {
    jest
      .mocked(identityApi.verifyOtp)
      .mockResolvedValue({ status: 'signed-in', accountId: 'acc-1' })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '123456' }
    })

    expect(finishedSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { login: { accountId: 'acc-1' } },
      { mergeWithLastSubmission: false }
    )
  })

  it('POST code adds the account ID to the log context when signed in', async () => {
    jest
      .mocked(identityApi.verifyOtp)
      .mockResolvedValue({ status: 'signed-in', accountId: 'acc-1' })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    // The response log is written when this event is emitted
    const onResponse = jest.fn(() => getUserId())
    server.events.once('response', onResponse)

    await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '123456' }
    })

    expect(onResponse).toHaveReturnedWith('acc-1')
  })

  it('POST code redirects to the phone page when phone-required', async () => {
    jest
      .mocked(identityApi.verifyOtp)
      .mockResolvedValue({ status: 'phone-required' })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '123456' }
    })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/interaction/uid-1/phone')
  })

  it('POST code redirects to the code expired page when invalid-consumed-or-expired', async () => {
    jest
      .mocked(identityApi.verifyOtp)
      .mockResolvedValue({ status: 'invalid-code-consumed-or-expired' })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '123456' }
    })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/interaction/uid-1/code/expired')
  })

  it('POST code re-renders with an error on an invalid code', async () => {
    jest.mocked(identityApi.verifyOtp).mockResolvedValue({ status: 'invalid' })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    const { container, response } = await renderResponse(server, {
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '000000' }
    })

    expect(response.statusCode).toBe(200)
    expect(container.getByRole('alert')).toContainElement(
      container.getByRole('heading', { name: 'There is a problem' })
    )
    expect(
      container.getByRole('link', {
        name: 'The code you entered is not correct or has expired – enter it again or request a new code'
      })
    ).toHaveAttribute('href', '#code')
  })

  it.each([
    '1',
    '12',
    '123',
    '1234',
    '12345',
    '1234567',
    '12345678',
    'abc123',
    '*&^%$£'
  ])(
    'POST code re-renders with an error when code is not 6 digits (%s)',
    async (code) => {
      jest
        .mocked(identityApi.verifyOtp)
        .mockResolvedValue({ status: 'invalid-code-format' })
      const { crumb, cookie } = await getWithCrumb(
        '/interaction/uid-1/code?email=a%40b.com'
      )

      const { container, response } = await renderResponse(server, {
        method: 'POST',
        url: '/interaction/uid-1/code',
        headers: { cookie },
        payload: { crumb, code }
      })

      expect(response.statusCode).toBe(200)
      expect(container.getByRole('alert')).toContainElement(
        container.getByRole('heading', { name: 'There is a problem' })
      )
      expect(
        container.getByRole('link', {
          name: 'Enter the security code using only 6 digits'
        })
      ).toHaveAttribute('href', '#code')
    }
  )

  it('POST a code with leading zeros reaches the API unchanged', async () => {
    // the zeros are part of the code, so they must survive to the API
    jest.mocked(identityApi.verifyOtp).mockResolvedValue({ status: 'invalid' })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/code')

    await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '000001' }
    })

    expect(identityApi.verifyOtp).toHaveBeenCalledWith(
      { uid: 'uid-1', code: '000001' },
      'token-1'
    )
  })

  it('POST an invalid code reaches the API, which returns an invalid status', async () => {
    jest.mocked(identityApi.verifyOtp).mockResolvedValue({ status: 'invalid' })
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    for (const code of ['123456', 'abcdef', 'abc123']) {
      const { container, response } = await renderResponse(server, {
        method: 'POST',
        url: '/interaction/uid-1/code',
        headers: { cookie },
        payload: { crumb, code }
      })

      expect(response.statusCode).toBe(200)
      expect(identityApi.verifyOtp).toHaveBeenLastCalledWith(
        { uid: 'uid-1', code },
        'token-1'
      )
      expect(
        container.getByRole('link', {
          name: 'The code you entered is not correct or has expired – enter it again or request a new code'
        })
      ).toHaveAttribute('href', '#code')
    }
  })

  it('POST an empty code re-renders the required error without calling the API', async () => {
    const { crumb, cookie } = await getWithCrumb(
      '/interaction/uid-1/code?email=a%40b.com'
    )

    const { container, response } = await renderResponse(server, {
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '' }
    })

    expect(response.statusCode).toBe(200)
    expect(
      container.getByRole('link', { name: 'Enter the 6 digit security code' })
    ).toHaveAttribute('href', '#code')
    expect(identityApi.verifyOtp).not.toHaveBeenCalled()
  })

  it('POST code sends the user back to the email step when no code was requested', async () => {
    jest.mocked(identityApi.verifyOtp).mockResolvedValue({ status: 'invalid' })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/code')
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue(null)

    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/code',
      headers: { cookie },
      payload: { crumb, code: '123456' }
    })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/interaction/uid-1')
  })

  it('POST phone finishes the interaction on success', async () => {
    jest
      .mocked(identityApi.completeSignup)
      .mockResolvedValue({ status: 'signed-in', accountId: 'acc-2' })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/phone')

    await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/phone',
      headers: { cookie },
      payload: { crumb, phone: '07911 123456' }
    })

    expect(finishedSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { login: { accountId: 'acc-2' } },
      { mergeWithLastSubmission: false }
    )
  })

  it('POST an empty phone re-renders without calling the API', async () => {
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/phone')

    const { container, response } = await renderResponse(server, {
      method: 'POST',
      url: '/interaction/uid-1/phone',
      headers: { cookie },
      payload: { crumb, phone: '  ' }
    })

    expect(response.statusCode).toBe(200)
    expect(container.getByRole('alert')).toContainElement(
      container.getByRole('heading', { name: 'There is a problem' })
    )
    expect(
      container.getByRole('link', { name: 'Enter your mobile phone number' })
    ).toHaveAttribute('href', '#phone')
    expect(identityApi.completeSignup).not.toHaveBeenCalled()
  })

  it('POST phone re-renders with an error on an invalid phone', async () => {
    jest
      .mocked(identityApi.completeSignup)
      .mockResolvedValue({ status: 'invalid-phone' })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/phone')

    const { container, response } = await renderResponse(server, {
      method: 'POST',
      url: '/interaction/uid-1/phone',
      headers: { cookie },
      payload: { crumb, phone: '020 7946 0000' }
    })

    expect(response.statusCode).toBe(200)
    expect(
      container.getByRole('link', {
        name: 'Enter a mobile phone number in the correct format'
      })
    ).toHaveAttribute('href', '#phone')
  })

  it('POST phone bounces to the email page on an out-of-order call', async () => {
    jest
      .mocked(identityApi.completeSignup)
      .mockResolvedValue({ status: 'invalid' })
    const { crumb, cookie } = await getWithCrumb('/interaction/uid-1/phone')

    const res = await server.inject({
      method: 'POST',
      url: '/interaction/uid-1/phone',
      headers: { cookie },
      payload: { crumb, phone: '07911 123456' }
    })

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/interaction/uid-1')
  })

  it('GET code/expired redirects to email page when no email is found', async () => {
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue(null)

    const { response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/code/expired'
    })

    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toBe('/interaction/uid-1')
  })

  it('GET code/expired shows code expired page', async () => {
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue('shown@example.com')

    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/code/expired'
    })

    expect(response.statusCode).toBe(200)
    const $heading = container.getByRole('heading', {
      name: 'Your security code has expired',
      level: 1
    })
    expect($heading).toBeInTheDocument()
    expect(
      container.getByText('The security code was sent to: shown@example.com')
    ).toBeInTheDocument()
    expect(
      container.getByText('Security codes expire after 15 minutes.')
    ).toBeInTheDocument()
    expect(
      container.getByText(
        'Ask us to send a new code, then enter it on the next page.'
      )
    ).toBeInTheDocument()
    expect(
      container.getByRole('button', { name: 'Send a new security code' })
    ).toBeInTheDocument()
  })

  it('GET code/resend redirects to email page when no email is found', async () => {
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue(null)

    const { response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/code/resend'
    })

    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toBe('/interaction/uid-1')
  })

  it('GET code/resend shows resend OTP page', async () => {
    jest.mocked(identityApi.getOtpTarget).mockResolvedValue('shown@example.com')

    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: '/interaction/uid-1/code/resend'
    })

    expect(response.statusCode).toBe(200)
    const $heading = container.getByRole('heading', {
      name: 'Get security code',
      level: 1
    })
    expect($heading).toBeInTheDocument()
    expect(
      container.getByText('We will send a security code to:', { exact: false })
    ).toBeInTheDocument()
    expect(container.getByText('shown@example.com')).toBeInTheDocument()
    expect(
      container.getByText(
        'You can request 5 security codes. If you request more than 5, you will be locked out for 2 hours.'
      )
    ).toBeInTheDocument()
    expect(
      container.getByText(
        'Your email might take a few minutes to arrive. If you do not get an email, check your spam folder.'
      )
    ).toBeInTheDocument()
    expect(
      container.getByRole('button', { name: 'Get security code' })
    ).toBeInTheDocument()
  })

  describe('consent prompts', () => {
    class FakeGrant {
      static find = jest.fn()
      /** @type {FakeGrant[]} */
      static instances = []
      addOIDCScope = jest.fn()
      save = jest.fn().mockResolvedValue('grant-new')
      /** @param {unknown} properties */
      constructor(properties) {
        this.properties = properties
        FakeGrant.instances.push(this)
      }
    }

    /**
     * @param {string} [grantId]
     */
    function mockConsent(grantId) {
      detailsSpy.mockResolvedValue(
        /** @type {never} */ ({
          uid: 'uid-1',
          prompt: { name: 'consent' },
          params: { client_id: 'runner', scope: 'openid email' },
          session: { accountId: 'acc-1' },
          grantId
        })
      )
    }

    beforeEach(() => {
      FakeGrant.instances = []
      // Grant is a getter on the provider — swap it via defineProperty
      Object.defineProperty(server.app.oidcProvider, 'Grant', {
        value: FakeGrant,
        configurable: true
      })
    })

    afterEach(() => {
      // restore the prototype getter
      // @ts-expect-error -- delete own property to fall back to the class getter
      delete server.app.oidcProvider.Grant
    })

    it('auto-grants consent with a new grant', async () => {
      mockConsent()

      await server.inject({ method: 'GET', url: '/interaction/uid-1' })

      expect(FakeGrant.find).not.toHaveBeenCalled()
      expect(FakeGrant.instances).toHaveLength(1)
      const [grant] = FakeGrant.instances
      expect(grant.properties).toEqual({
        accountId: 'acc-1',
        clientId: 'runner'
      })
      expect(grant.addOIDCScope).toHaveBeenCalledWith('openid email')
      expect(finishedSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { consent: { grantId: 'grant-new' } },
        { mergeWithLastSubmission: true }
      )
    })

    it('adds the account ID of the session to the log context', async () => {
      mockConsent()

      // The response log is written when this event is emitted
      const onResponse = jest.fn(() => getUserId())
      server.events.once('response', onResponse)

      await server.inject({ method: 'GET', url: '/interaction/uid-1' })

      expect(onResponse).toHaveReturnedWith('acc-1')
    })

    it('extends the existing grant', async () => {
      mockConsent('grant-0')
      const existingAddScope = jest.fn()
      FakeGrant.find.mockResolvedValue({
        addOIDCScope: existingAddScope,
        save: jest.fn().mockResolvedValue('grant-0')
      })

      await server.inject({ method: 'GET', url: '/interaction/uid-1' })

      expect(FakeGrant.find).toHaveBeenCalledWith('grant-0')
      expect(FakeGrant.instances).toHaveLength(0)
      expect(existingAddScope).toHaveBeenCalledWith('openid email')
      expect(finishedSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { consent: { grantId: 'grant-0' } },
        { mergeWithLastSubmission: true }
      )
    })

    it('auto-grants consent with a new grant when the existing grant ended during the interaction', async () => {
      mockConsent('grant-0')
      FakeGrant.find.mockResolvedValue(undefined)

      await server.inject({ method: 'GET', url: '/interaction/uid-1' })

      expect(FakeGrant.find).toHaveBeenCalledWith('grant-0')
      expect(FakeGrant.instances).toHaveLength(1)
      const [grant] = FakeGrant.instances
      expect(grant.properties).toEqual({
        accountId: 'acc-1',
        clientId: 'runner'
      })
      expect(grant.addOIDCScope).toHaveBeenCalledWith('openid email')
      expect(finishedSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { consent: { grantId: 'grant-new' } },
        { mergeWithLastSubmission: true }
      )
    })

    it('fails when the interaction has no account', async () => {
      detailsSpy.mockResolvedValue(
        /** @type {never} */ ({
          uid: 'uid-1',
          prompt: { name: 'consent' },
          params: { client_id: 'runner', scope: 'openid email' }
        })
      )

      const response = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1'
      })

      expect(response.statusCode).toBe(500)
      expect(FakeGrant.instances).toHaveLength(0)
      expect(finishedSpy).not.toHaveBeenCalled()
    })

    it('fails when the interaction has no scope', async () => {
      detailsSpy.mockResolvedValue(
        /** @type {never} */ ({
          uid: 'uid-1',
          prompt: { name: 'consent' },
          params: { client_id: 'runner' },
          session: { accountId: 'acc-1' }
        })
      )

      const response = await server.inject({
        method: 'GET',
        url: '/interaction/uid-1'
      })

      expect(response.statusCode).toBe(500)
      expect(FakeGrant.instances).toHaveLength(0)
      expect(finishedSpy).not.toHaveBeenCalled()
    })
  })
})

describe('interaction route gating policy', () => {
  it('refuses to start when an interaction route is missing the gate', () => {
    const rogue = /** @type {never} */ ({
      table: () => [
        {
          method: 'get',
          path: '/interaction/{uid}/rogue',
          settings: { pre: [] }
        }
      ]
    })

    expect(() => {
      assertInteractionRoutesGated(rogue)
    }).toThrow(/missing the interaction gate/)
  })

  it('refuses to start when it no longer recognises any interaction route', () => {
    // a renamed journey or a prefixed mount would otherwise leave the guard
    // matching nothing and reporting success while protecting nothing
    const renamed = /** @type {never} */ ({
      table: () => [
        {
          method: 'get',
          path: '/sign-in/{uid}',
          settings: { pre: [] }
        }
      ]
    })

    expect(() => {
      assertInteractionRoutesGated(renamed)
    }).toThrow(/no interaction routes/i)
  })

  // the accepting side needs no test of its own: every suite that calls
  // createServer + initialize (including this one) runs the guard for real
})

/**
 * @import { Server, ServerInjectResponse } from '@hapi/hapi'
 * @import { ServerResponse } from 'node:http'
 */
