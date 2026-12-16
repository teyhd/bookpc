import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import express from 'express'

export const harmonyBookpcPath = '/internal/integrations/harmony/bookpc'
export const firstSchoolRentalComputer = 7
const requestIdPattern = /^[A-Za-z0-9_.:-]{8,120}$/
const clientIdPattern = /^[A-Za-z0-9_.:@/+~-]{1,120}$/
const maxSignedInt = 2147483647
const defaultComment = 'Замечаний нет'
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

export class BookpcError extends Error {
  constructor(code, status = 409) {
    super(code)
    this.code = code
    this.status = status
  }
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 && value <= maxSignedInt
}

function parseId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && positiveInteger(Number(value))
    ? Number(value) : null
}

function validateRentalInput(input, operation) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new BookpcError('invalid_body', 400)
  }
  const { computer_id, rental_id, room, comment } = input
  if (!positiveInteger(computer_id)) throw new BookpcError('invalid_computer', 400)
  if (operation === 'rent') {
    if (!Number.isInteger(room) || room < 0 || room > 30) throw new BookpcError('invalid_room', 400)
    return { computer_id, room }
  }
  if (!positiveInteger(rental_id)) throw new BookpcError('invalid_rental', 400)
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > 1000 || comment.includes('\0'))) {
    throw new BookpcError('invalid_comment', 400)
  }
  return { computer_id, rental_id, comment: comment?.trim() || 'Вернул без комментария' }
}

function rentalResponse(row) {
  const start = Number(row.timestart)
  const end = Number(row.timestop)
  return {
    computer_id: Number(row.lapid),
    rental_id: Number(row.id),
    room: Number(row.kab),
    status: end === 0 ? 'active' : 'returned',
    starts_at: new Date(start * 1000).toISOString(),
    ends_at: end >= start && end > 0 ? new Date(end * 1000).toISOString() : null,
  }
}

export function createBookpcRentalService(pool, { now = Date.now, recordBatteryTimes = false } = {}) {
  const seconds = (time) => {
    const value = Math.floor(time / 1000)
    if (!positiveInteger(value)) throw new BookpcError('clock_unavailable', 503)
    return value
  }

  async function transaction(work) {
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      const result = await work(connection)
      await connection.commit()
      return result
    } catch (error) {
      await connection.rollback().catch(() => {})
      if (['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.code)) {
        throw new BookpcError('computer_busy', 503)
      }
      throw error
    } finally {
      connection.release()
    }
  }

  async function lockComputer(connection, computerId) {
    const [rows] = await connection.execute('SELECT id FROM hosts WHERE lapid = ? FOR UPDATE', [computerId])
    if (rows.length === 0) throw new BookpcError('computer_not_registered', 404)
    if (rows.length !== 1) throw new BookpcError('ambiguous_computer')
  }

  async function currentActive(connection, computerId) {
    const [rows] = await connection.execute(
      'SELECT id, userid, lapid, kab, timestart, timestop FROM story WHERE lapid = ? AND timestop = 0 FOR UPDATE',
      [computerId],
    )
    if (rows.length > 1) throw new BookpcError('ambiguous_active_rental')
    return rows[0]
  }

  async function rent(connection, userId, { computer_id, room }, { authorizedAtDevice, viaPortal } = {}) {
    if (computer_id < firstSchoolRentalComputer) throw new BookpcError('computer_not_rentable')
    await lockComputer(connection, computer_id)
    if (viaPortal && await lockAssignment(connection, computer_id)) throw new BookpcError('computer_assigned')
    if (await currentActive(connection, computer_id)) throw new BookpcError('computer_occupied')
    const startMs = now()
    const start = seconds(startMs)
    try {
      const [result] = await connection.execute(
        'INSERT INTO story (userid, lapid, kab, timestart, timestop, komm, autor, pass) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
        [userId, computer_id, room, start, defaultComment, authorizedAtDevice ? 1 : null, randomInt(100000, 1000000)],
      )
      if (recordBatteryTimes) {
        await connection.execute('INSERT INTO bookpc_battery_rental_times (rental_id, start_ms) VALUES (?, ?)',
          [result.insertId, startMs])
      }
      return rentalResponse({ id: result.insertId, lapid: computer_id, kab: room, timestart: start, timestop: 0 })
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') throw new BookpcError('computer_occupied')
      throw error
    }
  }

  async function lockAssignment(connection, id) {
    const [[row]] = await connection.execute('SELECT version FROM bookpc_assignments WHERE lapid = ? FOR UPDATE', [id])
    return row?.version ?? null
  }

  function setPortalAssignment(userId, { computer_id: id, version, assignment }) {
    return transaction(async connection => {
      // Creation and portal rentals serialize on hosts first. Older assignments can outlive that row.
      if (version === null) await lockComputer(connection, id)
      if (await lockAssignment(connection, id) !== version) throw new BookpcError('assignment_changed')
      if (assignment === null) {
        await connection.execute('DELETE FROM bookpc_assignments WHERE lapid = ?', [id])
        return { ok: true, assignment: null }
      }

      const next = randomUUID()
      const values = [assignment.label, assignment.room ?? null, assignment.showInImportant ? 1 : 0, next, userId, id]
      if (version === null) {
        await connection.execute(`INSERT INTO bookpc_assignments
          (label, room, show_in_important, version, updated_by, lapid) VALUES (?, ?, ?, ?, ?, ?)`, values)
      } else {
        await connection.execute(`UPDATE bookpc_assignments SET label = ?, room = ?, show_in_important = ?,
          version = ?, updated_by = ? WHERE lapid = ?`, values)
      }
      return { ok: true, assignment: { id, ...assignment, version: next } }
    })
  }

  async function finishRental(connection, userId, input, { legacy = false, forced = false } = {}) {
    await lockComputer(connection, input.computer_id)
    const active = await currentActive(connection, input.computer_id)
    if (!active) throw new BookpcError('no_active_rental')
    if (!forced && Number(active.userid) !== userId) throw new BookpcError('rental_not_owned', 403)
    if (!legacy && Number(active.id) !== input.rental_id) throw new BookpcError('active_rental_changed')
    const endMs = now()
    const time = seconds(endMs)
    if (time < Number(active.timestart)) throw new BookpcError('rental_starts_in_future')
    const [result] = await connection.execute(
      'UPDATE story SET timestop = ?, komm = COALESCE(?, komm) WHERE id = ? AND lapid = ? AND userid = ? AND timestop = 0',
      [time, forced ? null : input.comment, active.id, input.computer_id, active.userid],
    )
    if (result.affectedRows !== 1) throw new BookpcError('active_rental_changed')
    if (recordBatteryTimes) {
      await connection.execute(`INSERT INTO bookpc_battery_rental_times (rental_id, end_ms) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE end_ms = VALUES(end_ms)`, [active.id, endMs])
    }
    return rentalResponse({ ...active, timestop: time })
  }

  async function execute(operation, identity, input, forced = false) {
    const values = validateRentalInput(input, operation)
    const { actor, requestId, userId, bodyHash } = identity
    return transaction(async (connection) => {
      await connection.execute(
        'INSERT INTO bookpc_harmony_operations (actor, request_id, user_id, action, body_hash) VALUES (?, ?, ?, ?, UNHEX(?)) ' +
        'ON DUPLICATE KEY UPDATE request_id = request_id',
        [actor, requestId, userId, operation, bodyHash],
      )
      const [[entry]] = await connection.execute(
        'SELECT user_id, action, HEX(body_hash) AS body_hash, receipt FROM bookpc_harmony_operations WHERE actor = ? AND request_id = ? FOR UPDATE',
        [actor, requestId],
      )
      if (entry.user_id !== userId || entry.action !== operation || entry.body_hash.toLowerCase() !== bodyHash) {
        throw new BookpcError('request_id_conflict')
      }
      if (entry.receipt) return { receipt: JSON.parse(entry.receipt), replayed: true }

      const rental = operation === 'rent'
        ? await rent(connection, userId, values, { viaPortal: actor === 'mainportal' })
        : await finishRental(connection, userId, values, { forced })
      const receipt = { request_id: requestId, operation, ...rental, ...(forced && { forced: true }) }
      await connection.execute(
        'UPDATE bookpc_harmony_operations SET receipt = ? WHERE actor = ? AND request_id = ?',
        [JSON.stringify(receipt), actor, requestId],
      )
      return { receipt, replayed: false }
    })
  }

  return {
    execute: (operation, identity, input) => execute(operation, identity, input),
    setPortalAssignment,
    forceReturn(identity, input) {
      return execute('return', { ...identity, actor: 'mainportal-admin' }, input, true)
    },
    legacyRent(userId, computerId, room, authorizedAtDevice = false) {
      if (!positiveInteger(userId)) throw new BookpcError('authentication_required', 401)
      const values = validateRentalInput({ computer_id: computerId, room }, 'rent')
      return transaction((connection) => rent(connection, userId, values, { authorizedAtDevice }))
    },
    legacyReturn(userId, computerId, comment, rentalId) {
      if (!positiveInteger(userId)) throw new BookpcError('authentication_required', 401)
      const values = validateRentalInput({ computer_id: computerId, rental_id: rentalId ?? 1, comment }, 'return')
      return transaction((connection) => finishRental(connection, userId, values, { legacy: rentalId == null }))
    },
    async operation(identity, requestId) {
      const [[entry]] = await pool.execute(
        'SELECT receipt FROM bookpc_harmony_operations WHERE actor = ? AND user_id = ? AND request_id = ?',
        [identity.actor, identity.userId, requestId],
      )
      if (!entry?.receipt) throw new BookpcError('operation_not_found', 404)
      return { receipt: JSON.parse(entry.receipt) }
    },
    async rental(identity, rentalId) {
      const [[row]] = await pool.execute(
        'SELECT id, lapid, kab, timestart, timestop FROM story WHERE id = ? AND userid = ?',
        [rentalId, identity.userId],
      )
      if (!row) throw new BookpcError('rental_not_found', 404)
      return { rental: rentalResponse(row) }
    },
  }
}

export function createHarmonyBookpcRouter({ service, secret, ownerId, clientId, now = Date.now }) {
  const router = express.Router()
  const userId = parseId(ownerId)
  const configured = typeof secret === 'string' && /^[\x20-\x7e]{32,256}$/.test(secret) &&
    userId !== null && typeof clientId === 'string' && clientIdPattern.test(clientId)

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!configured) return res.status(503).json({ error: 'bookpc_integration_unavailable' })
    next()
  })
  router.use(express.raw({ type: 'application/json', limit: '8kb', inflate: false }))
  router.use((req, res, next) => {
    const time = req.get('X-Harmony-Timestamp')
    const requestId = req.get('X-Harmony-Request-Id')
    const actor = req.get('X-Harmony-Actor')
    const claimedUser = req.get('X-Harmony-User-Id')
    const signature = req.get('X-Harmony-Signature')
    if (!/^\d{10}$/.test(time ?? '') || Math.abs(Math.floor(now() / 1000) - Number(time)) > 60 ||
        !requestIdPattern.test(requestId ?? '') || actor !== `oauth:${clientId}` ||
        claimedUser !== ownerId || !/^[0-9a-f]{64}$/.test(signature ?? '')) {
      return res.status(401).json({ error: 'invalid_harmony_signature' })
    }
    if (req.method === 'POST' && !Buffer.isBuffer(req.body)) {
      return res.status(415).json({ error: 'json_required' })
    }
    const bodyHash = sha256(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0))
    const signed = [time, requestId, req.method, req.originalUrl, bodyHash, actor, claimedUser].join('\n')
    const expected = createHmac('sha256', secret).update(signed).digest()
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      return res.status(401).json({ error: 'invalid_harmony_signature' })
    }
    req.bookpcIdentity = { actor, requestId, userId, bodyHash }
    next()
  })

  const route = (handler) => async (req, res, next) => {
    try {
      res.json(await handler(req))
    } catch (error) {
      next(error)
    }
  }
  for (const operation of ['rent', 'return']) {
    router.post(`/${operation}`, route((req) => {
      let input
      try {
        input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(req.body))
      } catch {
        throw new BookpcError('invalid_json', 400)
      }
      return service.execute(operation, req.bookpcIdentity, input)
    }))
  }
  router.get('/operations/:requestId', route((req) => {
    if (!requestIdPattern.test(req.params.requestId)) throw new BookpcError('invalid_request_id', 400)
    return service.operation(req.bookpcIdentity, req.params.requestId)
  }))
  router.get('/rentals/:rentalId', route((req) => {
    const rentalId = parseId(req.params.rentalId)
    if (!rentalId) throw new BookpcError('invalid_rental', 400)
    return service.rental(req.bookpcIdentity, rentalId)
  }))
  router.use((_req, res) => res.status(404).json({ error: 'not_found' }))
  router.use((error, _req, res, _next) => {
    if (error instanceof BookpcError) return res.status(error.status).json({ error: error.code })
    if (error.status === 413 || error.status === 415) return res.status(error.status).json({ error: 'invalid_request_body' })
    return res.status(503).json({ error: 'bookpc_unavailable' })
  })
  return router
}
