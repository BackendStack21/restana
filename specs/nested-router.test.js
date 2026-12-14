'use strict'

const { describe, it } = require('node:test')
const expect = require('chai').expect
const request = require('supertest')

describe('Nested router', () => {
  let server
  const service = require('../index')()
  const nestedRouter = service.newRouter()

  nestedRouter.get('/hello', (req, res) => {
    res.send('Hello World!')
  })

  service.use('/v1', nestedRouter)

  it('should start service', async () => {
    server = await service.start(0, '127.0.0.1')
  })

  it('should hit GET /v1/hello on nested router', async () => {
    await request(server)
      .get('/v1/hello')
      .expect(200)
      .then((response) => {
        expect(response.text).to.equal('Hello World!')
      })
  })

  it('should successfully terminate the service', async () => {
    await service.close()
  })
})
