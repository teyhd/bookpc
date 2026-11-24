import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import express from 'express'
import { BookpcError } from './harmony-bookpc.js'

export const portalBookpcPath = '/internal/integrations/harmony/bookpc-portal'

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
      const [[user]] = await accounts.execute(`SELECT 1 FROM users u
        JOIN rights r ON r.usr_id = u.id JOIN srvs s ON s.id = r.srv_id
        WHERE u.id = ? AND u.status = 1 AND u.lifecycle_state = 'active'
          AND s.name = 'bookpc' AND r.role_id >= 1 LIMIT 1`, [userId])
      if (!user) return res.status(403).json({ error: 'bookpc_access_denied' })
      req.bookpcUserId = userId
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
      FROM (SELECT lapid, COUNT(*) AS instances FROM hosts WHERE lapid > 0 GROUP BY lapid) h
      LEFT JOIN (
        SELECT id, lapid, userid, kab, timestart, timestop, komm, pass,
          SUM(timestop = 0) OVER (PARTITION BY lapid) AS activeCount,
          ROW_NUMBER() OVER (PARTITION BY lapid ORDER BY (timestop = 0) DESC, timestart DESC, id DESC) AS position
        FROM story
      ) s ON s.lapid = h.lapid AND s.position = 1
      ORDER BY h.lapid`, [userId])
    const ids = [...new Set(rows.map(row => row.renterId).filter(Boolean))]
    const [names] = ids.length ? await accounts.query('SELECT id, name FROM users WHERE id IN (?)', [ids]) : [[]]
    const renters = new Map(names.map(person => [person.id, person.name]))
    const devices = rows.map(row => {
      const state = Number(row.instances) !== 1 || Number(row.activeCount) > 1 ? 'unknown'
        : Number(row.activeCount) === 1 ? 'occupied' : 'free'
      const own = state === 'occupied' && Number(row.renterId) === userId
      return {
        id: row.computerId, state, own,
        rental: row.rentalId && state !== 'unknown' ? {
          id: own ? row.rentalId : undefined,
          room: row.room,
          startedAt: row.startedAt > 0 ? new Date(row.startedAt * 1000).toISOString() : null,
          renter: renters.get(row.renterId) ?? null,
          comment: row.comment,
          pin: own && row.ownPin ? String(row.ownPin) : undefined,
        } : null,
      }
    })
    return { devices }
  }))

  router.use(express.raw({ type: 'application/json', limit: '8kb', inflate: false }))
  for (const operation of ['rent', 'return']) {
    router.post(`/${operation}`, route(req => {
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
      if (operation === 'rent' && (!Number.isInteger(input?.room) || input.room < 0 || (input.room > 27 && input.room !== 30))) {
        throw new BookpcError('invalid_room', 400)
      }
      return rentals.execute(operation, {
        actor: 'mainportal', userId: req.bookpcUserId, requestId,
        bodyHash: createHash('sha256').update(req.body).digest('hex'),
      }, input)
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
