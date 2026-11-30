/**
 * Whole sign-in journey against a stub forms-identity-api on loopback (see
 * test/helpers/round-trip.js).
 *
 * Two things are proved here that unit tests cannot. First, that the digest
 * is applied consistently: a mismatch between what one call site writes and
 * what another reads reads as absent, so the journey simply stops rather than
 * raising anything. Second, the acceptance criterion for this change — no
 * request path the stub saw carries a value the browser holds as a cookie or
 * the relying party receives in its callback.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { SignJWT, generateKeyPair } from 'jose'

import { ACCOUNT_RECOVERY_AMR } from '~/src/server/common/constants/authentication-methods.js'
import {
  CLIENT_ASSERTION_TYPE,
  CLIENT_SCOPE,
  ISSUER,
  KNOWN_CODE,
  PHONE,
  REDIRECT_URI,
  clientAssertion,
  useRoundTrip
} from '~/test/helpers/round-trip.js'

// The journey retrieves a caller token for every request the adapter and
// sign-in service make, so STS is stubbed here too — this test checks what
// the API traffic contains and what it must not leak, not STS connectivity,
// which service-token.test.js already covers.
const mockStsSend = jest.fn()

jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({
    send: mockStsSend,
    destroy: jest.fn(),
    // The token fetch reads the client credentials to get the STS session
    // expiry. This stub has no expiry, so the configured duration applies.
    config: { credentials: () => Promise.resolve({}) }
  })),
  GetWebIdentityTokenCommand: jest.fn((input) => ({ input }))
}))

const RESOURCE = 'urn:defra:forms:forms-submission-api'
const EMAIL = 'someone@example.com'

describe('sign-in round trip', () => {
  const roundTrip = useRoundTrip(mockStsSend)
  const {
    accounts,
    artifacts,
    browse,
    crumb,
    follow,
    jar,
    revocationRequest,
    seenAuthorizations,
    seenPaths,
    signInAndRedeem,
    tokenRequest
  } = roundTrip
  /** @type {(id: string) => string} */
  let hashId

  beforeAll(async () => {
    // The helper sets the config to the stub first, so import this here.
    ;({ hashId } = await import('~/src/server/common/helpers/hash-id.js'))
  })

  it('signs a user in end to end and leaks nothing into a request path', async () => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authorize = `/auth?${new URLSearchParams({
      client_id: 'runner',
      response_type: 'code',
      scope: 'openid email',
      redirect_uri: REDIRECT_URI,
      state: 'state-1',
      nonce: 'nonce-1',
      code_challenge: challenge,
      code_challenge_method: 'S256'
    }).toString()}`

    // the provider parks the request and sends the browser to the email page
    const start = await browse(authorize)
    expect(start.statusCode).toBe(303)

    const interaction = String(start.headers.location)
    const uid = interaction.split('/')[2]
    const response = await browse(interaction)
    expect(response.statusCode).toBe(302)
    expect(response.headers.location).toBe(`${interaction}/email`)

    const emailed = await browse(`${interaction}/email`, {
      ...crumb(),
      email: EMAIL
    })
    expect(emailed.headers.location).toBe(`${interaction}/code`)
    expect((await browse(`${interaction}/code`)).statusCode).toBe(200)

    // no account yet, so a correct code moves on to the phone step
    const coded = await browse(`${interaction}/code`, {
      ...crumb(),
      code: KNOWN_CODE
    })
    expect(coded.headers.location).toBe(`${interaction}/phone`)
    expect((await browse(`${interaction}/phone`)).statusCode).toBe(200)

    // completing the phone step finishes the interaction; the provider then
    // resumes, auto-grants consent and issues the code
    const finished = await follow(
      await browse(`${interaction}/phone`, { ...crumb(), phone: PHONE })
    )

    const callback = new URL(String(finished.headers.location))
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI)
    expect(callback.searchParams.get('state')).toBe('state-1')

    const authorizationCode = /** @type {string} */ (
      callback.searchParams.get('code')
    )
    expect(authorizationCode).toBeTruthy()
    expect(accounts.size).toBe(1)

    // The acceptance criterion: nothing the browser or the relying party
    // holds is recoverable from a path the API's proxies and logs recorded.
    // The interaction uid is here too — it is in the UI's own URLs, which is
    // a documented residual, but it must not reach the API in plaintext.
    const secrets = [
      ...[...jar.values()].map((cookie) => decodeURIComponent(cookie.value)),
      authorizationCode,
      uid
    ].filter((secret) => secret.length > 8)

    expect(secrets.length).toBeGreaterThan(2)
    for (const secret of secrets) {
      expect(seenPaths.join('\n')).not.toContain(secret)
    }

    // and the digest is what took its place — the journey only reaches here
    // if every key matched, because a digest on one side and a plaintext
    // value on the other reads as absent rather than as a failure
    const sessionCookie = /** @type {string} */ (jar.get('_session')?.value)
    expect(sessionCookie).toBeTruthy()
    expect(seenPaths.some((path) => path.includes(hashId(sessionCookie)))).toBe(
      true
    )
    expect(
      seenPaths.some((path) => path.includes(hashId(authorizationCode)))
    ).toBe(true)

    // The caller token passes through the real server, adapter and Wreck:
    // every request the stub saw carried it, so nothing along that path
    // drops or changes the header.
    expect(seenAuthorizations.length).toBeGreaterThan(0)
    for (const authorization of seenAuthorizations) {
      expect(authorization).toBe('Bearer stub-service-token')
    }
  })

  /**
   * @param {string} token
   * @param {number} index - 0 for the header, 1 for the payload
   */
  function decodeSegment(token, index) {
    return JSON.parse(
      Buffer.from(token.split('.')[index], 'base64url').toString()
    )
  }

  /**
   * The body of a refresh request, with a new client assertion
   * @param {string} refreshToken
   */
  async function refreshParams(refreshToken) {
    return {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await clientAssertion(),
      resource: RESOURCE
    }
  }

  it.each([
    [
      'at the authorization and token endpoints',
      'token-journey-both@example.com',
      { resource: RESOURCE }
    ],
    [
      'at the authorization endpoint only',
      'token-journey-authorization@example.com',
      {}
    ]
  ])(
    'issues a JWT access token for the API the client named %s',
    async (_where, email, tokenParams) => {
      const redeemed = await signInAndRedeem(email, {
        state: 'state-2',
        resource: RESOURCE,
        tokenParams
      })

      expect(redeemed.statusCode).toBe(200)

      const body = JSON.parse(redeemed.payload)
      const accessToken = String(body.access_token)

      // an opaque token is one segment, so this tells the two apart
      expect(accessToken.split('.')).toHaveLength(3)

      const signedIn = [...accounts.values()].find(
        (account) => account.email === email
      )
      expect(signedIn).toBeDefined()

      expect(decodeSegment(accessToken, 0)).toMatchObject({ alg: 'RS256' })
      expect(decodeSegment(accessToken, 1)).toMatchObject({
        iss: ISSUER,
        aud: RESOURCE,
        client_id: 'runner',
        sub: signedIn?.id
      })

      // A resource-bound token cannot reach userinfo, so the claims move to
      // the ID token and the client reads the email there
      expect(decodeSegment(String(body.id_token), 1)).toMatchObject({ email })

      // The pointer names the key that signs, and the other key is there
      // only to check tokens it signed before
      const signingKid = JSON.parse(
        String(process.env.OIDC_JWKS_KEY_20261026)
      ).kid
      expect(decodeSegment(accessToken, 0)).toMatchObject({ kid: signingKid })
      expect(decodeSegment(String(body.id_token), 0)).toMatchObject({
        kid: signingKid
      })

      // short-lived, with a refresh token to renew it
      expect(body.expires_in).toBe(300)
      expect(typeof body.refresh_token).toBe('string')
    }
  )

  it('refreshes the access token and keeps the same refresh token', async () => {
    const email = 'refresh-journey@example.com'
    const redeemed = await signInAndRedeem(email, {
      state: 'state-3',
      resource: RESOURCE,
      tokenParams: { resource: RESOURCE }
    })
    expect(redeemed.statusCode).toBe(200)

    const first = JSON.parse(redeemed.payload)
    const refreshToken = String(first.refresh_token)

    const refreshed = await tokenRequest(await refreshParams(refreshToken))
    expect(refreshed.statusCode).toBe(200)

    const second = JSON.parse(refreshed.payload)
    const accessToken = String(second.access_token)

    // a new JWT for the same API and citizen
    expect(accessToken).not.toBe(first.access_token)
    expect(accessToken.split('.')).toHaveLength(3)
    expect(decodeSegment(accessToken, 1)).toMatchObject({
      aud: RESOURCE,
      sub: decodeSegment(String(first.access_token), 1).sub
    })
    expect(second.expires_in).toBe(300)

    // the same refresh token, and a new ID token
    expect(second.refresh_token).toBe(refreshToken)
    // (the ID token can be byte-identical to the first when both are issued
    // in the same second, so only its subject is compared)
    expect(typeof second.id_token).toBe('string')
    expect(decodeSegment(String(second.id_token), 1)).toMatchObject({
      sub: decodeSegment(String(first.id_token), 1).sub
    })

    // the same refresh token keeps working
    const again = await tokenRequest(await refreshParams(refreshToken))
    expect(again.statusCode).toBe(200)
    expect(typeof JSON.parse(again.payload).access_token).toBe('string')
  })

  it('refreshes the access token after the provider session has ended', async () => {
    const redeemed = await signInAndRedeem(
      'refresh-after-session@example.com',
      {
        state: 'state-5',
        resource: RESOURCE,
        tokenParams: { resource: RESOURCE }
      }
    )
    expect(redeemed.statusCode).toBe(200)

    // The provider session ends before the refresh token does. The client
    // asked for `offline_access`, so the refresh token still works.
    for (const key of artifacts.keys()) {
      if (key.startsWith('session/')) {
        artifacts.delete(key)
      }
    }

    const refreshToken = String(JSON.parse(redeemed.payload).refresh_token)
    const refreshed = await tokenRequest(await refreshParams(refreshToken))
    expect(refreshed.statusCode).toBe(200)
    expect(typeof JSON.parse(refreshed.payload).access_token).toBe('string')
  })

  /**
   * Starts a new sign-in in the same browser, as the runner does after its
   * own session has ended, and redeems the code
   * @param {{ state: string, resource?: string }} options
   */
  async function signInAgain({ state, resource }) {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const start = await browse(
      `/auth?${new URLSearchParams({
        client_id: 'runner',
        response_type: 'code',
        scope: CLIENT_SCOPE,
        prompt: 'consent',
        redirect_uri: REDIRECT_URI,
        state,
        nonce: `nonce-${state}`,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...(resource && { resource })
      }).toString()}`
    )
    const finished = await follow(start)
    const callback = new URL(String(finished.headers.location))

    const redeemed = await tokenRequest({
      grant_type: 'authorization_code',
      code: String(callback.searchParams.get('code')),
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await clientAssertion(),
      ...(resource && { resource })
    })

    return { callback, redeemed }
  }

  it('signs a citizen straight back in on the provider session, with the consent prompt that offline_access needs', async () => {
    const first = await signInAndRedeem('single-sign-on@example.com', {
      state: 'state-7',
      resource: RESOURCE,
      tokenParams: { resource: RESOURCE }
    })
    expect(first.statusCode).toBe(200)

    const paths = seenPaths.length
    const { callback, redeemed } = await signInAgain({
      state: 'state-8',
      resource: RESOURCE
    })

    // The provider session answers the login, and consent is granted
    // without a page, so the citizen is not asked for a code again
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI)
    expect(callback.searchParams.get('state')).toBe('state-8')
    expect(seenPaths.slice(paths).some((path) => path.includes(' /otp'))).toBe(
      false
    )

    expect(redeemed.statusCode).toBe(200)
    expect(typeof JSON.parse(redeemed.payload).refresh_token).toBe('string')
  })

  it('ends both sign-ins on the provider session with one revocation', async () => {
    const first = await signInAndRedeem('one-grant@example.com', {
      state: 'state-9'
    })
    const { redeemed: second } = await signInAgain({ state: 'state-10' })

    const revoked = await revocationRequest(
      JSON.parse(second.payload).refresh_token,
      { token_type_hint: 'refresh_token' }
    )
    expect(revoked.statusCode).toBe(200)

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: JSON.parse(first.payload).refresh_token,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await clientAssertion()
    })
    expect(refreshed.statusCode).toBe(400)
    expect(JSON.parse(refreshed.payload)).toMatchObject({
      error: 'invalid_grant'
    })
  })

  it('issues no refresh token to a sign-in without offline_access', async () => {
    const redeemed = await signInAndRedeem('no-offline-access@example.com', {
      state: 'state-6',
      scope: 'openid email',
      resource: RESOURCE,
      tokenParams: { resource: RESOURCE }
    })
    expect(redeemed.statusCode).toBe(200)

    const body = JSON.parse(redeemed.payload)
    expect(typeof body.access_token).toBe('string')
    expect(body.refresh_token).toBeUndefined()
  })

  it('refuses a refresh without a valid client assertion', async () => {
    const redeemed = await signInAndRedeem('refresh-client-auth@example.com', {
      state: 'state-4',
      resource: RESOURCE,
      tokenParams: { resource: RESOURCE }
    })
    expect(redeemed.statusCode).toBe(200)

    const refreshToken = String(JSON.parse(redeemed.payload).refresh_token)

    // no assertion at all
    const unauthenticated = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      resource: RESOURCE
    })
    expect(unauthenticated.statusCode).toBe(401)
    expect(JSON.parse(unauthenticated.payload)).toMatchObject({
      error: 'invalid_client'
    })

    // an assertion signed with a key the provider does not hold for runner,
    // even under the registered key id
    const [registered] = JSON.parse(
      String(process.env.OIDC_RUNNER_PRIVATE_JWKS)
    ).keys
    const { privateKey } = await generateKeyPair('RS256')
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: registered.kid })
      .setIssuer('runner')
      .setSubject('runner')
      .setAudience(ISSUER)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(privateKey)

    const wrongKey = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: forged,
      resource: RESOURCE
    })
    expect(wrongKey.statusCode).toBe(401)
    expect(JSON.parse(wrongKey.payload)).toMatchObject({
      error: 'invalid_client'
    })

    // neither attempt used up the token: the real client can still refresh
    const genuine = await tokenRequest(await refreshParams(refreshToken))
    expect(genuine.statusCode).toBe(200)
  })

  describe('a sign in that has expired', () => {
    /**
     * Starts a sign in with a pushed authorization request, as the runner
     * does, and opens the "I can't access my email" page
     * @returns {Promise<{ interaction: string, uid: string }>}
     */
    async function startPushedSignIn() {
      jar.clear()

      const challenge = createHash('sha256')
        .update(randomBytes(32).toString('base64url'))
        .digest('base64url')

      const pushed = await browse('/request', {
        client_id: 'runner',
        response_type: 'code',
        scope: CLIENT_SCOPE,
        prompt: 'login consent',
        redirect_uri: REDIRECT_URI,
        state: 'state-expired',
        nonce: 'nonce-expired',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: await clientAssertion()
      })
      expect(pushed.statusCode).toBe(201)

      const requestUri = String(JSON.parse(pushed.payload).request_uri)
      const start = await browse(
        `/auth?${new URLSearchParams({ client_id: 'runner', request_uri: requestUri }).toString()}`
      )
      expect(start.statusCode).toBe(303)

      const interaction = String(start.headers.location)
      expect((await browse(interaction)).statusCode).toBe(302)
      expect(
        (await browse(`${interaction}/recover/cant-access`)).statusCode
      ).toBe(200)

      return { interaction, uid: interaction.split('/')[2] }
    }

    /**
     * Deletes the interaction, as the provider does at the end of its
     * lifetime
     * @param {string} uid
     */
    function expire(uid) {
      expect(artifacts.delete(`interaction/${hashId(uid)}`)).toBe(true)
    }

    it('sends the user back to the client, which can start a new sign in', async () => {
      const { interaction, uid } = await startPushedSignIn()
      expire(uid)

      const expired = await browse(`${interaction}/recover/cant-access`)

      expect(expired.statusCode).toBe(302)
      const callback = new URL(String(expired.headers.location))
      expect(callback.origin + callback.pathname).toBe(REDIRECT_URI)
      expect(callback.searchParams.get('error')).toBe('login_required')
      expect(callback.searchParams.get('state')).toBe('state-expired')
      expect(callback.searchParams.get('iss')).toBe(ISSUER)

      // sent back once: the client has started a new sign in by then
      expect((await browse(`${interaction}/email`)).statusCode).toBe(410)
    })

    it('shows the timed-out page for a page of a sign in that finished', async () => {
      const { interaction } = await startPushedSignIn()

      await browse(`${interaction}/email`, { ...crumb(), email: EMAIL })
      await browse(`${interaction}/code`, { ...crumb(), code: KNOWN_CODE })
      const finished = await follow(
        await browse(`${interaction}/phone`, { ...crumb(), phone: PHONE })
      )
      expect(
        new URL(String(finished.headers.location)).searchParams.get('code')
      ).toBeTruthy()

      expect((await browse(`${interaction}/code`)).statusCode).toBe(410)
    })
  })

  describe('a sign in through account recovery', () => {
    /**
     * Signs in again on the provider session the browser holds, as the
     * client does: it always asks for a new login
     * @param {string} email
     */
    async function signInOnTheSameSession(email) {
      const verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256')
        .update(verifier)
        .digest('base64url')

      const start = await browse(
        `/auth?${new URLSearchParams({
          client_id: 'runner',
          response_type: 'code',
          scope: CLIENT_SCOPE,
          prompt: 'login consent',
          redirect_uri: REDIRECT_URI,
          state: 'state-after-recovery',
          nonce: 'nonce-after-recovery',
          code_challenge: challenge,
          code_challenge_method: 'S256'
        }).toString()}`
      )
      const interaction = String(start.headers.location)

      await browse(interaction)
      await browse(`${interaction}/email`, { ...crumb(), email })
      await browse(`${interaction}/code`)
      const finished = await follow(
        await browse(`${interaction}/code`, { ...crumb(), code: KNOWN_CODE })
      )
      const callback = new URL(String(finished.headers.location))

      return tokenRequest({
        grant_type: 'authorization_code',
        code: String(callback.searchParams.get('code')),
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: await clientAssertion()
      })
    }

    it('tells the client in the ID token, and only for that sign in', async () => {
      // The stub API has no recovery endpoints, so the login result is
      // given the amr that the recovery pages pass to finishLogin (see
      // recovery.test.js). This proves that the provider puts it in the ID
      // token, past the consent step that follows the login.
      const provider = roundTrip.server.app.oidcProvider
      const interactionFinished = provider.interactionFinished.bind(provider)
      const finishedSpy = jest
        .spyOn(provider, 'interactionFinished')
        .mockImplementationOnce((req, res, result, options) => {
          // the first interaction to finish is the login
          if (!result.login) {
            throw new Error('Expected the login to finish first')
          }

          return interactionFinished(
            req,
            res,
            { login: { ...result.login, amr: ACCOUNT_RECOVERY_AMR } },
            options
          )
        })

      try {
        const recovered = await signInAndRedeem('recovered@example.com', {
          state: 'state-recovery',
          resource: RESOURCE,
          tokenParams: { resource: RESOURCE }
        })
        expect(recovered.statusCode).toBe(200)
        expect(
          decodeSegment(String(JSON.parse(recovered.payload).id_token), 1)
        ).toMatchObject({
          email: 'recovered@example.com',
          amr: ACCOUNT_RECOVERY_AMR
        })
      } finally {
        finishedSpy.mockRestore()
      }

      // An ordinary sign-in on the same provider session replaces the amr
      const next = await signInOnTheSameSession('recovered@example.com')
      expect(next.statusCode).toBe(200)
      expect(
        decodeSegment(String(JSON.parse(next.payload).id_token), 1)
      ).not.toHaveProperty('amr')
    })
  })

  describe('a sign in when the client provides the identity', () => {
    /**
     * Starts a sign in with the user's ID token in `id_token_hint` and no
     * provider session. The client does this when the provider session has
     * ended but the client session has not.
     * @param {string} idToken
     * @returns {Promise<string>} the interaction path
     */
    async function startSignInWithIdentity(idToken) {
      jar.clear()

      const challenge = createHash('sha256')
        .update(randomBytes(32).toString('base64url'))
        .digest('base64url')

      const start = await browse(
        `/auth?${new URLSearchParams({
          client_id: 'runner',
          response_type: 'code',
          scope: CLIENT_SCOPE,
          prompt: 'login consent',
          redirect_uri: REDIRECT_URI,
          state: 'state-identity',
          nonce: 'nonce-identity',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          id_token_hint: idToken
        }).toString()}`
      )
      expect(start.statusCode).toBe(303)

      return String(start.headers.location)
    }

    /**
     * @param {string} email
     * @returns {Promise<string>} the ID token from the first sign in
     */
    async function idTokenFor(email) {
      const redeemed = await signInAndRedeem(email, { state: 'state-first' })
      return String(JSON.parse(redeemed.payload).id_token)
    }

    it('asks only for a new security code, then signs the user in', async () => {
      const interaction = await startSignInWithIdentity(
        await idTokenFor('identity-journey@example.com')
      )

      const start = await browse(interaction)
      expect(start.headers.location).toBe(`${interaction}/sign-in-again`)
      expect((await browse(`${interaction}/sign-in-again`)).statusCode).toBe(
        200
      )

      const sent = await browse(`${interaction}/sign-in-again`, crumb())
      expect(sent.headers.location).toBe(`${interaction}/code`)
      expect((await browse(`${interaction}/code`)).statusCode).toBe(200)

      // the account exists, so a correct code signs the user in, with no
      // phone step
      const finished = await follow(
        await browse(`${interaction}/code`, { ...crumb(), code: KNOWN_CODE })
      )

      const callback = new URL(String(finished.headers.location))
      expect(callback.origin + callback.pathname).toBe(REDIRECT_URI)
      expect(callback.searchParams.get('code')).toBeTruthy()
    })

    it('sends the code to the email address the user has now', async () => {
      const idToken = await idTokenFor('before-change@example.com')
      const account = [...accounts.values()].find(
        ({ email }) => email === 'before-change@example.com'
      )
      if (account) {
        account.email = 'after-change@example.com'
      }

      const interaction = await startSignInWithIdentity(idToken)
      await browse(`${interaction}/sign-in-again`)
      await browse(`${interaction}/sign-in-again`, crumb())
      await browse(`${interaction}/code`)

      // the code request went to the new address, because only that one
      // finds the account when the code is checked
      const finished = await follow(
        await browse(`${interaction}/code`, { ...crumb(), code: KNOWN_CODE })
      )
      expect(String(finished.headers.location)).toContain(REDIRECT_URI)
    })

    it('lets the user sign in with a different email address', async () => {
      const interaction = await startSignInWithIdentity(
        await idTokenFor('first-account@example.com')
      )

      await browse(`${interaction}/email`)
      await browse(`${interaction}/email`, {
        ...crumb(),
        email: 'second-account@example.com'
      })
      await browse(`${interaction}/code`)
      await browse(`${interaction}/code`, { ...crumb(), code: KNOWN_CODE })
      await browse(`${interaction}/phone`)

      // the provider accepts the other account, as it does when the client
      // provides no identity
      const finished = await follow(
        await browse(`${interaction}/phone`, { ...crumb(), phone: PHONE })
      )
      expect(String(finished.headers.location)).toContain(REDIRECT_URI)
    })
  })
})
