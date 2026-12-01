import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { createBookpcBattery } from '../vendor/bookpc-battery.js'

test('rental analytics keep gaps, power changes and return boundaries separate', { skip: !process.env.BOOKPC_TEST_DB_USER }, async () => {
  const database = process.env.BOOKPC_BATTERY_TEST_DATABASE ?? 'bookpc_battery_test'
  assert.match(database, /^bookpc_battery_test(?:_[a-f0-9]{8})?$/)
  const db = await mysql.createConnection({
    database, host: process.env.BOOKPC_TEST_DB_HOST || '127.0.0.1',
    port: Number(process.env.BOOKPC_TEST_DB_PORT || 3306), user: process.env.BOOKPC_TEST_DB_USER,
    password: process.env.BOOKPC_TEST_DB_PASSWORD,
    ssl: process.env.BOOKPC_TEST_DB_CA ? { ca: readFileSync(process.env.BOOKPC_TEST_DB_CA) } : undefined,
  })
  const minute = 60_000
  const start = 1_790_000_000_000
  const now = start + 60 * minute
  try {
    // These temporary tables shadow the fixture only in this test's connection.
    await db.query('CREATE TEMPORARY TABLE story (id INT PRIMARY KEY, lapid INT, userid INT, timestart BIGINT, timestop BIGINT)')
    await db.query('CREATE TEMPORARY TABLE bookpc_battery_rental_times (rental_id INT PRIMARY KEY, start_ms BIGINT, end_ms BIGINT)')
    await db.query('CREATE TEMPORARY TABLE bookpc_battery_samples (lapid INT, sample_id INT, measured_ms BIGINT UNSIGNED, pct INT, ac INT, charging INT, PRIMARY KEY(lapid, sample_id), KEY(lapid, measured_ms, sample_id))')
    const service = createBookpcBattery(db, { now: () => now })
    assert.deepEqual(await service.rentalOverview(), { active: [], lowReturns: [], returnCoverage: { total: 0, measured: 0 } })
    const rentals = [[1, 7, 35], [2, 8, 0], [3, 9, 0], [4, 6, 0], [5, 10, 20], [6, 11, 20], [7, 12, 20], [8, 13, 20]]
    for (const [id, lapid, end] of rentals) {
      await db.execute('INSERT INTO story VALUES (?, ?, 25, ?, ?)', [id, lapid, start / 1000, end ? (start + end * minute) / 1000 : 0])
      await db.execute('INSERT INTO bookpc_battery_rental_times VALUES (?, ?, ?)', [id, start, end ? start + end * minute : null])
    }
    let seq = 0
    const insert = (pc, offset, pct, ac = 0, charging = 0) =>
      db.execute('INSERT INTO bookpc_battery_samples VALUES (?, ?, ?, ?, ?, ?)', [pc, ++seq, start + offset * minute, pct, ac, charging])
    for (let i = 0; i <= 10; i++) await insert(7, i, 80 - i)
    await insert(7, 11, 75, 1, 1)
    for (let i = 0; i <= 10; i++) await insert(7, 13 + i, 75 - i)
    await insert(7, 24, 66) // increase resets the run
    await insert(7, 25, 60, null, null)
    await insert(7, 26, 58, 0, 1)
    await insert(7, 34, 9)
    await insert(7, 35, 0) // already returned
    await insert(8, 3, 6)
    await insert(8, 60.5, 100) // future measurement cannot stand in for current status
    await insert(9, -0.1, 12) // measurement from before the current borrower
    await insert(10, 18, 4) // too old
    await insert(11, 19, 2)
    await insert(11, 19.5, 10) // latest is exactly 10%
    await insert(12, 19, 3)
    await insert(12, 19.5, null)
    await insert(13, 20, 2) // exactly on boundary
    const overview = await service.rentalOverview()
    assert.deepEqual(overview.active.map(row => [row.computerId, row.battery?.percent ?? null]), [[8, 6], [9, null]])
    assert.deepEqual(overview.returnCoverage, { total: 5, measured: 2 })
    assert.deepEqual(overview.lowReturns.map(row => [row.rentalId, row.battery.percent]), [[1, 9]])
    const summary = (await service.summaries(7)).get(1)
    assert.deepEqual(summary.discharge, { percentPerHour: 60, minutes: 20, dropPercent: 20 })
    assert.equal(summary.unpluggedSampleCount, 24)
    assert.equal((await service.summaries(11)).get(6).discharge, null)
    for (const offsets of [[1, 2, 3, 4, 5, 6], [9, 10, 11, 12, 13, 14]]) {
      for (const offset of offsets) await insert(9, offset, 80 - offset)
    }
    assert.equal((await service.summaries(9)).get(3).discharge, null)
  } finally {
    await db.end()
  }
})
