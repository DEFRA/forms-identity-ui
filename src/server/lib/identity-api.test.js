import Boom from '@hapi/boom'

import { PURPOSE } from '~/src/server/common/constants/purposes.js'
import {
  delJson,
  getJson,
  patchJson,
  postJson
} from '~/src/server/common/helpers/fetch.js'
import { hashId } from '~/src/server/common/helpers/hash-id.js'
import {
  checkRecoveryPhone,
  completeRecovery,
  completeSignup,
  deleteAccount,
  getAccount,
  getOtpTarget,
  reportSignOut,
  requestOtpViaEmail,
  requestRecoveryEmail,
  resendRecoveryEmailCode,
  resendRecoveryPhoneCode,
  startRecovery,
  updateEmail,
  updatePhone,
  verifyOtp,
  verifyRecoveryPhone
} from '~/src/server/lib/identity-api.js'

jest.mock('~/src/server/common/helpers/fetch.js', () => ({
  ...jest.requireActual('~/src/server/common/helpers/fetch.js'),
  delJson: jest.fn(),
  getJson: jest.fn(),
  patchJson: jest.fn(),
  postJson: jest.fn()
}))

const API = 'http://localhost:3010'
const AUTH_HEADERS = { Authorization: 'Bearer token-1' }

/**
 * The payload a recorded POST carried
 * @param {number} index
 * @returns {Record<string, string>}
 */
function postPayload(index) {
  const [, options] =
    /** @type {[URL, { payload: Record<string, string> }]} */ (
      jest.mocked(postJson).mock.calls[index]
    )

  return options.payload
}

describe('identity-api client', () => {
  it('requestOtpViaEmail posts uid and email', async () => {
    jest
      .mocked(postJson)
      .mockResolvedValue(
        /** @type {never} */ ({ body: { status: 'otp-issued' } })
      )

    await requestOtpViaEmail(
      {
        uid: 'uid-1',
        email: 'a@b.com',
        purpose: PURPOSE.SIGNIN_VERIFY_EMAIL,
        language: 'en-GB'
      },
      'token-1'
    )

    const [url, options] =
      /** @type {[URL, { payload: object, headers: object }]} */ (
        jest.mocked(postJson).mock.calls[0]
      )
    expect(url.href).toBe(`${API}/otp/request`)
    expect(options.headers).toEqual(AUTH_HEADERS)
    expect(options.payload).toEqual({
      uid: hashId('uid-1'),
      target: 'a@b.com',
      transport: 'EMAIL',
      purpose: 'SIGNIN_VERIFY_EMAIL',
      language: 'en-GB'
    })
  })

  it('requestOtp returns the verdict body', async () => {
    const lockedOut = {
      status: 'locked-out',
      lockedUntil: '2026-09-21T12:00:00.000Z'
    }
    jest
      .mocked(postJson)
      .mockResolvedValue(/** @type {never} */ ({ body: lockedOut }))

    await expect(
      requestOtpViaEmail(
        {
          uid: 'uid-1',
          email: 'a@b.com',
          purpose: PURPOSE.SIGNIN_VERIFY_EMAIL,
          language: 'en-GB'
        },
        'token-1'
      )
    ).resolves.toEqual(lockedOut)
  })

  it('verifyOtp returns the verdict body', async () => {
    jest
      .mocked(postJson)
      .mockResolvedValue(
        /** @type {never} */ ({ body: { status: 'phone-required' } })
      )

    await expect(
      verifyOtp({ uid: 'uid-1', code: '123456' }, 'token-1')
    ).resolves.toEqual({
      status: 'phone-required'
    })
    expect(jest.mocked(postJson).mock.calls[0][0].href).toBe(
      `${API}/otp/verify`
    )
    expect(postPayload(0)).toEqual({
      uid: hashId('uid-1'),
      code: '123456',
      purpose: 'SIGNIN_VERIFY_EMAIL'
    })
  })

  it('completeSignup returns the verdict body', async () => {
    jest.mocked(postJson).mockResolvedValue(
      /** @type {never} */ ({
        body: { status: 'signed-in', accountId: 'acc-1' }
      })
    )

    await expect(
      completeSignup({ uid: 'uid-1', phone: '07911 123456' }, 'token-1')
    ).resolves.toEqual({ status: 'signed-in', accountId: 'acc-1' })
    expect(jest.mocked(postJson).mock.calls[0][0].href).toBe(`${API}/accounts`)
    expect(postPayload(0)).toEqual({
      uid: hashId('uid-1'),
      phone: '07911 123456'
    })
  })

  it('completeSignup turns a 400 from the API into the invalid-phone verdict', async () => {
    jest
      .mocked(postJson)
      .mockRejectedValue(
        Boom.badRequest('"phone" must be a mobile phone number')
      )

    await expect(
      completeSignup({ uid: 'uid-1', phone: 'not a number' }, 'token-1')
    ).resolves.toEqual({ status: 'invalid-phone' })
  })

  it('completeSignup passes other API failures on', async () => {
    jest.mocked(postJson).mockRejectedValue(Boom.badGateway())

    await expect(
      completeSignup({ uid: 'uid-1', phone: '07911 123456' }, 'token-1')
    ).rejects.toMatchObject({ output: { statusCode: 502 } })
  })

  it('updateEmail sends the language of the email to the previous address', async () => {
    jest
      .mocked(patchJson)
      .mockResolvedValue(/** @type {never} */ ({ body: { status: 'valid' } }))

    expect(
      await updateEmail(
        { uid: 'uid-1', accountId: 'account-1', language: 'cy' },
        'token-1'
      )
    ).toEqual({ status: 'valid' })

    const [url, options] =
      /** @type {[URL, { payload: object, headers: object }]} */ (
        jest.mocked(patchJson).mock.calls[0]
      )
    expect(url.href).toBe(`${API}/accounts/${hashId('uid-1')}/account-1/email`)
    expect(options.payload).toEqual({ language: 'cy' })
  })

  it('updatePhone turns a 400 from the API into the invalid-phone verdict', async () => {
    jest
      .mocked(patchJson)
      .mockRejectedValue(Boom.badRequest('"phone" must be a telephone number'))

    await expect(
      updatePhone(
        { uid: 'uid-1', accountId: 'account-1', phone: 'not a number' },
        'token-1'
      )
    ).resolves.toEqual({ status: 'invalid-phone' })
  })

  it('updatePhone passes other API failures on', async () => {
    jest.mocked(patchJson).mockRejectedValue(Boom.badGateway())

    await expect(
      updatePhone(
        { uid: 'uid-1', accountId: 'account-1', phone: '07911 123456' },
        'token-1'
      )
    ).rejects.toMatchObject({ output: { statusCode: 502 } })
  })

  it('keys the OTP record the same way at all four call sites', async () => {
    jest.mocked(postJson).mockResolvedValue(/** @type {never} */ ({ body: {} }))
    jest
      .mocked(getJson)
      .mockResolvedValue(/** @type {never} */ ({ body: { email: 'a@b.com' } }))

    await requestOtpViaEmail(
      {
        uid: 'uid-1',
        email: 'a@b.com',
        purpose: 'SIGNIN_VERIFY_EMAIL',
        language: 'en-GB'
      },
      'token-1'
    )
    await verifyOtp({ uid: 'uid-1', code: '123456' }, 'token-1')
    await completeSignup({ uid: 'uid-1', phone: '07911 123456' }, 'token-1')
    await getOtpTarget('uid-1', 'token-1')

    // one plaintext uid among them would make the API's {uid, purpose}
    // lookup miss, which surfaces as a 404 rather than an error
    const sent = [
      postPayload(0).uid,
      postPayload(1).uid,
      postPayload(2).uid,
      jest.mocked(getJson).mock.calls[0][0].pathname.split('/')[2]
    ]
    expect(sent).toEqual(Array(4).fill(hashId('uid-1')))
  })

  it.each([
    [
      'startRecovery',
      () =>
        startRecovery(
          {
            uid: 'uid-1',
            email: 'a@b.com',
            phone: '07911 123456',
            language: 'en-GB',
            serviceName: 'Apply for a licence'
          },
          'token-1'
        ),
      '/recovery/start',
      {
        email: 'a@b.com',
        phone: '07911 123456',
        language: 'en-GB',
        serviceName: 'Apply for a licence'
      }
    ],
    [
      'resendRecoveryPhoneCode',
      () =>
        resendRecoveryPhoneCode({ uid: 'uid-1', language: 'cy' }, 'token-1'),
      '/recovery/phone/resend',
      { language: 'cy' }
    ],
    [
      'verifyRecoveryPhone',
      () => verifyRecoveryPhone({ uid: 'uid-1', code: '123456' }, 'token-1'),
      '/recovery/phone/verify',
      { code: '123456' }
    ],
    [
      'requestRecoveryEmail',
      () =>
        requestRecoveryEmail(
          { uid: 'uid-1', email: 'new@b.com', language: 'en-GB' },
          'token-1'
        ),
      '/recovery/email',
      { email: 'new@b.com', language: 'en-GB' }
    ],
    [
      'resendRecoveryEmailCode',
      () =>
        resendRecoveryEmailCode({ uid: 'uid-1', language: 'en-GB' }, 'token-1'),
      '/recovery/email/resend',
      { language: 'en-GB' }
    ],
    [
      'completeRecovery',
      () =>
        completeRecovery(
          { uid: 'uid-1', code: '123456', language: 'cy' },
          'token-1'
        ),
      '/recovery/complete',
      { code: '123456', language: 'cy' }
    ]
  ])(
    '%s posts the hashed uid with the caller credential',
    async (_name, call, path, fields) => {
      jest
        .mocked(postJson)
        .mockResolvedValue(
          /** @type {never} */ ({ body: { status: 'otp-issued' } })
        )

      expect(await call()).toEqual({ status: 'otp-issued' })

      const [url, options] =
        /** @type {[URL, { payload: object, headers: object }]} */ (
          jest.mocked(postJson).mock.calls[0]
        )
      expect(url.href).toBe(`${API}${path}`)
      expect(options.headers).toEqual(AUTH_HEADERS)
      expect(options.payload).toEqual({ uid: hashId('uid-1'), ...fields })
    }
  )

  it('checkRecoveryPhone posts only the phone number with the caller credential', async () => {
    jest
      .mocked(postJson)
      .mockResolvedValue(
        /** @type {never} */ ({ body: { status: 'invalid-phone' } })
      )

    expect(
      await checkRecoveryPhone({ phone: '01632 960001' }, 'token-1')
    ).toEqual({ status: 'invalid-phone' })

    const [url, options] =
      /** @type {[URL, { payload: object, headers: object }]} */ (
        jest.mocked(postJson).mock.calls[0]
      )
    expect(url.href).toBe(`${API}/recovery/phone/check`)
    expect(options.headers).toEqual(AUTH_HEADERS)
    expect(options.payload).toEqual({ phone: '01632 960001' })
  })

  it('every call carries the caller credential', async () => {
    jest.mocked(postJson).mockResolvedValue(/** @type {never} */ ({ body: {} }))
    jest
      .mocked(getJson)
      .mockResolvedValue(
        /** @type {never} */ ({ body: { email: 'a@b.com', id: 'acc-1' } })
      )

    await requestOtpViaEmail(
      {
        uid: 'uid-1',
        email: 'a@b.com',
        purpose: 'SIGNIN_VERIFY_EMAIL',
        language: 'en-GB'
      },
      'token-1'
    )
    await verifyOtp({ uid: 'uid-1', code: '123456' }, 'token-1')
    await completeSignup({ uid: 'uid-1', phone: '07911 123456' }, 'token-1')
    await getOtpTarget('uid-1', 'token-1')
    await getAccount('acc-1', 'token-1')

    const calls = [
      ...jest.mocked(postJson).mock.calls,
      ...jest.mocked(getJson).mock.calls
    ]
    const headers = calls.map(
      ([, options]) => /** @type {{ headers?: object }} */ (options).headers
    )
    expect(headers).toEqual(Array(5).fill(AUTH_HEADERS))
  })

  it('getAccount returns the account, and null on 404', async () => {
    jest.mocked(getJson).mockResolvedValue(
      /** @type {never} */ ({
        body: { id: 'acc-1', email: 'a@b.com' }
      })
    )
    await expect(getAccount('acc-1', 'token-1')).resolves.toEqual({
      id: 'acc-1',
      email: 'a@b.com'
    })

    const notFound = Boom.notFound()
    jest.mocked(getJson).mockRejectedValue(notFound)
    await expect(getAccount('gone', 'token-1')).resolves.toBeNull()
  })

  it('getAccount rethrows non-404 errors', async () => {
    jest.mocked(getJson).mockRejectedValue(new Error('boom'))
    await expect(getAccount('acc-1', 'token-1')).rejects.toThrow('boom')
  })

  it('getOtpTarget returns the email, and null on 404', async () => {
    jest
      .mocked(getJson)
      .mockResolvedValue(/** @type {never} */ ({ body: { target: 'a@b.com' } }))
    await expect(getOtpTarget('uid-1', 'token-1')).resolves.toBe('a@b.com')
    expect(jest.mocked(getJson).mock.calls[0][0].href).toBe(
      `${API}/otp/${hashId('uid-1')}/SIGNIN_VERIFY_EMAIL`
    )
    expect(jest.mocked(getJson).mock.calls[0][0].href).not.toContain('uid-1')

    const notFound = Boom.notFound()
    jest.mocked(getJson).mockRejectedValue(notFound)
    await expect(getOtpTarget('uid-none', 'token-1')).resolves.toBeNull()
  })

  it('deleteAccount returns the account or 404', async () => {
    const accountId = 'acc-1'
    const result = {
      ok: true,
      message: `Account ${accountId} deleted successfully`
    }

    jest.mocked(delJson).mockResolvedValue(
      /** @type {never} */ ({
        body: result
      })
    )

    await expect(
      deleteAccount({ uid: 'uid-1', accountId }, 'token-1')
    ).resolves.toEqual(result)

    const notFound = Boom.notFound()
    jest.mocked(delJson).mockRejectedValue(notFound)
    await expect(
      deleteAccount({ uid: 'uid-1', accountId }, 'token-1')
    ).rejects.toBe(notFound)
  })

  it('reportSignOut posts the sign-out for the account', async () => {
    jest.mocked(postJson).mockResolvedValue(/** @type {never} */ ({}))

    await reportSignOut('acc/1', 'token-1')

    const [url, options] = jest.mocked(postJson).mock.calls.at(-1) ?? []
    expect(String(url)).toBe(`${API}/accounts/acc%2F1/sign-out`)
    expect(options).toEqual({ headers: { Authorization: 'Bearer token-1' } })
  })
})
