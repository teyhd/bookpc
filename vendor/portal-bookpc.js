import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import express from 'express'
import { BookpcError, firstSchoolRentalComputer } from './harmony-bookpc.js'

export const portalBookpcPath = '/internal/integrations/harmony/bookpc-portal'
const firstRentableComputer = 15
const firstExcludedComputer = 102
const lastExcludedComputer = 104
const portalAdminRole = 5

const excludedComputer = id => id >= firstExcludedComputer && id <= lastExcludedComputer

function validText(value, limit) {
  return typeof value === 'string' && value.trim() !== '' && [...value.trim()].length <= limit &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
}

function parseAssignment(input) {
  const { computer_id: id, version, assignment } = input ?? {}
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) throw new BookpcError('invalid_computer', 400)
  if (version === null) {
    if (assignment === null) throw new BookpcError('invalid_assignment_version', 400)
    if (excludedComputer(id)) throw new BookpcError('computer_not_registered', 404)
    if (id < firstRentableComputer) throw new BookpcError('computer_not_rentable')
  } else if (!validText(version, 100)) {
    throw new BookpcError('invalid_assignment_version', 400)
  }
  if (assignment === null) return { computer_id: id, version, assignment }
  if (!assignment || typeof assignment !== 'object' || Array.isArray(assignment) ||
      Object.keys(assignment).some(key => !['label', 'room', 'showInImportant'].includes(key))) {
    throw new BookpcError('invalid_assignment', 400)
  }
  const { label, room, showInImportant } = assignment
  if (!validText(label, 100)) throw new BookpcError('invalid_assignment_label', 400)
  if (room !== undefined && !validText(room, 60)) throw new BookpcError('invalid_assignment_room', 400)
  if ((showInImportant !== undefined && typeof showInImportant !== 'boolean') || (showInImportant && !room)) {
    throw new BookpcError('invalid_assignment_visibility', 400)
  }
  return {
    computer_id: id, version,
    assignment: { label: label.trim(), ...(room && { room: room.trim() }), ...(showInImportant && { showInImportant }) },
  }
}

async function readAssignments(inventory, admin) {
  if (!admin) {
    const [ids] = await inventory.execute('SELECT lapid AS id FROM bookpc_assignments ORDER BY lapid')
    return ids.map(({ id }) => ({ id }))
  }
  const [rows] = await inventory.execute(
    'SELECT lapid AS id, label, room, show_in_important, version FROM bookpc_assignments ORDER BY lapid',
  )
  return rows.map(({ id, label, room, show_in_important, version }) => ({
    id, label, ...(room && { room }), ...(Number(show_in_important) && { showInImportant: true }), version,
  }))
}

function loadPortalKey() {
  try {
    return readFileSync('/etc/platonportal/bookpc.key', 'utf8').trim()
  } catch {
    return ''
  }
}

export function createPortalBookpcRouter({ rentals, inventory, accounts, secret = process.env.MAINPORTAL_BOOKPC_SECRET ?? loadPortalKey() }) {
  const router = express.Router()
  const key = /^[0-9a-f]{64}$/.test(secret ?? '') ? Buffer.from(secret, 'hex') : null
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.get('Authorization') ?? '')?.[1]
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    if (!loopback || !key || !token || !timingSafeEqual(key, Buffer.from(token, 'hex'))) {
      return res.status(401).json({ error: 'portal_authentication_required' })
    }
    const id = req.get('X-Portal-User-Id') ?? ''
    const userId = Number(id)
    if (!/^[1-9][0-9]{0,9}$/.test(id) || userId > 2147483647) {
      return res.status(401).json({ error: 'portal_authentication_required' })
    }
    try {
      const [[user]] = await accounts.execute(`SELECT EXISTS (
          SELECT 1 FROM rights admin_right JOIN srvs portal ON portal.id = admin_right.srv_id
          WHERE admin_right.usr_id = u.id AND portal.name = 'portal' AND admin_right.role_id = ?
        ) AS portalAdmin FROM users u
        JOIN rights r ON r.usr_id = u.id JOIN srvs s ON s.id = r.srv_id
        WHERE u.id = ? AND u.status = 1 AND u.lifecycle_state = 'active'
          AND s.name = 'bookpc' AND r.role_id >= 1 LIMIT 1`, [portalAdminRole, userId])
      if (!user) return res.status(403).json({ error: 'bookpc_access_denied' })
      req.bookpcUserId = userId
      req.bookpcIsAdmin = Number(user.portalAdmin) === 1
      next()
    } catch (error) {
      next(error)
    }
  })

  const route = handler => async (req, res, next) => {
    try {
      res.json(await handler(req))
    } catch (error) {
      next(error)
    }
  }

  router.get('/', route(async req => {
    const userId = req.bookpcUserId
    const [rows] = await inventory.execute(`SELECT h.lapid AS computerId, h.instances,
        s.id AS rentalId, s.userid AS renterId, s.kab AS room, s.timestart AS startedAt,
        s.komm AS comment, s.activeCount,
        CASE WHEN s.timestop = 0 AND s.userid = ? THEN s.pass END AS ownPin
      FROM (SELECT lapid, COUNT(*) AS instances FROM hosts
        WHERE lapid >= ? AND lapid NOT BETWEEN ? AND ? GROUP BY lapid) h
      LEFT JOIN (
        SELECT id, lapid, userid, kab, timestart, timestop, komm, pass,
          SUM(timestop = 0) OVER (PARTITION BY lapid) AS activeCount,
          ROW_NUMBER() OVER (PARTITION BY lapid ORDER BY (timestop = 0) DESC, timestart DESC, id DESC) AS position
        FROM story
      ) s ON s.lapid = h.lapid AND s.position = 1
      ORDER BY h.lapid`, [userId, firstSchoolRentalComputer, firstExcludedComputer, lastExcludedComputer])
    const ids = [...new Set(rows.map(row => row.renterId).filter(Boolean))]
    const [names] = ids.length ? await accounts.query('SELECT id, name FROM users WHERE id IN (?)', [ids]) : [[]]
    const renters = new Map(names.map(person => [person.id, person.name]))
    const devices = rows.map(row => {
      const state = Number(row.instances) !== 1 || Number(row.activeCount) > 1 ? 'unknown'
        : Number(row.activeCount) === 1 ? 'occupied' : 'free'
      const own = state === 'occupied' && Number(row.renterId) === userId
      const canForceReturn = req.bookpcIsAdmin && state === 'occupied' && !own
      return {
        id: row.computerId, state, own, canForceReturn, rentable: row.computerId >= firstRentableComputer,
        rental: row.rentalId && state !== 'unknown' ? {
          id: own || canForceReturn ? row.rentalId : undefined,
          room: row.room,
          startedAt: row.startedAt > 0 ? new Date(row.startedAt * 1000).toISOString() : null,
          renter: renters.get(row.renterId) ?? null,
          comment: row.comment,
          pin: own && row.ownPin ? String(row.ownPin) : undefined,
        } : null,
      }
    })
    if (req.get('X-Portal-Assignments') !== '1') return { devices }
    const assignments = await readAssignments(inventory, req.bookpcIsAdmin)
    return { devices, assignments, canManageAssignments: req.bookpcIsAdmin }
  }))

  router.use(express.raw({ type: 'application/json', limit: '8kb', inflate: false }))
  for (const operation of ['rent', 'return', 'force-return', 'assignment']) {
    router.post(`/${operation}`, route(req => {
      if ((operation === 'force-return' || operation === 'assignment') && !req.bookpcIsAdmin) {
        throw new BookpcError('portal_admin_required', 403)
      }
      const requestId = req.get('X-Portal-Request-Id') ?? ''
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
        throw new BookpcError('invalid_request_id', 400)
      }
      if (!Buffer.isBuffer(req.body)) throw new BookpcError('json_required', 415)
      let input
      try {
        input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(req.body))
      } catch {
        throw new BookpcError('invalid_json', 400)
      }
      if (operation === 'assignment') {
        return rentals.setPortalAssignment(req.bookpcUserId, parseAssignment(input))
      }
      const computerId = input?.computer_id
      if (Number.isInteger(computerId) && excludedComputer(computerId)) {
        throw new BookpcError('computer_not_registered', 404)
      }
      if (operation === 'rent' && Number.isInteger(computerId) && computerId > 0 && computerId < firstRentableComputer) {
        throw new BookpcError('computer_not_rentable', 409)
      }
      if (operation === 'rent' && (!Number.isInteger(input?.room) || input.room < 0 || (input.room > 27 && input.room !== 30))) {
        throw new BookpcError('invalid_room', 400)
      }
      const identity = {
        actor: 'mainportal', userId: req.bookpcUserId, requestId,
        bodyHash: createHash('sha256').update(req.body).digest('hex'),
      }
      return operation === 'force-return' ? rentals.forceReturn(identity, input) : rentals.execute(operation, identity, input)
    }))
  }
  router.use((_req, res) => res.status(404).json({ error: 'not_found' }))
  router.use((error, _req, res, _next) => {
    if (error instanceof BookpcError) return res.status(error.status).json({ error: error.code })
    if (error.status === 413 || error.status === 415) return res.status(error.status).json({ error: 'invalid_request_body' })
    return res.status(503).json({ error: 'bookpc_unavailable' })
  })
  return router
}
