/**
 * Gets the last 4 digits of a phone number, for display on the pages that
 * say where a code was sent
 * @param {string} phone
 * @returns {string}
 */
export function getPhoneEndDigits(phone) {
  return phone.substring(phone.length - 4)
}
