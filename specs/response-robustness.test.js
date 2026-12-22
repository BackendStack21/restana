'use strict'

const { describe, it } = require('node:test')
const { once } = require('events')
const expect = require('chai').expect
const http = require('http')
const http2 = require('http2')
const net = require('net')
const request = require('supertest')
const { Readable } = require('stream')
const restana = require('../index')
const { errorStatusCode } = require('../libs/utils')

const MASKED = { code: 500, message: 'Internal Server Error' }

// never ends on its own
const endless = () => new Readable({ read () { this.push(Buffer.alloc(16 * 1024)) } })
const silent = () => new Readable({ read () {} })
// events.once() would reject on 'error'
const closed = (stream) => new Promise(resolve => {
  if (stream.closed) resolve()
  else stream.once('close', resolve)
})

// Runs `scenario(port)` against a service, failing on any process-level error
const withService = async (setup, scenario, options) => {
  const failures = []
  const onFailure = err => failures.push(err)
  process.on('uncaughtException', onFailure)
  process.on('unhandledRejection', onFailure)

  const service = restana(options)
  setup(service)
  const server = await service.start(0, '127.0.0.1')
  try {
    await scenario(server.address().port, server)
    // unhandled rejections are reported after the microtask queue drains
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    server.closeAllConnections?.()
    await service.close()
    process.off('uncaughtException', onFailure)
    process.off('unhandledRejection', onFailure)
  }
  expect(failures).to.deep.equal([])
}

describe('Response robustness', () => {
  describe('stream sources', () => {
    it('destroys the source when the client disconnects', async () => {
      const source = endless()
      let callbacks = 0
      await withService(
        service => service.get('/', (req, res) => { res.send(source, 200, null, () => callbacks++) }),
        async port => {
          const req = http.get({ host: '127.0.0.1', port })
          const [res] = await once(req, 'response')
          res.on('error', () => {})
          res.destroy()
          await closed(source)
        }
      )
      expect(source.destroyed).to.equal(true)
      expect(callbacks).to.equal(1)
    })

    it('destroys the source when an HTTP/2 client disconnects', async () => {
      const source = endless()
      await withService(
        service => service.get('/', (req, res) => { res.send(source) }),
        async port => {
          const client = http2.connect(`http://127.0.0.1:${port}`)
          const req = client.request({ ':path': '/' })
          req.on('error', () => {})
          await once(req, 'response')
          req.close(http2.constants.NGHTTP2_CANCEL)
          await closed(source)
          client.destroy()
        },
        { server: http2.createServer() }
      )
      expect(source.destroyed).to.equal(true)
    })

    for (const [protocol, options] of [['HTTP/1.1', () => ({})], ['HTTP/2', () => ({ server: http2.createServer() })]]) {
      it(`destroys the source when the ${protocol} client left before it was sent`, async () => {
        // destroying a source can emit 'error', which must not be uncaught
        const source = new Readable({
          read () {},
          destroy (err, cb) { cb(err || new Error('failed while closing')) }
        })
        let callbacks = 0
        let client
        await withService(
          service => service.get('/', async (req, res) => {
            const gone = once(res, 'close')
            service.events.emit('handling')
            await gone
            res.send(source, 200, null, () => callbacks++)
          }).events.once('handling', () => client.destroy()),
          async port => {
            client = protocol === 'HTTP/2'
              ? http2.connect(`http://127.0.0.1:${port}`)
              : net.connect(port, '127.0.0.1')
            client.on('error', () => {})
            if (protocol === 'HTTP/2') client.request({ ':path': '/' }).on('error', () => {})
            else client.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
            await closed(source)
          },
          options()
        )
        expect(source.destroyed).to.equal(true)
        expect(callbacks).to.equal(1)
      })
    }

    it('fails instead of hanging when the source closes before its end', async () => {
      const source = silent()
      await withService(
        service => service.get('/', (req, res) => {
          res.send(source)
          source.destroy()
        }),
        port => request(`http://127.0.0.1:${port}`).get('/').expect(500, MASKED)
      )
    })

    it('fails instead of hanging when the source is already destroyed or consumed', async () => {
      const failures = []
      await withService(
        service => service
          .get('/destroyed', (req, res) => { res.send(silent().destroy()) })
          .get('/errored', async (req, res) => {
            const source = silent()
            source.destroy(new Error('open failed'))
            await once(source, 'error')
            res.send(source)
          })
          .get('/consumed', async (req, res) => {
            const source = Readable.from(['a'])
            await source.toArray()
            res.send(source)
          }),
        async port => {
          const client = request(`http://127.0.0.1:${port}`)
          for (const path of ['/destroyed', '/errored', '/consumed']) await client.get(path).expect(500, MASKED)
        },
        { errorHandler (err, req, res) { failures.push(err.message); res.send(err) } }
      )
      expect(failures).to.deep.equal(['Stream is not readable', 'open failed', 'Stream is not readable'])
    })

    it('discards the source when the response already started', async () => {
      const source = new Readable({ read () {}, destroy (err, cb) { cb(err || new Error('late failure')) } })
      let thrown
      await withService(
        service => service.get('/', (req, res) => {
          res.send('first')
          try { res.send(source) } catch (err) { thrown = err }
        }),
        async port => {
          await request(`http://127.0.0.1:${port}`).get('/').expect(200, 'first')
          await closed(source)
        }
      )
      expect(thrown.code).to.equal('ERR_HTTP_HEADERS_SENT')
    })

    it('does not destroy the request when it is the source', async () => {
      let incoming
      await withService(
        service => service.post('/', (req, res) => {
          incoming = req
          res.send(req)
          res.once('finish', () => service.events.emit('checked', req.destroyed))
          req.once('data', () => res.end())
        }).events.once('checked', destroyed => { incoming = destroyed }),
        async port => {
          const req = http.request({ host: '127.0.0.1', port, method: 'POST' })
          req.on('error', () => {})
          req.write('partial')
          const [res] = await once(req, 'response')
          expect(res.statusCode).to.equal(200)
          req.destroy()
        }
      )
      expect(incoming).to.equal(false)
    })
  })

  it('does not cut off a started response when the request is sent late', async () => {
    let thrown
    await withService(
      service => service.post('/', (req, res) => {
        res.setHeader('content-type', 'text/plain')
        res.write('partial ')
        try { res.send(req) } catch (err) { thrown = err }
        req.resume().once('end', () => res.end('done'))
      }),
      port => request(`http://127.0.0.1:${port}`).post('/').send('body').expect(200, 'partial done')
    )
    expect(thrown.code).to.equal('ERR_HTTP_HEADERS_SENT')
  })

  describe('error responses', () => {
    const setBodyHeaders = res => {
      res.setHeader('content-length', 5000)
      res.setHeader('content-encoding', 'gzip')
      res.setHeader('etag', '"abc"')
      res.setHeader('x-request-id', '42')
    }

    const expectClean = async (setup, options) => {
      await withService(setup, async port => {
        const { headers, text } = await request(`http://127.0.0.1:${port}`).get('/').expect(500)
        expect(text).to.contain('500')
        expect(headers['content-length']).to.not.equal('5000')
        expect(headers).to.not.have.any.keys('content-encoding', 'etag')
        expect(headers['x-request-id']).to.equal('42')
      }, options)
    }

    it('drops headers of the abandoned body on res.send(err)', () => expectClean(
      service => service.get('/', (req, res) => {
        setBodyHeaders(res)
        res.send(new Error('failed'))
      })
    ))

    it('drops headers of the abandoned body before a custom error handler runs', () => expectClean(
      service => service.get('/', (req, res) => {
        setBodyHeaders(res)
        const source = silent()
        res.send(source)
        source.destroy(new Error('failed'))
      }),
      { errorHandler (err, req, res) { res.statusCode = 500; res.end(`500 ${err.message}`) } }
    ))

    it('only uses 4xx and 5xx codes as the status of an error', () => {
      for (const code of [121, 200, 302, 399, 600, 700]) expect(errorStatusCode({ code })).to.equal(500)
      for (const code of [400, 599]) expect(errorStatusCode({ code })).to.equal(code)
      expect(errorStatusCode({ code: 121, statusCode: 404 })).to.equal(404)
    })
  })

  describe('promises', () => {
    it('handles non-Error rejections as masked failures', async () => {
      await withService(
        service => service
          .get('/object', (req, res) => { res.send(Promise.reject({ secret: 'pw' })) }) // eslint-disable-line prefer-promise-reject-errors
          .get('/status', (req, res) => { res.send(Promise.reject({ status: 409 })) }), // eslint-disable-line prefer-promise-reject-errors
        async port => {
          const client = request(`http://127.0.0.1:${port}`)
          await client.get('/object').expect(500, MASKED)
          await client.get('/status').expect(409, { code: 409, message: 'Conflict' })
        }
      )
    })

    it('ignores promises settled after the response ended', async () => {
      const source = silent()
      const values = { '/value': () => ({ late: true }), '/stream': () => source, '/error': () => { throw new Error('late') } }
      await withService(
        service => {
          for (const [path, settle] of Object.entries(values)) {
            service.get(path, (req, res) => {
              res.send(once(res, 'finish').then(settle))
              res.send('timeout', 503)
            })
          }
        },
        async port => {
          for (const path of Object.keys(values)) {
            await request(`http://127.0.0.1:${port}`).get(path).expect(503, 'timeout')
          }
          await closed(source)
        }
      )
    })

    it('does not interrupt a response being written when a promise settles', async () => {
      await withService(
        service => service.get('/', async (req, res) => {
          res.setHeader('content-type', 'text/plain')
          res.write('partial ')
          await res.send(Promise.resolve({ late: true }))
          res.end('done')
        }),
        port => request(`http://127.0.0.1:${port}`).get('/').expect(200, 'partial done')
      )
    })

    it('responds 500 when the failure itself cannot be sent', async () => {
      const circular = {}
      circular.self = circular
      await withService(
        service => service.get('/', (req, res) => {
          res.send(Promise.reject(Object.assign(new Error('failed'), { data: circular })))
        }),
        port => request(`http://127.0.0.1:${port}`).get('/').expect(500),
        { debugErrors: true }
      )
    })

    it('responds 500 to HTTP/2 rejections with an invalid status code', async () => {
      await withService(
        service => service.get('/', (req, res) => {
          res.send(Promise.reject(Object.assign(new Error('failed'), { code: 700 })))
        }),
        async port => {
          const client = http2.connect(`http://127.0.0.1:${port}`)
          const req = client.request({ ':path': '/' })
          const [headers] = await once(req, 'response')
          expect(headers[':status']).to.equal(500)
          expect(JSON.parse(await req.setEncoding('utf8').toArray().then(chunks => chunks.join('')))).to.deep.equal(MASKED)
          client.destroy()
        },
        { server: http2.createServer() }
      )
    })
  })
})
