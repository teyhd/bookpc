import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import mysql from 'mysql2/promise'
import { migrateAssignments } from '../ops/bookpc-assignments.mjs'
import { createBookpcRentalService } from '../vendor/harmony-bookpc.js'
import { createPortalBookpcRouter, portalBookpcPath } from '../vendor/portal-bookpc.js'

const admin = 700001
const member = 700002
const id = 900001
const create = { computer_id: id, version: null, assignment: { label: 'Тест 🧩' } }

async function openPortal(t, inventory, rentals) {
  const secret = randomBytes(32).toString('hex')
  const accounts = {
    execute: async (_sql, [, user]) => [[admin, member].includes(user) ? [{ portalAdmin: user === admin }] : []],
    query: async () => [[]],
  }
  const app = express()
  app.use(portalBookpcPath, createPortalBookpcRouter({ secret, accounts, rentals, inventory }))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return async (path = '', body, user = admin, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${portalBookpcPath}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + secret, 'X-Portal-User-Id': String(user), 'X-Portal-Assignments': '1',
        'Content-Type': 'application/json', 'X-Portal-Request-Id': randomUUID(), ...headers,
      },
      body: JSON.stringify(body),
    })
    return { status: response.status, ...await response.json() }
  }
}

test('portal assignments require live administrative access and opt-in for private data', async t => {
  const version = randomUUID()
  const row = { id, label: 'Тест', version, room: 'А', show_in_important: 1 }
  const call = await openPortal(t, { execute: async sql => [sql.includes('bookpc_assignments') ? [row] : []] }, {})
  assert.deepEqual(await call('', undefined, admin, { 'X-Portal-Assignments': '0' }), { status: 200, devices: [] })
  assert.deepEqual(await call('', undefined, member), {
    status: 200, devices: [], assignments: [{ id }], canManageAssignments: false,
  })
  assert.deepEqual(await call(), {
    status: 200, devices: [], assignments: [{ id, label: 'Тест', version, room: 'А', showInImportant: true }],
    canManageAssignments: true,
  })
  assert.equal((await call('/assignment', create, admin, { Authorization: '' })).status, 401)
  assert.equal((await call('/assignment', create, 700003)).error, 'bookpc_access_denied')
  assert.equal((await call('/assignment', create, member)).error, 'portal_admin_required')
  assert.equal((await call('/assignment', create, admin, { 'X-Portal-Request-Id': '' })).error, 'invalid_request_id')

  const unavailable = await openPortal(t, { execute: async sql => {
    if (sql.includes('bookpc_assignments')) throw Error('unavailable')
    return [[]]
  } }, {})
  assert.equal((await unavailable()).status, 503)
  assert.equal((await unavailable('', undefined, admin, { 'X-Portal-Assignments': '' })).status, 200)
})

test('portal rejects bad assignment fields before mutation', async t => {
  const call = await openPortal(t, {}, {})
  for (const [changes, error] of [
    [{ computer_id: '15' }, 'invalid_computer'], [{ computer_id: 14 }, 'computer_not_rentable'],
    [{ computer_id: 103 }, 'computer_not_registered'], [{ version: '' }, 'invalid_assignment_version'],
    [{ assignment: null }, 'invalid_assignment_version'], [{ assignment: [] }, 'invalid_assignment'],
    [{ assignment: { label: '  ' } }, 'invalid_assignment_label'],
    [{ assignment: { label: 'x'.repeat(101) } }, 'invalid_assignment_label'],
    [{ assignment: { label: 'x\ny' } }, 'invalid_assignment_label'],
    [{ assignment: { label: 'x', room: '' } }, 'invalid_assignment_room'],
    [{ assignment: { label: 'x', room: 'y'.repeat(61) } }, 'invalid_assignment_room'],
    [{ assignment: { label: 'x', showInImportant: true } }, 'invalid_assignment_visibility'],
    [{ assignment: { label: 'x', room: 'y', showInImportant: 'false' } }, 'invalid_assignment_visibility'],
  ]) assert.equal((await call('/assignment', { ...create, ...changes })).error, error)
})

const port = Number(process.env.BOOKPC_TEST_DB_PORT)
test('isolated MariaDB migration, concurrent edits, orphan and live rental', { skip: !port }, async t => {
  const pool = mysql.createPool({
    host: '127.0.0.1', port, database: 'bookpc_assignments_test',
    user: process.env.BOOKPC_TEST_DB_USER, password: process.env.BOOKPC_TEST_DB_PASSWORD, connectionLimit: 5,
  })
  t.after(() => pool.end())
  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM hosts WHERE lapid IN (900001, 900002)')
  assert.equal(n, 2, 'load the isolated BookPC fixture')
  const source = { 901999: 'Тест 🧩' }
  assert.equal((await migrateAssignments(pool, source)).status, 'pending', 'use a fresh test database')
  const imported = await migrateAssignments(pool, source, 'apply')
  assert.deepEqual(imported, { status: 'verified', count: 1 })
  assert.deepEqual(await migrateAssignments(pool, source, 'apply'), imported)
  await assert.rejects(migrateAssignments(pool, { 901999: 'Несовпадение' }, 'apply'), /data_mismatch/)
  assert.deepEqual(await migrateAssignments(pool, source, 'verify'), imported)

  const rentals = createBookpcRentalService(pool)
  const call = await openPortal(t, pool, rentals)
  const assign = changes => call('/assignment', { ...create, ...changes })
  const [orphan] = (await call()).assignments
  assert.equal(orphan.label, source[901999])
  const edited = await assign({ computer_id: orphan.id, version: orphan.version, assignment: { label: 'Y' } })
  assert.equal(edited.status, 200)
  assert.equal((await assign({ computer_id: orphan.id, version: edited.assignment.version, assignment: null })).status, 200)
  assert.equal((await assign({ computer_id: orphan.id })).error, 'computer_not_registered')
  await assert.rejects(migrateAssignments(pool, source, 'apply'), /data_mismatch/)

  const active = await call('/rent', { computer_id: id, room: 1 }, member)
  assert.equal(active.status, 200)
  const createPair = await Promise.all([assign(), assign()])
  assert.deepEqual(createPair.map(r => r.status).sort(), [200, 409])
  const { version } = createPair.find(r => r.ok).assignment
  const changes = ['А', 'Б'].map(room => ({ version, assignment: { label: ' Тест ', room, showInImportant: true } }))
  const replies = await Promise.all(changes.map(assign))
  assert.equal(replies.find(r => !r.ok).error, 'assignment_changed')
  const saved = replies.find(r => r.ok).assignment
  assert.notEqual(saved.version, version)
  assert.equal(saved.label, 'Тест')
  assert.deepEqual((await call()).assignments, [saved])
  const own = (await call('', undefined, member)).devices.find(device => device.id === id)
  assert.equal(own.own, true)
  assert.equal(own.rental.id, active.receipt.rental_id)
  assert.equal((await call('/return', { computer_id: id, rental_id: own.rental.id }, member)).status, 200)
  assert.equal((await call('/rent', { computer_id: id, room: 1 }, member)).error, 'computer_assigned')
  const legacy = await rentals.legacyRent(member, id, 1)
  await rentals.legacyReturn(member, id, undefined, legacy.rental_id)
  assert.equal((await assign({ version, assignment: null })).error, 'assignment_changed')
  assert.deepEqual(await assign({ version: saved.version, assignment: null }), { status: 200, ok: true, assignment: null })
  assert.equal((await assign({ version: saved.version, assignment: null })).error, 'assignment_changed')

  // Hold a new assignment uncommitted while a second connection attempts to rent the same host.
  const pending = await pool.getConnection()
  try {
    await pending.beginTransaction()
    await pending.execute('SELECT id FROM hosts WHERE lapid = ? FOR UPDATE', [id])
    await pending.execute('INSERT INTO bookpc_assignments (lapid, label, version) VALUES (?, ?, ?)', [id, 'Тест', randomUUID()])
    const request = call('/rent', { computer_id: id, room: 1 }, member)
    const deadline = Date.now() + 2000
    let waiting
    do {
      const [[blocked]] = await pending.query(`SELECT ID FROM information_schema.processlist
        WHERE DB = DATABASE() AND ID <> CONNECTION_ID() AND INFO LIKE 'SELECT id FROM hosts WHERE lapid%FOR UPDATE'`)
      waiting = blocked
    } while (!waiting && Date.now() < deadline)
    assert.ok(waiting, 'the rental must wait on the host lock')
    await pending.commit()
    assert.equal((await request).error, 'computer_assigned')
  } finally {
    await pending.rollback()
    pending.release()
  }
  // Only the table created above in the dedicated, initially empty fixture.
  await pool.query('DROP TABLE bookpc_assignments')
})
