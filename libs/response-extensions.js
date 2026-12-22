'use strict'

const { forEachObject, toHttpStatusCode, errorStatusCode, toError } = require('./utils')

const CONTENT_TYPE_HEADER = 'content-type'
const TYPE_JSON = 'application/json; charset=utf-8'
const TYPE_PLAIN = 'text/plain; charset=utf-8'
const TYPE_OCTET = 'application/octet-stream'

const NOOP = () => { }

//
// Headers that MUST NOT be set via the res.send() headers parameter.
// These should only be managed by the framework or explicitly via res.setHeader().
//
const FORBIDDEN_HEADERS = new Set([
  'transfer-encoding',
  'content-length',
  'connection',
  'keep-alive',
  'host',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'set-cookie',
  'set-cookie2',
  'te',
  'trailer',
  'upgrade'
])

//
// Headers describing the body a failed handler meant to send. Left on an error
// response they corrupt it, e.g. a stale content-length makes the client read the
// next response on the connection as the rest of this one.
//
const BODY_HEADERS = ['content-length', 'content-encoding', 'content-range', 'etag', 'last-modified']

const dropBodyHeaders = (res) => {
  for (const name of BODY_HEADERS) {
    // removing an absent content-length would still disable Node.js automatic framing
    if (res.hasHeader(name)) res.removeHeader(name)
  }
}

const stringify = obj => {
  return JSON.stringify(obj)
}

const STATUS_TEXTS = require('http').STATUS_CODES

const beforeEnd = (res, contentType, statusCode) => {
  if (contentType) {
    res.setHeader(CONTENT_TYPE_HEADER, contentType)
  }
  res.statusCode = toHttpStatusCode(statusCode, res.statusCode)
}

const isProduction = () => process.env.NODE_ENV === 'production'

const parseErr = (options, error) => {
  const statusCode = errorStatusCode(error)

  if (!options.debugErrors || isProduction()) {
    return {
      statusCode,
      data: stringify({
        code: statusCode,
        message: STATUS_TEXTS[statusCode] || 'Internal Server Error'
      })
    }
  }

  return {
    statusCode,
    data: stringify({
      code: statusCode,
      message: error.message,
      data: error.data
    })
  }
}

const isStream = (data) => typeof data?.pipe === 'function'

// Releases a stream that will not be (fully) sent. Destroying a stream may emit
// 'error', which would be an uncaught exception without a listener. The request is
// never destroyed: that closes the socket, cutting off a response being written.
const discardStream = (stream, req) => {
  stream.on('error', NOOP)
  if (stream !== req) stream.destroy?.()
}

const isClosed = (res) => res.destroyed === true || res.stream?.destroyed === true

const sendStream = (options, req, res, stream, contentType, code, cb) => {
  let settled = false

  const fail = (err) => {
    if (settled) return
    settled = true

    stream.unpipe?.(res)
    if (!res.headersSent && !isClosed(res)) {
      dropBodyHeaders(res)
      res.removeHeader(CONTENT_TYPE_HEADER)
      try {
        const result = options.errorHandler(err, req, res)
        if (result && typeof result.then === 'function') {
          result.then(NOOP, handlerError => res.destroy(handlerError))
        }
      } catch (handlerError) {
        res.destroy(handlerError)
      }
    } else {
      res.destroy(err)
    }
    cb(err)
  }

  // The response is over: release the source, unless it was fully consumed
  const complete = () => {
    if (settled) return
    settled = true
    if (stream.readableEnded !== true) discardStream(stream, req)
    cb()
  }

  // NOTE: must be attached first and never removed, late errors would be uncaught exceptions
  stream.on('error', fail)

  try {
    beforeEnd(res, contentType, code)
  } catch (err) {
    discardStream(stream, req)
    throw err
  }

  if (isClosed(res)) return complete()
  // a consumed or destroyed source never ends the response
  if (stream.destroyed === true || stream.readableEnded === true) {
    return fail(stream.errored ?? new Error('Stream is not readable'))
  }

  stream.once('close', () => {
    if (stream.readableEnded === false) fail(new Error('Stream closed prematurely'))
  })
  res.once('finish', complete)
  res.once('close', complete)
  stream.pipe(res)
}

/**
 * The friendly 'res.send' method
 * No comments needed ;)
 */
const MAX_PROMISE_DEPTH = 3

module.exports.send = (options, req, res) => {
  const send = (data, code = res.statusCode, headers = null, cb = NOOP, _promiseDepth = 0) => {
    let contentType

    if (data instanceof Error) {
      const err = parseErr(options, data)
      dropBodyHeaders(res)
      contentType = TYPE_JSON
      code = err.statusCode
      data = err.data
    } else {
      if (headers && typeof headers === 'object') {
        forEachObject(headers, (value, key) => {
          // Block forbidden headers (hop-by-hop, security-sensitive)
          if (typeof key !== 'string' || FORBIDDEN_HEADERS.has(key.toLowerCase())) {
            return
          }
          try {
            res.setHeader(key.toLowerCase(), value)
          } catch (e) {
            // Silently skip invalid headers (e.g. CRLF in key or value)
          }
        })
      }

      // NOTE: only retrieve content-type after setting custom headers
      contentType = res.getHeader(CONTENT_TYPE_HEADER)

      if (data === undefined) {
        // keep an explicitly provided status code, e.g. res.send(undefined, 204)
        data = res.body
      } else if (typeof data === 'number' && toHttpStatusCode(data, 0) !== 0) {
        code = data
        data = res.body
      }

      if (data !== undefined && data !== null) {
        if (typeof data === 'string') {
          if (!contentType) contentType = TYPE_PLAIN
        } else if (typeof data === 'boolean' || typeof data === 'number') {
          if (!contentType) contentType = TYPE_JSON
          data = stringify(data)
        } else if (typeof data === 'object') {
          if (Buffer.isBuffer(data)) {
            if (!contentType) contentType = TYPE_OCTET
          } else if (isStream(data)) {
            // NOTE: we exceptionally handle the response termination for streams
            return sendStream(options, req, res, data, contentType || TYPE_OCTET, code, cb)
          } else if (typeof data.then === 'function') {
            if (_promiseDepth >= MAX_PROMISE_DEPTH) {
              data = stringify({ code: 500, message: 'Internal Server Error' })
              contentType = TYPE_JSON
              code = 500
            } else {
              const settle = (value) => {
                // the response was ended meanwhile, e.g. by a timeout middleware
                if (res.writableEnded) {
                  if (isStream(value)) discardStream(value, req)
                  return
                }
                return send(value, code, null, cb, _promiseDepth + 1)
              }

              return Promise.resolve(data)
                .then(settle)
                .catch(err => settle(toError(err)))
                .catch(err => {
                  // The error could not be sent either: the response already started, or
                  // e.g. `err.data` is not serializable with `debugErrors`. This promise is usually not
                  // awaited, so rejecting would take the process down.
                  if (!res.headersSent) send(new Error(err.message), 500, null, cb)
                })
            }
          } else {
            if (!contentType) contentType = TYPE_JSON
            data = stringify(data)
          }
        } else {
          // functions, symbols and bigints cannot be sent; res.end() would even treat
          // a function as its callback and silently send an empty response
          return send(new TypeError(`Unsupported res.send() payload type: ${typeof data}`), code, headers, cb, _promiseDepth)
        }
      }
    }

    beforeEnd(res, contentType, code)
    // passing a callback to res.end() registers a 'finish' listener, skip it when unused
    if (cb === NOOP) res.end(data)
    else res.end(data, cb)
  }

  return send
}
