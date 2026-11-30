/**
 * The authentication methods of a sign-in that went through account
 * recovery, as the `amr` claim of the ID token gives them (OpenID Connect
 * Core, section 2). `sms` and `otp` are registered values (RFC 8176): the
 * user entered a code sent to their phone and a code sent to their new
 * email address. `recovery` is agreed with the clients. It tells them that
 * the sign-in changed the email address of the account, so that they can
 * say so. The ID token is signed, so the user cannot add the claim.
 */
export const ACCOUNT_RECOVERY_AMR = ['sms', 'otp', 'recovery']
