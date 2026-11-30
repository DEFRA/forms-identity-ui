export const sessionNames = {
  codeResendSuccessNotification: /** @type {const} */ (
    'codeResendSuccessNotification'
  ),
  accountSuccessNotification: /** @type {const} */ (
    'accountSuccessNotification'
  ),
  changeEmailError: /** @type {const} */ ('changeEmailError'),
  validationFailure: {
    deleteAccountValidationFailure: /** @type {const} */ (
      'deleteAccountValidationFailure'
    )
  }
}

export const SESSION_KEY_BACK_LINK = 'session-back-link'
export const SESSION_KEY_CLIENT_ID = 'session-client-id'

/**
 * The phone number to fill in on the phone page, when the user chose to
 * create a new sign-in from the recovery no-match page. Held with the
 * interaction uid, so it is only used for that interaction.
 */
export const SESSION_KEY_REGISTRATION_PHONE = 'session-registration-phone'

/**
 * Where each recent sign-in interaction came from: the client's redirect URI
 * and state, by interaction uid. The provider deletes an interaction after
 * its lifetime, and this session lasts longer, so the user can be sent back
 * to the client to start a new sign-in.
 */
export const SESSION_KEY_INTERACTION_RETURNS = 'session-interaction-returns'
