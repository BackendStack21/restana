'use strict'

/**
 * Coerces a value into a valid HTTP status code.
 * Returns the fallback when the value is not an integer in the 100-999 range,
 * preventing `RangeError: Invalid status code` crashes on res.statusCode.
 *
 * @param {*} code
 * @param {number} [fallback=500]
 * @returns {number}
 */
module.exports.toHttpStatusCode = (code, fallback = 500) => {
  return Number.isInteger(code) && code >= 100 && code <= 999 ? code : fallback
}

/**
 * Resolves the HTTP status code of an error, using the first valid value of
 * `err.status`, `err.code` or `err.statusCode`. Non-numeric values such as
 * Node.js system error codes (e.g. 'ENOENT') are skipped instead of masking a
 * valid status code defined on another property. Only 4xx and 5xx codes are valid:
 * anything else would report a failure as a success, a redirect or an interim
 * response, e.g. when a database driver sets its own numeric `err.code`.
 *
 * @param {*} err
 * @returns {number}
 */
module.exports.errorStatusCode = (err) => {
  if (err) {
    for (const code of [err.status, err.code, err.statusCode]) {
      if (Number.isInteger(code) && code >= 400 && code <= 599) return code
    }
  }
  return 500
}

/**
 * Wraps thrown or rejected values that are not `Error` instances, so they are
 * always handled as failures and never sent to the client as a regular payload.
 *
 * @param {*} err
 * @returns {Error}
 */
module.exports.toError = (err) => {
  if (err instanceof Error) return err

  return Object.assign(new Error('Non-error value thrown'), {
    status: module.exports.errorStatusCode(err),
    data: err
  })
}

module.exports.forEachObject = (obj, cb) => {
  const keys = Object.keys(obj)
  const length = keys.length

  for (let i = 0; i < length; i++) {
    cb(obj[keys[i]], keys[i])
  }
}

/**
 * Creates an isolated configuration snapshot. Plain objects and arrays are
 * recursively cloned and frozen; common mutable built-ins are cloned so
 * mutations to the snapshot cannot affect the live configuration.
 *
 * The original object is never mutated — safe to call on user-provided config.
 *
 * @param {Object} obj
 * @returns {Object} Deep-cloned, deeply frozen copy
 */
module.exports.deepFreezeObject = (value, seen = new WeakMap()) => {
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return seen.get(value)

  if (Buffer.isBuffer(value)) return Buffer.from(value)
  if (value instanceof Date) return Object.freeze(new Date(value))
  if (value instanceof RegExp) return Object.freeze(new RegExp(value.source, value.flags))

  if (Array.isArray(value)) {
    const clone = []
    seen.set(value, clone)
    for (const item of value) clone.push(module.exports.deepFreezeObject(item, seen))
    return Object.freeze(clone)
  }

  if (value.constructor !== Object) return value

  const clone = {}
  seen.set(value, clone)
  for (const key of Object.keys(value)) {
    clone[key] = module.exports.deepFreezeObject(value[key], seen)
  }
  return Object.freeze(clone)
}
