'use strict'

const { describe, it } = require('node:test')
const request = require('supertest')
const http = require('http')

describe('http.createServer()', () => {
  let server
  const service = require('../index')()

  service.get('/string', (req, res) => {
    res.send('Hello World!')
  })

  it('should start service', async () => {
    server = http.createServer(service)
    server.listen(0, '127.0.0.1', () => {})
  })

  it('should GET 200 and string content on /string', async () => {
    await request(server)
      .get('/string')
      .expect(200)
      .expect('content-type', 'text/plain; charset=utf-8')
      .expect('Hello World!')
  })

  it('should successfully terminate the service', async () => {
    await server.close()
  })
})
