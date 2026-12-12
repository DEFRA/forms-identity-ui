import Joi from 'joi'

import { CY, EN_GB } from '~/src/server/constants.js'

/**
 * A required, well-formed email address
 */
export const emailSchema = Joi.string().email().required()

export const uidParams = Joi.object({ uid: Joi.string().required() })
export const languageSchema = Joi.string().valid(EN_GB, CY).optional()
export const querySchema = Joi.object()
  .keys({ language: languageSchema })
  .unknown(true)

/**
 * Each form posts exactly one field plus the crumb. A duplicated key makes
 * hapi parse the field as an array, so its type is pinned at the boundary —
 * the handlers and the signin service only ever see a string or nothing.
 * @param {string} field
 */
export function formPayload(field) {
  return Joi.object({
    crumb: Joi.string().optional(),
    [field]: Joi.string().allow('').optional()
  })
}
