import { PURPOSE } from '~/src/server/common/constants/purposes.js'
import { createServer } from '~/src/server/index.js'
import * as identityApi from '~/src/server/lib/identity-api.js'
import { getServiceToken } from '~/src/server/lib/service-token.js'
import { renderResponse } from '~/test/helpers/component-helpers.js'

jest.mock('~/src/server/lib/identity-api.js', () => ({
  getAccount: jest.fn(),
  getOtp: jest.fn(),
  requestOtpViaEmail: jest.fn(),
  startRecovery: jest.fn(),
  checkRecoveryPhone: jest.fn(),
  resendRecoveryPhoneCode: jest.fn(),
  verifyRecoveryPhone: jest.fn(),
  requestRecoveryEmail: jest.fn(),
  resendRecoveryEmailCode: jest.fn(),
  completeRecovery: jest.fn()
}))

jest.mock('~/src/server/lib/service-token.js', () => ({
  ...jest.requireActual('~/src/server/lib/service-token.js'),
  getServiceToken: jest.fn()
}))

const BASE = '/interaction/uid-1/recover'
const PHONE_E164 = '+447911123456'
const NEW_EMAIL = 'new-citizen@example.com'

/**
 * The OTP records the API holds for the interaction, by purpose
 * @param {{ phone?: Partial<OtpRecord> | null, email?: Partial<OtpRecord> | null }} records
 */
function givenRecords({ phone = null, email = null }) {
  jest
    .mocked(identityApi.getOtp)
    .mockImplementation((_uid, _token, purpose) => {
      const record =
        purpose === PURPOSE.RECOVERY_VERIFY_PHONE
          ? phone && { target: PHONE_E164, ...phone }
          : email && { target: NEW_EMAIL, ...email }

      return Promise.resolve(
        record ? { verified: false, consumed: false, ...record } : null
      )
    })
}

const unverifiedPhone = { verified: false }
const verifiedPhone = { verified: true }
const lockedOut = {
  status: /** @type {const} */ ('locked-out'),
  lockedUntil: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
}

describe('account recovery pages', () => {
  /** @type {Server} */
  let server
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
    jest
      .mocked(identityApi.checkRecoveryPhone)
      .mockResolvedValue({ status: 'valid' })
    givenRecords({})
    const provider = server.app.oidcProvider
    jest.spyOn(provider, 'interactionDetails').mockResolvedValue(
      /** @type {never} */ ({
        uid: 'uid-1',
        prompt: { name: 'login' },
        params: { service_name: 'Apply for a licence' },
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
   * The cookies a response set, as a cookie header
   * @param {ServerInjectResponse<unknown>} response
   * @param {string} [cookie] - cookies to keep
   */
  function cookiesFrom(response, cookie = '') {
    const setCookies = /** @type {string[] | string | undefined} */ (
      response.headers['set-cookie']
    )
    const updated = (Array.isArray(setCookies) ? setCookies : [setCookies])
      .filter(Boolean)
      .map((c) => String(c).split(';')[0])
    const cookies = new Map(
      [...cookie.split('; ').filter(Boolean), ...updated].map((c) => [
        c.split('=')[0],
        c
      ])
    )

    return [...cookies.values()].join('; ')
  }

  /**
   * A crumb and its cookie, taken from the first page of the journey. The
   * crumb belongs to the browser, so it is valid for every form.
   */
  async function getCrumb() {
    const res = await server.inject({
      method: 'GET',
      url: `${BASE}/cant-access`
    })
    const crumb = /name="crumb" value="([^"]+)"/.exec(res.payload)?.[1]
    return { crumb, cookie: cookiesFrom(res) }
  }

  /**
   * Posts a form with a valid crumb
   * @param {string} url
   * @param {Record<string, string>} [fields]
   */
  async function postForm(url, fields = {}) {
    const { crumb, cookie } = await getCrumb()
    const rendered = await renderResponse(server, {
      method: 'POST',
      url,
      headers: { cookie },
      payload: { crumb, ...fields }
    })
    return { ...rendered, cookie: cookiesFrom(rendered.response, cookie) }
  }

  /**
   * Completes the recovery for account acc-1 and returns the cookies of the
   * session that holds it
   */
  async function changeEmailAddress() {
    jest
      .mocked(identityApi.completeRecovery)
      .mockResolvedValueOnce({ status: 'signed-in', accountId: 'acc-1' })

    const { response, cookie } = await postForm(`${BASE}/check-new-email`, {
      code: '123456'
    })

    expect(response.headers.location).toBe(`${BASE}/email-changed`)

    return cookie
  }

  /**
   * The href of the back link
   * @param {Awaited<ReturnType<typeof renderResponse>>['container']} container
   */
  function backLinkHref(container) {
    return container.getByRole('link', { name: 'Back' }).getAttribute('href')
  }

  describe('entry point', () => {
    it('shows the link on the email page', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-1/email'
      })

      expect(
        container.getByRole('link', { name: 'I cannot access my email' })
      ).toHaveAttribute('href', `${BASE}/cant-access`)
    })
  })

  describe('enter the details you used to sign in', () => {
    it('renders the page', async () => {
      const { container, response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/cant-access`
      })

      expect(response.statusCode).toBe(200)
      expect(
        container.getByRole('heading', {
          name: 'Enter the details you used to sign in',
          level: 1
        })
      ).toBeInTheDocument()
      expect(
        container.getByText('I cannot access my email')
      ).toBeInTheDocument()
      expect(
        container.getByRole('textbox', { name: 'Email address' })
      ).toBeInTheDocument()
      expect(
        container.getByRole('textbox', { name: 'Mobile phone number' })
      ).toBeInTheDocument()
      expect(backLinkHref(container)).toBe('/interaction/uid-1/email')
    })

    it('renders the page in Welsh', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/cant-access?language=cy`
      })

      expect(
        container.getByRole('heading', {
          name: 'Rhowch y manylion a ddefnyddioch i fewngofnodi',
          level: 1
        })
      ).toBeInTheDocument()
    })

    it('lists every error when both fields are empty', async () => {
      const { container, response } = await postForm(`${BASE}/cant-access`, {
        email: ' ',
        phone: ''
      })

      expect(response.statusCode).toBe(200)
      const summary = container.getByRole('alert')
      expect(summary).toHaveTextContent('Enter an email address')
      expect(summary).toHaveTextContent('Enter your mobile phone number')
      expect(
        container.getByRole('link', { name: 'Enter an email address' })
      ).toHaveAttribute('href', '#email')
      expect(
        container.getByRole('link', { name: 'Enter your mobile phone number' })
      ).toHaveAttribute('href', '#phone')
      expect(globalThis.document.title).toMatch(/^Error: /)
      expect(identityApi.startRecovery).not.toHaveBeenCalled()
    })

    it('shows the email format error and keeps what was typed', async () => {
      const { container } = await postForm(`${BASE}/cant-access`, {
        email: 'not-an-email',
        phone: '07911 123456'
      })

      const summary = container.getByRole('alert')
      expect(summary).toHaveTextContent(
        'Enter an email address in the correct format, like name@example.com'
      )
      expect(summary).not.toHaveTextContent(
        'Enter a mobile phone number in the correct format'
      )
      expect(
        container.getByRole('textbox', { name: /Mobile phone number/ })
      ).toHaveValue('07911 123456')
      expect(identityApi.checkRecoveryPhone).toHaveBeenCalledWith(
        { phone: '07911 123456' },
        'token-1'
      )
      expect(identityApi.startRecovery).not.toHaveBeenCalled()
    })

    it.each([
      [
        'not-an-email',
        'Enter an email address in the correct format, like name@example.com'
      ],
      ['', 'Enter an email address']
    ])(
      'lists the email error for %p and the phone format error together',
      async (email, emailMessage) => {
        jest
          .mocked(identityApi.checkRecoveryPhone)
          .mockResolvedValueOnce({ status: 'invalid-phone' })

        const { container } = await postForm(`${BASE}/cant-access`, {
          email,
          phone: '01632 960001'
        })

        const summary = container.getByRole('alert')
        expect(
          container.getByRole('link', { name: emailMessage })
        ).toHaveAttribute('href', '#email')
        expect(
          container.getByRole('link', {
            name: 'Enter a mobile phone number in the correct format'
          })
        ).toHaveAttribute('href', '#phone')
        expect(summary.textContent.indexOf(emailMessage)).toBeLessThan(
          summary.textContent.indexOf(
            'Enter a mobile phone number in the correct format'
          )
        )
        expect(
          container.getByRole('textbox', { name: /Mobile phone number/ })
        ).toHaveValue('01632 960001')
        expect(identityApi.checkRecoveryPhone).toHaveBeenCalledWith(
          { phone: '01632 960001' },
          'token-1'
        )
        expect(identityApi.startRecovery).not.toHaveBeenCalled()
      }
    )

    it('does not check an empty phone number', async () => {
      const { container } = await postForm(`${BASE}/cant-access`, {
        email: 'not-an-email',
        phone: ''
      })

      const summary = container.getByRole('alert')
      expect(summary).toHaveTextContent(
        'Enter an email address in the correct format, like name@example.com'
      )
      expect(summary).toHaveTextContent('Enter your mobile phone number')
      expect(identityApi.checkRecoveryPhone).not.toHaveBeenCalled()
    })

    it('shows the phone format error the API reports', async () => {
      jest
        .mocked(identityApi.startRecovery)
        .mockResolvedValueOnce({ status: 'invalid-phone' })

      const { container } = await postForm(`${BASE}/cant-access`, {
        email: 'citizen@example.com',
        phone: '01632 960001'
      })

      expect(container.getByRole('alert')).toHaveTextContent(
        'Enter a mobile phone number in the correct format'
      )
      expect(identityApi.checkRecoveryPhone).not.toHaveBeenCalled()
    })

    it('asks the API to send a code and shows the check your phone page', async () => {
      jest
        .mocked(identityApi.startRecovery)
        .mockResolvedValueOnce({ status: 'otp-issued' })

      const { response } = await postForm(`${BASE}/cant-access`, {
        email: ' citizen@example.com ',
        phone: '07911 123456'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe(`${BASE}/check-phone`)
      expect(identityApi.startRecovery).toHaveBeenCalledWith(
        {
          uid: 'uid-1',
          email: 'citizen@example.com',
          phone: '07911 123456',
          language: 'en-GB',
          serviceName: 'Apply for a licence'
        },
        'token-1'
      )
    })

    it('shows the no-match page when the details do not match an account', async () => {
      jest
        .mocked(identityApi.startRecovery)
        .mockResolvedValueOnce({ status: 'not-matched' })

      const { container, response } = await postForm(`${BASE}/cant-access`, {
        email: ' citizen@example.com ',
        phone: '07911 123456'
      })

      expect(response.statusCode).toBe(200)
      expect(
        container.getByRole('heading', {
          name: 'We could not find a sign-in for these details',
          level: 1
        })
      ).toBeInTheDocument()
      expect(container.getByText('citizen@example.com')).toBeInTheDocument()
      expect(container.getByText('07911 123456')).toBeInTheDocument()
      expect(
        container.getByText(
          'A mobile phone number can be used for more than one sign-in',
          { exact: false }
        )
      ).toBeInTheDocument()
      expect(
        container.getByRole('link', {
          name: 'Enter a different email address or mobile phone number'
        })
      ).toHaveAttribute('href', `${BASE}/cant-access`)
      expect(
        container.getByRole('button', { name: 'Create a new sign-in' })
      ).toBeInTheDocument()

      const form = /** @type {HTMLFormElement} */ (
        container
          .getByRole('button', { name: 'Create a new sign-in' })
          .closest('form')
      )
      expect(form).toHaveAttribute('action', `${BASE}/register`)
      expect(form.elements.namedItem('email')).toBeNull()
      expect(form.elements.namedItem('phone')).toHaveValue('07911 123456')
      expect(backLinkHref(container)).toBe(`${BASE}/cant-access`)
    })

    it('renders the no-match page in Welsh', async () => {
      jest
        .mocked(identityApi.startRecovery)
        .mockResolvedValueOnce({ status: 'not-matched' })

      const { container } = await postForm(`${BASE}/cant-access?language=cy`, {
        email: 'citizen@example.com',
        phone: '07911 123456'
      })

      expect(
        container.getByRole('heading', {
          name: 'Nid oeddem yn gallu dod o hyd i fewngofnod ar gyfer y manylion hyn',
          level: 1
        })
      ).toBeInTheDocument()
    })

    it('shows the locked-out page', async () => {
      jest.mocked(identityApi.startRecovery).mockResolvedValueOnce(lockedOut)

      const { container } = await postForm(`${BASE}/cant-access`, {
        email: 'citizen@example.com',
        phone: '07911 123456'
      })

      expect(
        container.getByRole('heading', {
          name: 'Too many security codes requested',
          level: 1
        })
      ).toBeInTheDocument()
    })

    it('fails when the API refuses the request', async () => {
      jest
        .mocked(identityApi.startRecovery)
        .mockResolvedValueOnce({ status: 'invalid' })

      const { response } = await postForm(`${BASE}/cant-access`, {
        email: 'citizen@example.com',
        phone: '07911 123456'
      })

      expect(response.statusCode).toBe(500)
    })

    it('fails on an answer the API does not give', async () => {
      jest
        .mocked(identityApi.startRecovery)
        .mockResolvedValueOnce(/** @type {never} */ ({ status: 'other' }))

      const { response } = await postForm(`${BASE}/cant-access`, {
        email: 'citizen@example.com',
        phone: '07911 123456'
      })

      expect(response.statusCode).toBe(500)
    })
  })

  describe('create a new sign-in from the no-match page', () => {
    it('opens the email page with the field empty and sends nothing', async () => {
      const { response, cookie } = await postForm(`${BASE}/register`, {
        phone: ' 07911 123456 '
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/interaction/uid-1/email')
      expect(identityApi.requestOtpViaEmail).not.toHaveBeenCalled()

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-1/email',
        headers: { cookie }
      })
      expect(container.getByRole('textbox', { name: /email/i })).toHaveValue('')
    })

    it('fills in the phone number on the phone page', async () => {
      const { cookie } = await postForm(`${BASE}/register`, {
        phone: '07911 123456'
      })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-1/phone',
        headers: { cookie }
      })
      expect(
        container.getByRole('textbox', { name: 'Mobile phone number' })
      ).toHaveValue('07911 123456')
    })

    it('does not fill in the phone number for another interaction', async () => {
      const { cookie } = await postForm(`${BASE}/register`, {
        phone: '07911 123456'
      })

      jest
        .spyOn(server.app.oidcProvider, 'interactionDetails')
        .mockResolvedValue(
          /** @type {never} */ ({
            uid: 'uid-2',
            prompt: { name: 'login' },
            params: {},
            session: undefined
          })
        )
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/interaction/uid-2/phone',
        headers: { cookie }
      })
      expect(
        container.getByRole('textbox', { name: 'Mobile phone number' })
      ).toHaveValue('')
    })
  })

  describe('check your phone', () => {
    it('starts again when no code has been requested', async () => {
      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('starts again when the code has been used', async () => {
      givenRecords({ phone: { consumed: true } })

      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('goes on to the new email page when the code has been checked', async () => {
      givenRecords({ phone: verifiedPhone })

      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone`
      })

      expect(response.headers.location).toBe(`${BASE}/new-email`)
    })

    it('shows the last 4 digits of the number', async () => {
      givenRecords({ phone: unverifiedPhone })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone`
      })

      expect(
        container.getByRole('heading', { name: 'Check your phone', level: 1 })
      ).toBeInTheDocument()
      expect(
        container.getByText('If your details match, we have sent you a text.')
      ).toBeInTheDocument()
      expect(container.getByText('3456')).toBeInTheDocument()
      expect(
        container.getByRole('link', { name: 'send the security code again' })
      ).toHaveAttribute('href', './get-security-code')
      expect(backLinkHref(container)).toBe(`${BASE}/cant-access`)
      expect(
        container.queryByText('We’ve sent you a new security code.')
      ).not.toBeInTheDocument()
    })

    it('asks for a code when none is entered', async () => {
      givenRecords({ phone: unverifiedPhone })

      const { container } = await postForm(`${BASE}/check-phone`, {
        code: ''
      })

      expect(container.getByRole('alert')).toHaveTextContent(
        'Enter the 6 digit security code'
      )
      expect(identityApi.verifyRecoveryPhone).not.toHaveBeenCalled()
    })

    it.each([
      ['invalid-code-format', 'Enter the security code using only 6 digits'],
      [
        'invalid',
        'The code you entered is not correct or has expired – enter it again or request a new code'
      ]
    ])('shows the error for %s', async (status, message) => {
      givenRecords({ phone: unverifiedPhone })
      jest
        .mocked(identityApi.verifyRecoveryPhone)
        .mockResolvedValueOnce(/** @type {never} */ ({ status }))

      const { container } = await postForm(`${BASE}/check-phone`, {
        code: '12345'
      })

      expect(container.getByRole('alert')).toHaveTextContent(message)
    })

    it('starts again when the code is wrong and the record has gone', async () => {
      jest
        .mocked(identityApi.verifyRecoveryPhone)
        .mockResolvedValueOnce({ status: 'invalid' })

      const { response } = await postForm(`${BASE}/check-phone`, {
        code: '123456'
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('goes on to the new email page when the code is correct', async () => {
      jest
        .mocked(identityApi.verifyRecoveryPhone)
        .mockResolvedValueOnce({ status: 'valid' })

      const { response } = await postForm(`${BASE}/check-phone`, {
        code: ' 123456 '
      })

      expect(response.headers.location).toBe(`${BASE}/new-email`)
      expect(identityApi.verifyRecoveryPhone).toHaveBeenCalledWith(
        { uid: 'uid-1', code: '123456' },
        'token-1'
      )
    })

    it('shows the expired page when the code has expired', async () => {
      jest
        .mocked(identityApi.verifyRecoveryPhone)
        .mockResolvedValueOnce({ status: 'invalid-code-consumed-or-expired' })

      const { response } = await postForm(`${BASE}/check-phone`, {
        code: '123456'
      })

      expect(response.headers.location).toBe(`${BASE}/check-phone/expired`)
    })
  })

  describe('expired phone code', () => {
    it('offers a new code', async () => {
      givenRecords({ phone: { consumed: true } })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone/expired`
      })

      expect(
        container.getByRole('heading', {
          name: 'Your security code has expired',
          level: 1
        })
      ).toBeInTheDocument()
      expect(container.getByText('3456')).toBeInTheDocument()
      expect(
        container.getByRole('button', { name: 'Send a new security code' })
      ).toHaveAttribute('href', `${BASE}/get-security-code`)
    })

    it('starts again when no code was requested', async () => {
      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone/expired`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })
  })

  describe('get security code', () => {
    it('shows where the code will be sent', async () => {
      givenRecords({ phone: { consumed: true } })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/get-security-code`
      })

      expect(
        container.getByRole('heading', { name: 'Get security code', level: 1 })
      ).toBeInTheDocument()
      expect(container.getByText('3456')).toBeInTheDocument()
      expect(
        container.getByText('It might take a few minutes to arrive.')
      ).toBeInTheDocument()
      expect(backLinkHref(container)).toBe(`${BASE}/check-phone`)
    })

    it('starts again when the phone code has been checked already', async () => {
      givenRecords({ phone: verifiedPhone })

      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/get-security-code`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('sends the code again and shows the success banner', async () => {
      givenRecords({ phone: unverifiedPhone })
      jest
        .mocked(identityApi.resendRecoveryPhoneCode)
        .mockResolvedValueOnce({ status: 'otp-issued' })

      const { response, cookie } = await postForm(`${BASE}/get-security-code`)

      expect(response.headers.location).toBe(`${BASE}/check-phone`)
      expect(identityApi.resendRecoveryPhoneCode).toHaveBeenCalledWith(
        {
          uid: 'uid-1',
          language: 'en-GB',
          serviceName: 'Apply for a licence'
        },
        'token-1'
      )

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-phone`,
        headers: { cookie }
      })
      expect(
        container.getByText('We’ve sent you a new security code.')
      ).toBeInTheDocument()
    })

    it('shows the locked-out page', async () => {
      jest
        .mocked(identityApi.resendRecoveryPhoneCode)
        .mockResolvedValueOnce(lockedOut)

      const { container } = await postForm(`${BASE}/get-security-code`)

      expect(
        container.getByRole('heading', {
          name: 'Too many security codes requested',
          level: 1
        })
      ).toBeInTheDocument()
    })

    it('starts again when the API has no code to replace', async () => {
      jest
        .mocked(identityApi.resendRecoveryPhoneCode)
        .mockResolvedValueOnce({ status: 'invalid' })

      const { response } = await postForm(`${BASE}/get-security-code`)

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })
  })

  describe('enter your new email address', () => {
    it('starts again before the phone code has been checked', async () => {
      givenRecords({ phone: unverifiedPhone })

      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/new-email`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('renders the page', async () => {
      givenRecords({ phone: verifiedPhone })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/new-email`
      })

      expect(
        container.getByRole('heading', {
          name: 'Enter your new email address',
          level: 1
        })
      ).toBeInTheDocument()
      expect(
        container.getByRole('textbox', { name: 'New email address' })
      ).toBeInTheDocument()
      expect(backLinkHref(container)).toBe(`${BASE}/check-phone`)
    })

    it.each([
      ['', 'Enter your new email address'],
      [
        'not-an-email',
        'Enter an email address in the correct format, like name@example.com'
      ]
    ])('shows the error for %p', async (email, message) => {
      const { container } = await postForm(`${BASE}/new-email`, { email })

      expect(container.getByRole('alert')).toHaveTextContent(message)
      expect(identityApi.requestRecoveryEmail).not.toHaveBeenCalled()
    })

    it.each([
      [
        'same-as-current',
        'Enter a different email address. This is the same as your current email address.'
      ],
      [
        'already-in-use',
        'Enter a different email address. This email address is already used for another sign-in.'
      ]
    ])('shows the error for %s', async (status, message) => {
      jest
        .mocked(identityApi.requestRecoveryEmail)
        .mockResolvedValueOnce(/** @type {never} */ ({ status }))

      const { container } = await postForm(`${BASE}/new-email`, {
        email: NEW_EMAIL
      })

      expect(container.getByRole('alert')).toHaveTextContent(message)
      expect(
        container.getByRole('textbox', { name: /New email address/ })
      ).toHaveValue(NEW_EMAIL)
    })

    it('sends a code to the new address', async () => {
      jest
        .mocked(identityApi.requestRecoveryEmail)
        .mockResolvedValueOnce({ status: 'otp-issued' })

      const { response } = await postForm(`${BASE}/new-email`, {
        email: NEW_EMAIL
      })

      expect(response.headers.location).toBe(`${BASE}/check-new-email`)
      expect(identityApi.requestRecoveryEmail).toHaveBeenCalledWith(
        {
          uid: 'uid-1',
          email: NEW_EMAIL,
          language: 'en-GB',
          serviceName: 'Apply for a licence'
        },
        'token-1'
      )
    })

    it('shows the locked-out page', async () => {
      jest
        .mocked(identityApi.requestRecoveryEmail)
        .mockResolvedValueOnce(lockedOut)

      const { container } = await postForm(`${BASE}/new-email`, {
        email: NEW_EMAIL
      })

      expect(
        container.getByRole('heading', {
          name: 'Too many security codes requested',
          level: 1
        })
      ).toBeInTheDocument()
    })

    it('starts again when the phone step is missing', async () => {
      jest
        .mocked(identityApi.requestRecoveryEmail)
        .mockResolvedValueOnce({ status: 'invalid' })

      const { response } = await postForm(`${BASE}/new-email`, {
        email: NEW_EMAIL
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })
  })

  describe('check your email', () => {
    it('starts again when no code has been sent to a new address', async () => {
      givenRecords({ phone: verifiedPhone })

      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('starts again when the phone code has not been checked', async () => {
      givenRecords({ phone: unverifiedPhone, email: {} })

      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('shows the new address', async () => {
      givenRecords({ phone: verifiedPhone, email: {} })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email`
      })

      expect(
        container.getByRole('heading', { name: 'Check your email', level: 1 })
      ).toBeInTheDocument()
      expect(container.getByText(NEW_EMAIL)).toBeInTheDocument()
      expect(
        container.getByText('The email contains a 6 digit security code.')
      ).toBeInTheDocument()
      expect(
        container.getByRole('button', { name: 'send the security code again' })
      ).toHaveAttribute('form', 'recover-resend')
      expect(
        container.getByRole('link', { name: 'use a different email address' })
      ).toHaveAttribute('href', './new-email')
      expect(backLinkHref(container)).toBe(`${BASE}/new-email`)
    })

    it('goes on to the page that confirms the change when the code is correct', async () => {
      jest
        .mocked(identityApi.completeRecovery)
        .mockResolvedValueOnce({ status: 'signed-in', accountId: 'acc-1' })

      const { response } = await postForm(`${BASE}/check-new-email`, {
        code: '123456'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe(`${BASE}/email-changed`)
      // the user is signed in from the page that confirms the change
      expect(finishedSpy).not.toHaveBeenCalled()
      // the language of the email to the previous address
      expect(identityApi.completeRecovery).toHaveBeenCalledWith(
        { uid: 'uid-1', code: '123456', language: 'en-GB' },
        expect.any(String)
      )
    })

    it('tells the clients of the other sessions that the API ended', async () => {
      const client = {
        backchannelLogoutUri: 'https://runner/logout',
        backchannelLogout: jest.fn().mockResolvedValue(undefined)
      }
      const find = jest
        .spyOn(server.app.oidcProvider.Client, 'find')
        .mockResolvedValue(/** @type {never} */ (client))
      jest.mocked(identityApi.completeRecovery).mockResolvedValueOnce({
        status: 'signed-in',
        accountId: 'acc-1',
        endedSessions: [{ clientId: 'forms-runner', sid: 'sid-other' }]
      })

      const { response } = await postForm(`${BASE}/check-new-email`, {
        code: '123456'
      })

      expect(response.statusCode).toBe(302)
      expect(find).toHaveBeenCalledWith('forms-runner')
      expect(client.backchannelLogout).toHaveBeenCalledWith(
        'acc-1',
        'sid-other'
      )
      expect(response.headers.location).toBe(`${BASE}/email-changed`)
    })

    it('still confirms the change when a client cannot be told', async () => {
      const client = {
        backchannelLogoutUri: 'https://runner/logout',
        backchannelLogout: jest
          .fn()
          .mockRejectedValue(new Error('runner unreachable'))
      }
      jest
        .spyOn(server.app.oidcProvider.Client, 'find')
        .mockResolvedValue(/** @type {never} */ (client))
      jest.mocked(identityApi.completeRecovery).mockResolvedValueOnce({
        status: 'signed-in',
        accountId: 'acc-1',
        endedSessions: [{ clientId: 'forms-runner', sid: 'sid-other' }]
      })

      const { response } = await postForm(`${BASE}/check-new-email`, {
        code: '123456'
      })

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe(`${BASE}/email-changed`)
      expect(client.backchannelLogout).toHaveBeenCalledTimes(1)
    })

    it('returns to the page that confirms the change when the code has been used', async () => {
      const cookie = await changeEmailAddress()
      givenRecords({ phone: { consumed: true }, email: { consumed: true } })

      // the user selected Back on the page that confirms the change
      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email`,
        headers: { cookie }
      })

      expect(response.headers.location).toBe(`${BASE}/email-changed`)
    })

    it('asks for a code when none is entered', async () => {
      givenRecords({ phone: verifiedPhone, email: {} })

      const { container } = await postForm(`${BASE}/check-new-email`, {
        code: ''
      })

      expect(container.getByRole('alert')).toHaveTextContent(
        'Enter the 6 digit security code'
      )
      expect(identityApi.completeRecovery).not.toHaveBeenCalled()
    })

    it.each([
      [
        'invalid-code-format',
        '12',
        'Enter the security code using only 6 digits'
      ],
      [
        'invalid',
        '123456',
        'The code you entered is not correct or has expired – enter it again or request a new code'
      ]
    ])('shows the error for %s', async (status, code, message) => {
      givenRecords({ phone: verifiedPhone, email: {} })
      jest
        .mocked(identityApi.completeRecovery)
        .mockResolvedValueOnce(/** @type {never} */ ({ status }))

      const { container } = await postForm(`${BASE}/check-new-email`, {
        code
      })

      expect(container.getByRole('alert')).toHaveTextContent(message)
    })

    it('starts again when the code is wrong and the record has gone', async () => {
      jest
        .mocked(identityApi.completeRecovery)
        .mockResolvedValueOnce({ status: 'invalid' })

      const { response } = await postForm(`${BASE}/check-new-email`, {
        code: '123456'
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('shows the expired page when the code has expired', async () => {
      jest
        .mocked(identityApi.completeRecovery)
        .mockResolvedValueOnce({ status: 'invalid-code-consumed-or-expired' })

      const { response } = await postForm(`${BASE}/check-new-email`, {
        code: '123456'
      })

      expect(response.headers.location).toBe(`${BASE}/check-new-email/expired`)
    })

    it('asks for another address when the new one was taken meanwhile', async () => {
      jest
        .mocked(identityApi.completeRecovery)
        .mockResolvedValueOnce({ status: 'already-in-use' })

      const { container } = await postForm(`${BASE}/check-new-email`, {
        code: '123456'
      })

      expect(
        container.getByRole('heading', {
          name: 'Enter your new email address',
          level: 1
        })
      ).toBeInTheDocument()
      expect(container.getByRole('alert')).toHaveTextContent(
        'This email address is already used for another sign-in.'
      )
    })

    it('sends the code again and shows the success banner', async () => {
      givenRecords({ phone: verifiedPhone, email: {} })
      jest
        .mocked(identityApi.resendRecoveryEmailCode)
        .mockResolvedValueOnce({ status: 'otp-issued' })

      const { response, cookie } = await postForm(
        `${BASE}/check-new-email/resend`
      )

      expect(response.headers.location).toBe(`${BASE}/check-new-email`)

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email`,
        headers: { cookie }
      })
      expect(
        container.getByText('We’ve sent you a new security code.')
      ).toBeInTheDocument()
    })

    it.each(['invalid', 'already-in-use'])(
      'asks for the new address again when the resend gives %s',
      async (status) => {
        jest
          .mocked(identityApi.resendRecoveryEmailCode)
          .mockResolvedValueOnce(/** @type {never} */ ({ status }))

        const { response } = await postForm(`${BASE}/check-new-email/resend`)

        expect(response.headers.location).toBe(`${BASE}/new-email`)
      }
    )

    it('shows the locked-out page when the resend is refused', async () => {
      jest
        .mocked(identityApi.resendRecoveryEmailCode)
        .mockResolvedValueOnce(lockedOut)

      const { container } = await postForm(`${BASE}/check-new-email/resend`)

      expect(
        container.getByRole('heading', {
          name: 'Too many security codes requested',
          level: 1
        })
      ).toBeInTheDocument()
    })
  })

  describe('your email address has been changed', () => {
    beforeEach(() => {
      jest
        .mocked(identityApi.getAccount)
        .mockResolvedValue({ id: 'acc-1', email: NEW_EMAIL })
    })

    /**
     * The crumb in the form of the page that confirms the change
     * @param {string} cookie
     */
    async function getPageCrumb(cookie) {
      const page = await server.inject({
        method: 'GET',
        url: `${BASE}/email-changed`,
        headers: { cookie }
      })

      return /name="crumb" value="([^"]+)"/.exec(page.payload)?.[1]
    }

    /**
     * Selects "Return to form"
     * @param {string} cookie
     * @param {string | undefined} crumb
     * @param {string} [base] - the recovery pages of the interaction
     */
    function returnToForm(cookie, crumb, base = BASE) {
      return server.inject({
        method: 'POST',
        url: `${base}/email-changed`,
        headers: { cookie },
        payload: { crumb }
      })
    }

    it('shows the new email address and a button to return to the form', async () => {
      const cookie = await changeEmailAddress()

      const { container, response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/email-changed`,
        headers: { cookie }
      })

      expect(response.statusCode).toBe(200)
      expect(
        container.getByRole('heading', {
          name: 'Your email address has been changed',
          level: 1
        })
      ).toBeInTheDocument()
      expect(container.getByText('Your new email address is')).toHaveClass(
        'govuk-panel__body'
      )
      expect(container.getByText(NEW_EMAIL)).toBeInTheDocument()
      expect(
        container.getByRole('button', { name: 'Return to form' })
      ).toBeInTheDocument()
      expect(
        container.queryByRole('link', { name: 'Back' })
      ).not.toBeInTheDocument()
      // the address comes from the account, not from what the user typed
      expect(identityApi.getAccount).toHaveBeenCalledWith('acc-1', 'token-1')
      // the user is not signed in until they select the button
      expect(finishedSpy).not.toHaveBeenCalled()
      // the button redirects through the provider to the client, and the
      // form-action of this page governs the whole redirect chain
      expect(
        /form-action ([^;]*)/.exec(
          String(response.headers['content-security-policy'])
        )?.[1]
      ).toContain('http://localhost:3009')
    })

    it('renders the page in Welsh', async () => {
      const cookie = await changeEmailAddress()

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/email-changed?language=cy`,
        headers: { cookie }
      })

      expect(
        container.getByRole('heading', {
          name: 'Mae eich cyfeiriad e-bost wedi’i newid',
          level: 1
        })
      ).toBeInTheDocument()
      expect(container.getByText(NEW_EMAIL)).toBeInTheDocument()
      expect(
        container.getByRole('button', { name: 'Dychwelyd i’r ffurflen' })
      ).toBeInTheDocument()
    })

    it('signs the user in and returns them to the client when they select the button', async () => {
      const cookie = await changeEmailAddress()

      const response = await returnToForm(cookie, await getPageCrumb(cookie))

      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/auth/uid-1')
      expect(finishedSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { login: { accountId: 'acc-1' } },
        expect.anything()
      )
    })

    it('signs the user in once', async () => {
      const cookie = await changeEmailAddress()
      const crumb = await getPageCrumb(cookie)
      const first = await returnToForm(cookie, crumb)
      expect(first.headers.location).toBe('/auth/uid-1')
      finishedSpy.mockClear()

      const page = await server.inject({
        method: 'GET',
        url: `${BASE}/email-changed`,
        headers: { cookie }
      })
      expect(page.headers.location).toBe(`${BASE}/cant-access`)

      const again = await returnToForm(cookie, crumb)
      expect(again.headers.location).toBe(`${BASE}/cant-access`)
      expect(finishedSpy).not.toHaveBeenCalled()
    })

    it('starts again when the email address has not been changed', async () => {
      const page = await server.inject({
        method: 'GET',
        url: `${BASE}/email-changed`
      })
      expect(page.headers.location).toBe(`${BASE}/cant-access`)
      expect(identityApi.getAccount).not.toHaveBeenCalled()

      const { response } = await postForm(`${BASE}/email-changed`)
      expect(response.headers.location).toBe(`${BASE}/cant-access`)
      expect(finishedSpy).not.toHaveBeenCalled()
    })

    it('starts again when the account has been deleted', async () => {
      const cookie = await changeEmailAddress()
      jest.mocked(identityApi.getAccount).mockResolvedValue(null)

      const page = await server.inject({
        method: 'GET',
        url: `${BASE}/email-changed`,
        headers: { cookie }
      })

      expect(page.headers.location).toBe(`${BASE}/cant-access`)
    })

    it('does not sign the user in to another interaction', async () => {
      const cookie = await changeEmailAddress()
      const crumb = await getPageCrumb(cookie)
      const other = '/interaction/uid-2/recover'

      jest
        .spyOn(server.app.oidcProvider, 'interactionDetails')
        .mockResolvedValue(
          /** @type {never} */ ({
            uid: 'uid-2',
            prompt: { name: 'login' },
            params: {},
            session: undefined
          })
        )

      const page = await server.inject({
        method: 'GET',
        url: `${other}/email-changed`,
        headers: { cookie }
      })
      expect(page.headers.location).toBe(`${other}/cant-access`)

      const response = await returnToForm(cookie, crumb, other)
      expect(response.headers.location).toBe(`${other}/cant-access`)
      expect(finishedSpy).not.toHaveBeenCalled()
    })
  })

  describe('expired email code', () => {
    it('offers a new code with a form', async () => {
      givenRecords({ phone: verifiedPhone, email: { consumed: true } })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email/expired`
      })

      expect(
        container.getByText(`The security code was sent to: ${NEW_EMAIL}`)
      ).toBeInTheDocument()
      const button = container.getByRole('button', {
        name: 'Send a new security code'
      })
      expect(button.closest('form')).toHaveAttribute(
        'action',
        `${BASE}/check-new-email/resend`
      )
    })

    it('starts again when no code was sent', async () => {
      const { response } = await renderResponse(server, {
        method: 'GET',
        url: `${BASE}/check-new-email/expired`
      })

      expect(response.headers.location).toBe(`${BASE}/cant-access`)
    })
  })

  describe('error messages in Welsh', () => {
    it.each([
      [
        'cant-access',
        { email: '', phone: '' },
        ['Rhowch gyfeiriad e-bost', 'Rhowch eich rhif ffôn symudol']
      ],
      [
        'cant-access',
        { email: 'not-an-email', phone: '01632 960001' },
        [
          'Rhowch gyfeiriad e-bost yn y fformat cywir, fel enw@example.com',
          'Rhowch rif ffôn symudol yn y fformat cywir'
        ]
      ],
      ['check-phone', { code: '' }, ['Rhowch y cod diogelwch 6 digid']],
      [
        'check-phone',
        { code: '12' },
        ['Rhowch y cod diogelwch gan ddefnyddio 6 digid yn unig']
      ],
      [
        'check-phone',
        { code: '123456' },
        [
          "Nid yw'r cod a roesoch yn gywir neu mae wedi dod i ben – rhowch gynnig arall arni neu gofynnwch am god newydd"
        ]
      ],
      ['new-email', { email: '' }, ['Rhowch eich cyfeiriad e-bost newydd']],
      [
        'new-email',
        { email: 'not-an-email' },
        ['Rhowch gyfeiriad e-bost yn y fformat cywir, fel enw@example.com']
      ],
      ['check-new-email', { code: '' }, ['Rhowch y cod diogelwch 6 digid']],
      [
        'check-new-email',
        { code: '12' },
        ['Rhowch y cod diogelwch gan ddefnyddio 6 digid yn unig']
      ]
    ])(
      'shows the %s errors for %p in Welsh',
      async (page, fields, messages) => {
        givenRecords({
          phone: page === 'check-new-email' ? verifiedPhone : unverifiedPhone,
          email: {}
        })
        jest
          .mocked(identityApi.checkRecoveryPhone)
          .mockResolvedValueOnce({ status: 'invalid-phone' })
        jest
          .mocked(identityApi.verifyRecoveryPhone)
          .mockResolvedValueOnce(
            'code' in fields && fields.code === '12'
              ? { status: 'invalid-code-format' }
              : { status: 'invalid' }
          )
        jest
          .mocked(identityApi.completeRecovery)
          .mockResolvedValueOnce({ status: 'invalid-code-format' })

        const { container } = await postForm(
          `${BASE}/${page}?language=cy`,
          fields
        )

        const summary = container.getByRole('alert')
        for (const message of messages) {
          expect(summary).toHaveTextContent(message)
        }
        expect(
          container.getByRole('link', { name: 'English' })
        ).toBeInTheDocument()
      }
    )
  })

  it('refuses a form post without the crumb', async () => {
    const { response } = await renderResponse(server, {
      method: 'POST',
      url: `${BASE}/cant-access`,
      payload: { email: 'citizen@example.com', phone: '07911 123456' }
    })

    expect(response.statusCode).toBe(403)
    expect(identityApi.startRecovery).not.toHaveBeenCalled()
  })
})

/**
 * @import { Server, ServerInjectResponse } from '@hapi/hapi'
 * @import { ServerResponse } from 'node:http'
 * @typedef {{ target: string, verified: boolean, consumed: boolean }} OtpRecord
 */
