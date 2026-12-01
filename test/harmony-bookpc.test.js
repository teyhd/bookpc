import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import express from 'express'
import mysql from 'mysql2/promise'
import { createBookpcRentalService, createHarmonyBookpcRouter, harmonyBookpcPath } from '../vendor/harmony-bookpc.js'

const clock = () => Date.parse('2026-11-19T15:30:00.000Z')
const owner = '700001'
const client = 'bookpc-client-test'

async function openTestRouter(t, service) {
  const secret = randomBytes(32).toString('hex')
  const app = express()
  app.use(harmonyBookpcPath, createHarmonyBookpcRouter({ service, secret, ownerId: owner, clientId: client, now: clock }))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  return async function call(method, path, options = {}) {
    const url = harmonyBookpcPath + path
    const body = options.body === undefined ? undefined : JSON.stringify(options.body)
    const requestId = options.requestId ?? randomUUID()
    const timestamp = String(options.timestamp ?? clock() / 1000)
    const actor = options.actor ?? `oauth:${client}`
    const user = options.user ?? owner
    const hash = createHash('sha256').update(options.signedBody ?? body ?? '').digest('hex')
    const signed = [timestamp, requestId, method, options.signedUrl ?? url, hash, actor, user].join('\n')
    const signature = createHmac('sha256', secret).update(signed).digest('hex')
    const response = await fetch(base + url, {
      method,
      ...(body !== undefined && { body }),
      headers: {
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(!options.unsigned && {
          'X-Harmony-Timestamp': timestamp, 'X-Harmony-Request-Id': requestId,
          'X-Harmony-Actor': actor, 'X-Harmony-User-Id': user, 'X-Harmony-Signature': signature,
        }),
      },
    })
    return { status: response.status, json: await response.json() }
  }
}

test('BookPC router binds HMAC to the exact client, user, timestamp, body and target', async (t) => {
  const calls = []
  const call = await openTestRouter(t, {
    async execute(action, identity, input) {
      calls.push({ action, identity, input })
      return { receipt: { request_id: identity.requestId } }
    },
  })
  const body = { computer_id: 900001, room: 3 }
  const requestId = 'bookpc-route-check'
  for (const invalid of [
    { unsigned: true }, { actor: 'oauth:different-client' }, { user: '700002' },
    { timestamp: clock() / 1000 - 61 }, { signedBody: '{}' }, { signedUrl: harmonyBookpcPath + '/return' },
  ]) {
    const result = await call('POST', '/rent', { requestId, body, ...invalid })
    assert.equal(result.status, 401)
  }
  assert.equal(calls.length, 0)
  const good = await call('POST', '/rent', { requestId, body })
  assert.equal(good.status, 200)
  assert.equal(calls[0].action, 'rent')
  assert.equal(calls[0].identity.userId, Number(owner))
  assert.deepEqual(calls[0].input, body)
})

test('BookPC rejects oversized bodies without executing a mutation', async (t) => {
  const call = await openTestRouter(t, { execute: () => assert.fail('oversized request reached service') })
  const result = await call('POST', '/return', { body: { comment: 'a'.repeat(9000) } })
  assert.equal(result.status, 413)
})

const port = Number(process.env.BOOKPC_TEST_DB_PORT)
test('BookPC rent, concurrent conflicts, return and stored receipts through MariaDB', { skip: !port }, async (t) => {
  const host = process.env.BOOKPC_TEST_DB_HOST ?? '127.0.0.1'
  assert.ok(['127.0.0.1', 'db.local'].includes(host), 'use the loopback fixture or db.local test schema')
  const ssl = host === 'db.local' ? {
    ca: readFileSync(process.env.BOOKPC_TEST_DB_CA), rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2',
  } : undefined
  const pool = mysql.createPool({
    host, port, ssl, database: 'bookpc_harmony_test',
    user: process.env.BOOKPC_TEST_DB_USER, password: process.env.BOOKPC_TEST_DB_PASSWORD,
    connectionLimit: 4,
  })
  t.after(() => pool.end())
  const [[inventory]] = await pool.query('SELECT COUNT(*) AS n FROM hosts WHERE lapid IN (900001, 900002)')
  assert.equal(inventory.n, 2, 'load the isolated fixture before this test')
  const service = createBookpcRentalService(pool, { now: clock })
  const call = await openTestRouter(t, service)
  const body = { computer_id: 900001, room: 3 }
  const writes = [randomUUID(), randomUUID()]
  const results = await Promise.all(writes.map((requestId) => call('POST', '/rent', { requestId, body })))
  const created = results.find((result) => result.status === 200)
  assert.ok(created, JSON.stringify(results))
  const conflict = results.find((result) => result.status === 409)
  assert.equal(conflict?.json.error, 'computer_occupied', JSON.stringify(results))
  const rent = created.json.receipt
  assert.equal(rent.status, 'active')
  assert.equal(rent.computer_id, body.computer_id)
  assert.equal(created.json.replayed, false)

  const read = await call('GET', `/operations/${rent.request_id}`)
  assert.deepEqual(read.json.receipt, rent)
  const replay = await call('POST', '/rent', { requestId: rent.request_id, body })
  assert.equal(replay.json.replayed, true)
  assert.deepEqual(replay.json.receipt, rent)
  const changed = await call('POST', '/rent', { requestId: rent.request_id, body: { ...body, room: 4 } })
  assert.equal(changed.json.error, 'request_id_conflict')
  await assert.rejects(service.legacyRent(Number(owner), body.computer_id, 7), { code: 'computer_occupied' })
  await assert.rejects(pool.execute(
    'INSERT INTO story (userid, lapid, kab, timestart) VALUES (?, ?, ?, ?)',
    [700002, body.computer_id, 3, clock() / 1000],
  ), { code: 'ER_DUP_ENTRY' })

  const stale = await call('POST', '/return', { body: { computer_id: body.computer_id, rental_id: rent.rental_id + 1 } })
  assert.equal(stale.json.error, 'active_rental_changed')
  const wrongHost = await call('POST', '/return', { body: { computer_id: 900002, rental_id: rent.rental_id } })
  assert.equal(wrongHost.json.error, 'no_active_rental')
  const returnId = randomUUID()
  const returnBody = { computer_id: body.computer_id, rental_id: rent.rental_id, comment: "Тест: возврат с 'кавычками'" }
  const returned = await call('POST', '/return', { requestId: returnId, body: returnBody })
  assert.equal(returned.status, 200, JSON.stringify(returned))
  assert.equal(returned.json.receipt.status, 'returned')
  const returnReplay = await call('POST', '/return', { requestId: returnId, body: returnBody })
  assert.equal(returnReplay.json.replayed, true)
  assert.deepEqual(returnReplay.json.receipt, returned.json.receipt)
  const live = await call('GET', `/rentals/${rent.rental_id}`)
  assert.equal(live.json.rental.status, 'returned')
  const [[stored]] = await pool.execute('SELECT komm FROM story WHERE id = ?', [rent.rental_id])
  assert.equal(stored.komm, returnBody.comment)

  const reopened = await service.legacyRent(Number(owner), body.computer_id, 3)
  await assert.rejects(service.legacyReturn(Number(owner), body.computer_id, undefined, rent.rental_id), { code: 'active_rental_changed' })
  await service.legacyReturn(Number(owner), body.computer_id, undefined, reopened.rental_id)
})
