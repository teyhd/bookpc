import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import mysql from 'mysql2/promise'
import { createBookpcBattery, createBookpcBatteryRouters } from '../vendor/bookpc-battery.js'
import { createBookpcRentalService } from '../vendor/harmony-bookpc.js'

test('pairing and battery readings follow BookPC rental boundaries', { skip: !process.env.BOOKPC_TEST_DB_USER }, async () => {
  const database = process.env.BOOKPC_BATTERY_TEST_DATABASE ?? 'bookpc_battery_test'
  assert.match(database, /^bookpc_battery_test(?:_[a-f0-9]{8})?$/)
  const pool = mysql.createPool({
    database,
    host: process.env.BOOKPC_TEST_DB_HOST || '127.0.0.1',
    port: Number(process.env.BOOKPC_TEST_DB_PORT || 3306),
    user: process.env.BOOKPC_TEST_DB_USER,
    password: process.env.BOOKPC_TEST_DB_PASSWORD,
    ssl: process.env.BOOKPC_TEST_DB_CA ? { ca: readFileSync(process.env.BOOKPC_TEST_DB_CA) } : undefined,
    multipleStatements: true,
  })
  let server
  try {
    for (const file of ['bookpc-harmony-test-fixture.sql', 'bookpc-harmony.sql', 'bookpc-battery.sql', 'bookpc-battery-enroll.sql']) {
      await pool.query(readFileSync(new URL(`../ops/${file}`, import.meta.url), 'utf8'))
    }
    let now = 1796000000200
    await pool.query('ALTER TABLE hosts ADD COLUMN host VARCHAR(255), ADD COLUMN ip VARCHAR(255), ADD COLUMN times BIGINT')
    await pool.execute('UPDATE hosts SET host = ?, ip = ?, times = ? WHERE lapid = 900001',
      ['student101', '192.0.2.89 192.0.2.205 ', Math.floor(now / 1000)])
    await pool.execute('UPDATE hosts SET host = ?, ip = ?, times = ? WHERE lapid = 900002',
      ['student102.local', '192.0.2.92 ', Math.floor(now / 1000)])
    const clock = () => now
    const battery = createBookpcBattery(pool, {
      secret: '4c'.repeat(32), now: clock, lanSubnet: '192.0.2.0/24', lanServer: '192.0.2.1',
    })
    const rentals = createBookpcRentalService(pool, { now: clock, recordBatteryTimes: true })
    const gatewaySecret = '6f'.repeat(32)
    const { agent, browser } = createBookpcBatteryRouters(battery, {
      gatewaySecret,
      getRentalOverview: () => battery.rentalOverview(),
    })
    const app = express()
    app.use('/v1', agent)
    app.use((req, res, next) => {
      if (req.get('Test-Role')) req.session = { user: { id: 1, right: Number(req.get('Test-Role')) } }
      next()
    })
    app.use(browser)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    const post = (path, body, headers = {}) => fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    const computerId = 900001
    const admin = { 'Test-Role': '5', 'X-Requested-With': 'XMLHttpRequest' }
    await pool.query('INSERT INTO hosts (lapid) VALUES (6), (7)')
    await assert.rejects(rentals.legacyRent(11, 6, 2), { code: 'computer_not_rentable' })
    const firstRentable = await rentals.legacyRent(11, 7, 2)
    await rentals.legacyReturn(11, 7, 'OK', firstRentable.rental_id)
    const [excluded] = await pool.execute('INSERT INTO story (userid, lapid, kab, timestart, timestop) VALUES (11, 6, 2, ?, 0)',
      [Math.floor(now / 1000)])
    await rentals.legacyReturn(11, 6, 'OK', excluded.insertId)
    assert.equal((await fetch(base + `/history/${excluded.insertId}`, { headers: admin })).status, 404)
    const peer = address => ({ 'X-BookPC-LAN-Proof': gatewaySecret, 'X-BookPC-LAN-Peer': address })
    const byName = { hostname: 'STUDENT102', computerId: null }
    assert.equal((await post('/v1/enroll', byName, { 'X-BookPC-LAN-Peer': '192.0.2.92' })).status, 403)
    assert.equal((await post('/v1/enroll', byName, peer('203.0.113.10'))).status, 403)
    assert.equal((await post('/v1/enroll', byName, peer('192.0.2.89'))).status, 403)
    assert.equal((await post('/v1/enroll', { ...byName, computerId }, peer('192.0.2.92'))).status, 409)
    const enrolled = await post('/v1/enroll', byName, peer('192.0.2.92'))
    assert.equal(enrolled.status, 200)
    const enrolledCredentials = await enrolled.json()
    assert.equal(enrolledCredentials.computerId, 900002)
    assert.deepEqual(await (await post('/v1/enroll', { ...byName, computerId: 900002 }, peer('192.0.2.92'))).json(), enrolledCredentials)
    assert.equal((await post('/v1/enroll', { hostname: 'new-name', computerId: 900002 }, peer('192.0.2.92'))).status, 409)
    await pool.execute('UPDATE hosts SET host = NULL WHERE lapid = 900002')
    assert.deepEqual(await (await post('/v1/enroll', { hostname: 'student102', computerId: 900002 }, peer('192.0.2.92'))).json(), enrolledCredentials)
    await pool.execute('UPDATE hosts SET host = ? WHERE lapid = 900002', ['student102.local'])
    await pool.execute('UPDATE hosts SET ip = ? WHERE lapid = 900001', ['192.0.2.89 192.0.2.92 '])
    assert.equal((await post('/v1/enroll', byName, peer('192.0.2.92'))).status, 403)
    await pool.execute('UPDATE hosts SET ip = ? WHERE lapid = 900001', ['192.0.2.89 192.0.2.205 '])
    now += 130_000
    assert.equal((await post('/v1/enroll', byName, peer('192.0.2.92'))).status, 403)
    now -= 130_000
    assert.equal((await post('/pairing', { computerId })).status, 401)
    assert.equal((await post('/pairing', { computerId }, { ...admin, 'Test-Role': '1' })).status, 403)
    assert.equal((await post('/pairing', { computerId }, { 'Test-Role': '5' })).status, 403)
    assert.equal((await fetch(base + '/status')).status, 401)
    assert.equal((await fetch(base + '/rental-overview')).status, 401)
    assert.equal((await fetch(base + '/rental-overview', { headers: { 'Test-Role': '1' } })).status, 403)
    const overview = await fetch(base + '/rental-overview', { headers: admin })
    assert.equal(overview.status, 200)
    const { active, lowReturns } = await overview.json()
    assert.deepEqual(active, [])
    assert.deepEqual(lowReturns, [])
    const issued = await post('/pairing', { computerId }, admin)
    assert.equal(issued.status, 200)
    const { code } = await issued.json()
    const installationId = randomUUID()
    const paired = await post('/v1/pair', { code, installationId })
    assert.equal(paired.status, 200)
    const credentials = await paired.json()
    assert.equal(credentials.computerId, computerId)
    assert.deepEqual(await (await post('/v1/pair', { code, installationId })).json(), credentials)
    assert.equal((await post('/v1/pair', { code, installationId: randomUUID() })).status, 403)

    const auth = { Authorization: `Bearer ${credentials.token}` }
    const read = (offset, percent, ac, charging) => ({ id: randomUUID(), measuredAt: now + offset, percent, ac, charging })
    const start = read(-20, 0, false, false)
    assert.equal((await post('/v1/samples', { samples: [start] })).status, 401)
    assert.equal((await post('/v1/samples', { samples: [start] }, auth)).status, 200)
    const autoAuth = { Authorization: `Bearer ${enrolledCredentials.token}` }
    assert.equal((await post('/v1/samples', { samples: [read(-10, 69, true, true)] }, autoAuth)).status, 200)
    await pool.execute('UPDATE bookpc_battery_agents SET auto_token_seed = NULL, auto_token_hash = NULL WHERE lapid = 900002')
    const reenrolled = await (await post('/v1/enroll', byName, peer('192.0.2.92'))).json()
    assert.notEqual(reenrolled.token, enrolledCredentials.token)
    assert.equal((await post('/v1/samples', { samples: [read(-5, 70, true, true)] }, autoAuth)).status, 401)
    const first = await rentals.legacyRent(11, computerId, 2)
    const charge = read(20, 3, true, true)
    const returned = read(100, 4, true, false)
    now += 150
    await rentals.legacyReturn(11, computerId, 'OK', first.rental_id)
    now += 100
    const second = await rentals.legacyRent(12, computerId, 2)
    const newer = read(20, 4, false, false)
    now += 55
    assert.equal((await post('/v1/samples', { samples: [newer, returned, charge, charge] }, auth)).status, 200)

    const status = await (await fetch(base + '/status', { headers: { 'Test-Role': '1' } })).json()
    assert.equal(status.devices[0].measuredAt, newer.measuredAt)
    assert.equal(status.devices[0].charging, false)
    const summaries = await battery.summaries(computerId)
    const firstSummary = summaries.get(first.rental_id)
    assert.equal(firstSummary.start.percent, 0)
    assert.equal(firstSummary.returned.percent, 4)
    assert.equal(firstSummary.returned.measuredAt, returned.measuredAt)
    assert.equal(firstSummary.returnedAt, now - 155)
    assert.equal(firstSummary.sampleCount, 2)
    assert.equal(firstSummary.chargingSampleCount, 2)
    assert.equal(firstSummary.charged, true)
    assert.equal(summaries.get(second.rental_id).sampleCount, 1)
    assert.equal(summaries.get(second.rental_id).returned, null)
    assert.equal((await fetch(base + `/history/${first.rental_id}`, { headers: { 'Test-Role': '1' } })).status, 403)
    const history = await (await fetch(base + `/history/${first.rental_id}`, { headers: admin })).json()
    assert.deepEqual(history.samples.map(r => r.measuredAt), [charge.measuredAt, returned.measuredAt])

    now += 120_000
    await rentals.legacyReturn(12, computerId, 'OK', second.rental_id)
    const secondSummary = (await battery.summaries(computerId)).get(second.rental_id)
    assert.equal(secondSummary.returned, null)
    assert.equal(secondSummary.charged, false)
    const renewedCode = await battery.issueCode(computerId)
    const replacement = await battery.pair({ code: renewedCode.code, installationId: randomUUID() })
    assert.notEqual(replacement.token, credentials.token)
    assert.equal((await post('/v1/samples', { samples: [newer] }, auth)).status, 401)
    now += 15 * 60_000
    assert.equal((await post('/v1/pair', { code: renewedCode.code, installationId: randomUUID() })).status, 403)
  } finally {
    server?.close()
    await pool.end()
  }
})
