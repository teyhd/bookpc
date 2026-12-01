import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { BlockList, isIPv4 } from 'node:net'
import express from 'express'
import { firstSchoolRentalComputer } from './harmony-bookpc.js'

const pairingLifetime = 15 * 60_000
const sampleLifetime = 7 * 24 * 60 * 60_000
const snapshotWindow = 90_000
const historyLimit = 500
const minimumDischargeMs = 10 * 60_000
const registryFreshness = 120_000
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const integerId = value => Number.isInteger(value) && value > 0 && value <= 2147483647
const hash = value => createHash('sha256').update(value).digest()
const secretKey = value => /^[0-9a-f]{64}$/i.test(value ?? '') ? Buffer.from(value, 'hex') : null

function schoolPeerCheck(subnet, server) {
  const [network, prefix, extra] = (subnet ?? '').split('/')
  if (extra !== undefined || !isIPv4(network) || !/^\d{1,2}$/.test(prefix ?? '') ||
      Number(prefix) < 1 || Number(prefix) > 32 || !isIPv4(server ?? '')) {
    return () => false
  }
  const allowed = new BlockList()
  allowed.addSubnet(network, Number(prefix), 'ipv4')
  if (!allowed.check(server, 'ipv4')) return () => false
  return ip => isIPv4(ip ?? '') && ip !== server && allowed.check(ip, 'ipv4')
}

function shortHost(value) {
  if (typeof value !== 'string' || value.length > 253) return ''
  const [label] = value.trim().split('.', 1)
  return /^[\p{L}\p{N}_-]+$/u.test(label) ? label.toLowerCase() : ''
}

class BatteryError extends Error {
  constructor(code, status) {
    super(code)
    this.status = status
  }
}

function sample(row) {
  return row && {
    measuredAt: Number(row.measured_ms),
    percent: row.pct === null ? null : Number(row.pct),
    ac: row.ac === null ? null : Number(row.ac) === 1,
    charging: row.charging === null ? null : Number(row.charging) === 1,
  }
}

const sampleJson = alias => `JSON_OBJECT('measured_ms', ${alias}.measured_ms, 'pct', ${alias}.pct,
  'ac', ${alias}.ac, 'charging', ${alias}.charging)`
function fromJson(value) {
  if (Buffer.isBuffer(value)) value = value.toString('utf8')
  return typeof value === 'string' ? JSON.parse(value) : value
}

// Older desktop clients write second-resolution timestamps directly to story.
// Exclude the ambiguous second at each end when there is no precise boundary.
const rentalBounds = `
  SELECT s.id, s.lapid, s.userid,
    COALESCE(t.start_ms, s.timestart * 1000) AS start_ms,
    COALESCE(t.start_ms, (s.timestart + 1) * 1000) AS from_ms,
    CASE WHEN s.timestop > 0 THEN COALESCE(t.end_ms, s.timestop * 1000) END AS end_ms
  FROM story s LEFT JOIN bookpc_battery_rental_times t ON t.rental_id = s.id
  WHERE `

const returnSamplePredicate = `p.lapid = r.lapid
  AND p.measured_ms >= GREATEST(r.from_ms, CAST(r.end_ms AS SIGNED) - ${snapshotWindow})
  AND p.measured_ms < r.end_ms`

// A rate needs ten minutes of uninterrupted observations with known battery power,
// no charging and a positive drop. Recalibrations and sleep start a new run.
const rentalAnalytics = `
  observations AS (
    SELECT r.id, p.measured_ms, p.sample_id, p.pct, p.ac, p.charging,
      CASE WHEN p.ac = 0 AND p.charging = 0 THEN p.pct END AS unplugged_pct
    FROM rentals r JOIN bookpc_battery_samples p ON p.lapid = r.lapid
      AND p.measured_ms >= r.from_ms AND p.measured_ms < COALESCE(r.end_ms, ?)
  ), neighbors AS (
    SELECT o.*, LAG(measured_ms) OVER ordered AS prev_ms,
      LAG(unplugged_pct) OVER ordered AS prev_pct
    FROM observations o WINDOW ordered AS (PARTITION BY id ORDER BY measured_ms, sample_id)
  ), runs AS (
    SELECT n.*, SUM(CASE WHEN unplugged_pct IS NULL OR prev_pct IS NULL
      OR measured_ms - prev_ms > ${snapshotWindow} OR unplugged_pct > prev_pct THEN 1 ELSE 0 END)
      OVER (PARTITION BY id ORDER BY measured_ms, sample_id ROWS UNBOUNDED PRECEDING) AS run_id
    FROM neighbors n
  ), grouped_runs AS (
    SELECT id, run_id, COUNT(*) AS samples, COUNT(charging) AS known_charging,
      MAX(charging) AS charged, SUM(CASE WHEN ac = 0 AND COALESCE(charging, 0) = 0 THEN 1 ELSE 0 END) AS unplugged,
      MAX(CASE WHEN unplugged_pct IS NOT NULL THEN measured_ms END)
        - MIN(CASE WHEN unplugged_pct IS NOT NULL THEN measured_ms END) AS span_ms,
      MAX(unplugged_pct) - MIN(unplugged_pct) AS drop_pct
    FROM runs GROUP BY id, run_id
  ), totals AS (
    SELECT id, SUM(samples) AS samples, SUM(known_charging) AS known_charging, MAX(charged) AS charged,
      SUM(unplugged) AS unplugged,
      SUM(CASE WHEN span_ms >= ${minimumDischargeMs} AND drop_pct > 0 THEN span_ms ELSE 0 END) AS duration_ms,
      SUM(CASE WHEN span_ms >= ${minimumDischargeMs} AND drop_pct > 0 THEN drop_pct ELSE 0 END) AS drop_pct
    FROM grouped_runs GROUP BY id
  )`

function loadKey(path) {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

export function createBookpcBattery(pool, {
  secret = process.env.BOOKPC_BATTERY_SECRET ?? loadKey('/etc/bookpc/battery.key'),
  lanSubnet = process.env.BOOKPC_BATTERY_LAN_SUBNET,
  lanServer = process.env.BOOKPC_BATTERY_LAN_SERVER,
  now = Date.now,
} = {}) {
  const key = secretKey(secret)
  const schoolPeer = schoolPeerCheck(lanSubnet, lanServer)
  function derive(value) {
    if (!key) throw new BatteryError('pairing_unavailable', 503)
    return createHmac('sha256', key).update(value).digest()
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
      throw error
    } finally {
      connection.release()
    }
  }

  return {
    isSchoolPeer: schoolPeer,

    async issueCode(computerId) {
      if (!integerId(computerId)) throw new BatteryError('invalid_computer', 400)
      const code = randomBytes(6).toString('hex').toUpperCase()
      const pairingHash = derive(`pairing:${code}`)
      const expiresAt = now() + pairingLifetime
      return transaction(async connection => {
        const [hosts] = await connection.execute('SELECT id FROM hosts WHERE lapid = ? FOR UPDATE', [computerId])
        if (hosts.length === 0) throw new BatteryError('computer_not_registered', 404)
        if (hosts.length !== 1) throw new BatteryError('ambiguous_computer', 409)
        await connection.execute(`INSERT INTO bookpc_battery_agents (lapid, pairing_hash, pairing_expires_ms)
          VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE pairing_hash = VALUES(pairing_hash),
          pairing_expires_ms = VALUES(pairing_expires_ms), pairing_installation = NULL`,
        [computerId, pairingHash, expiresAt])
        return { code, expiresAt }
      })
    },

    async pair(input) {
      const code = typeof input?.code === 'string' ? input.code.trim().replaceAll('-', '').toUpperCase() : ''
      const installationId = input?.installationId
      if (!/^[0-9A-F]{12}$/.test(code) || typeof installationId !== 'string' || !guid.test(installationId)) {
        throw new BatteryError('invalid_pairing', 400)
      }
      const installation = installationId.toLowerCase()
      const pairingHash = derive(`pairing:${code}`)
      const token = derive(`agent:${code}:${installation}`).toString('hex')
      return transaction(async connection => {
        const [[agent]] = await connection.execute(`SELECT lapid, pairing_expires_ms, pairing_installation
          FROM bookpc_battery_agents WHERE pairing_hash = ? FOR UPDATE`, [pairingHash])
        if (!agent || agent.pairing_expires_ms <= now() ||
            (agent.pairing_installation && agent.pairing_installation !== installation)) {
          throw new BatteryError('pairing_expired_or_used', 403)
        }
        if (!agent.pairing_installation) {
          await connection.execute('UPDATE bookpc_battery_agents SET pairing_installation = ?, token_hash = ? WHERE lapid = ?',
            [installation, hash(token), agent.lapid])
        }
        return { computerId: Number(agent.lapid), token }
      })
    },

    async enroll(input, peer) {
      if (!schoolPeer(peer)) throw new BatteryError('school_network_required', 403)
      const hostname = shortHost(input?.hostname)
      const computerId = input?.computerId
      if ((!hostname && computerId == null) || (computerId != null && !integerId(computerId))) {
        throw new BatteryError('invalid_device_identity', 400)
      }
      const [hosts] = await pool.query('SELECT lapid, host, ip, times FROM hosts WHERE lapid > 0')
      const identified = computerId == null ? hosts.filter(row => shortHost(row.host) === hostname)
        : hosts.filter(row => Number(row.lapid) === computerId)
      const [device] = identified
      const registeredName = shortHost(device?.host)
      if (identified.length > 1 || (registeredName && registeredName !== hostname)) {
        throw new BatteryError('ambiguous_device_identity', 409)
      }
      const time = now()
      const atPeer = hosts.filter(row => {
        const age = time - Number(row.times) * 1000
        return age >= -60_000 && age <= registryFreshness && String(row.ip ?? '').split(/\s+/).includes(peer)
      })
      if (!device || atPeer.length !== 1 || atPeer[0] !== device ||
          hosts.filter(row => row.lapid === device.lapid).length !== 1) {
        throw new BatteryError('device_not_confirmed', 403)
      }
      return transaction(async connection => {
        await connection.execute(`INSERT INTO bookpc_battery_agents (lapid, auto_token_seed)
          VALUES (?, ?) ON DUPLICATE KEY UPDATE auto_token_seed = COALESCE(auto_token_seed, VALUES(auto_token_seed))`,
        [device.lapid, randomBytes(16)])
        const [[entry]] = await connection.execute('SELECT auto_token_seed FROM bookpc_battery_agents WHERE lapid = ?',
          [device.lapid])
        const token = derive(`lan-agent:${device.lapid}:${entry.auto_token_seed.toString('hex')}`).toString('hex')
        await connection.execute('UPDATE bookpc_battery_agents SET auto_token_hash = ? WHERE lapid = ?',
          [hash(token), device.lapid])
        return { computerId: Number(device.lapid), token }
      })
    },

    async ingest(token, input) {
      if (!token) throw new BatteryError('agent_authentication_required', 401)
      const samples = input?.samples
      if (!Array.isArray(samples) || samples.length < 1 || samples.length > 50) {
        throw new BatteryError('invalid_samples', 400)
      }
      const receivedAt = now()
      for (const row of samples) {
        if (!row || typeof row.id !== 'string' || !guid.test(row.id) ||
            !Number.isSafeInteger(row.measuredAt) || row.measuredAt < 1 || row.measuredAt > receivedAt + 60_000 ||
            (row.percent !== null && (!Number.isInteger(row.percent) || row.percent < 0 || row.percent > 100)) ||
            (row.ac !== null && typeof row.ac !== 'boolean') || (row.charging !== null && typeof row.charging !== 'boolean')) {
          throw new BatteryError('invalid_sample', 400)
        }
      }
      return transaction(async connection => {
        const digest = hash(token)
        const [[agent]] = await connection.execute(`SELECT lapid FROM bookpc_battery_agents
          WHERE token_hash = ? OR auto_token_hash = ? FOR UPDATE`, [digest, digest])
        if (!agent) throw new BatteryError('agent_authentication_required', 401)
        const current = samples.filter(row => row.measuredAt >= receivedAt - sampleLifetime)
        if (current.length) {
          await connection.execute(`INSERT INTO bookpc_battery_samples (lapid, sample_id, measured_ms, pct, ac, charging)
            VALUES ${current.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')} ON DUPLICATE KEY UPDATE sample_id = sample_id`,
          current.flatMap(row => [agent.lapid, row.id.toLowerCase(), row.measuredAt, row.percent, row.ac, row.charging]))
        }
        return { accepted: current.length }
      })
    },

    async status() {
      const [rows] = await pool.execute(`SELECT s.lapid, s.measured_ms, s.pct, s.ac, s.charging
        FROM bookpc_battery_agents a JOIN bookpc_battery_samples s ON s.lapid = a.lapid
        AND s.sample_id = (SELECT p.sample_id FROM bookpc_battery_samples p WHERE p.lapid = a.lapid
          AND p.measured_ms <= ?
          ORDER BY p.measured_ms DESC, p.sample_id DESC LIMIT 1)
        WHERE EXISTS (SELECT 1 FROM hosts h WHERE h.lapid = a.lapid)
        ORDER BY s.lapid`, [now()])
      return { devices: rows.map(row => ({ computerId: Number(row.lapid), ...sample(row) })) }
    },

    async rentalOverview() {
      const asOf = now()
      const cutoff = asOf - 30 * 24 * 60 * 60_000
      const [[active], [lowReturns]] = await Promise.all([
        pool.execute(`WITH rentals AS (${rentalBounds} s.lapid >= ? AND s.timestop = 0)
          SELECT r.*, (SELECT ${sampleJson('p')} FROM bookpc_battery_samples p WHERE p.lapid = r.lapid
            AND p.measured_ms >= r.from_ms AND p.measured_ms <= ?
            ORDER BY p.measured_ms DESC, p.sample_id DESC LIMIT 1) AS battery
          FROM rentals r ORDER BY r.start_ms, r.lapid, r.id`, [firstSchoolRentalComputer, asOf]),
        pool.execute(`WITH rentals AS (${rentalBounds} s.lapid >= ? AND s.timestop >= ?), snapshots AS (
          SELECT r.*, p.measured_ms, p.pct, p.ac, p.charging FROM rentals r
          LEFT JOIN bookpc_battery_samples p ON p.lapid = r.lapid AND p.sample_id = (
            SELECT p.sample_id FROM bookpc_battery_samples p WHERE ${returnSamplePredicate}
            ORDER BY p.measured_ms DESC, p.sample_id DESC LIMIT 1)
          WHERE r.end_ms BETWEEN ? AND ?), low_returns AS (
          SELECT * FROM snapshots WHERE pct < 10 ORDER BY end_ms DESC, id DESC LIMIT 100)
          SELECT coverage.*, l.* FROM (SELECT COUNT(*) AS total, COUNT(pct) AS measured FROM snapshots) coverage
          LEFT JOIN low_returns l ON 1=1 ORDER BY l.end_ms DESC, l.id DESC`,
        [firstSchoolRentalComputer, Math.floor(cutoff / 1000), cutoff, asOf]),
      ])
      const ids = row => ({ computerId: Number(row.lapid), rentalId: Number(row.id), userId: Number(row.userid) })
      return {
        active: active.map(row => ({ ...ids(row), startedAt: Number(row.start_ms), battery: sample(fromJson(row.battery)) })),
        lowReturns: lowReturns.filter(row => row.id != null).map(row => ({ ...ids(row), returnedAt: Number(row.end_ms), battery: sample(row) })),
        returnCoverage: { total: Number(lowReturns[0].total), measured: Number(lowReturns[0].measured) },
      }
    },

    async summaries(computerId) {
      const [rows] = await pool.execute(`WITH rentals AS (${rentalBounds} s.lapid = ?), ${rentalAnalytics}
        SELECT r.id, r.end_ms, a.samples, a.known_charging, a.charged, a.unplugged, a.duration_ms, a.drop_pct,
          (SELECT ${sampleJson('p')} FROM bookpc_battery_samples p
           WHERE p.lapid = r.lapid AND p.measured_ms BETWEEN CAST(r.start_ms AS SIGNED) - ? AND r.start_ms
           ORDER BY p.measured_ms DESC, p.sample_id DESC LIMIT 1) AS start_sample,
          (SELECT ${sampleJson('p')} FROM bookpc_battery_samples p
           WHERE ${returnSamplePredicate}
           ORDER BY p.measured_ms DESC, p.sample_id DESC LIMIT 1) AS return_sample
        FROM rentals r LEFT JOIN totals a ON a.id = r.id`, [computerId, now(), snapshotWindow])
      return new Map(rows.map(row => {
        const duration = Number(row.duration_ms)
        const drop = Number(row.drop_pct)
        return [Number(row.id), {
          start: sample(fromJson(row.start_sample)),
          returned: sample(fromJson(row.return_sample)),
          returnedAt: row.end_ms === null ? null : Number(row.end_ms),
          sampleCount: Number(row.samples), chargingSampleCount: Number(row.known_charging), charged: Number(row.charged) === 1,
          unpluggedSampleCount: Number(row.unplugged),
          discharge: duration > 0 ? { percentPerHour: drop * 3_600_000 / duration, minutes: duration / 60_000, dropPercent: drop } : null,
        }]
      }))
    },

    async history(rentalId) {
      if (!integerId(rentalId)) throw new BatteryError('invalid_rental', 400)
      const [[rental]] = await pool.execute(`${rentalBounds} s.id = ? AND s.lapid >= ?`, [rentalId, firstSchoolRentalComputer])
      if (!rental) throw new BatteryError('rental_not_found', 404)
      const [rows] = await pool.execute(`SELECT measured_ms, pct, ac, charging FROM bookpc_battery_samples
        WHERE lapid = ? AND measured_ms >= ? AND measured_ms < ?
        ORDER BY measured_ms DESC, sample_id DESC LIMIT ${historyLimit + 1}`,
      [rental.lapid, rental.from_ms, rental.end_ms ?? now()])
      return { samples: rows.slice(0, historyLimit).reverse().map(sample), truncated: rows.length > historyLimit }
    },
  }
}

export function createBookpcBatteryRouters(battery, { gatewaySecret = loadKey('/etc/bookpc/battery-lan.key'), getRentalOverview } = {}) {
  const agent = express.Router()
  const browser = express.Router()
  const json = express.json({ limit: '16kb', inflate: false })
  const lanKey = secretKey(gatewaySecret)
  const requireSchoolGateway = (req, res, next) => {
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    const claim = secretKey(req.get('X-BookPC-LAN-Proof'))
    const peer = req.get('X-BookPC-LAN-Peer')
    if (!loopback || !lanKey || !claim || !timingSafeEqual(lanKey, claim) || !battery.isSchoolPeer(peer)) {
      return res.status(403).json({ error: 'school_network_required' })
    }
    req.batteryPeer = peer
    next()
  }
  const respond = handler => async (req, res, next) => {
    try {
      res.json(await handler(req))
    } catch (error) {
      next(error)
    }
  }
  const errors = (error, req, res, next) => {
    if (res.headersSent) return next(error)
    if (error instanceof BatteryError) return res.status(error.status).json({ error: error.message })
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'body_too_large' })
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' })
    if (error.type === 'encoding.unsupported') return res.status(415).json({ error: 'unsupported_encoding' })
    console.error('BookPC battery:', error.code ?? error.name)
    res.status(503).json({ error: 'battery_unavailable' })
  }
  const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  }
  const requireRole = role => (req, res, next) => {
    if (!req.session?.user?.id) return res.status(401).json({ error: 'authentication_required' })
    if (!(Number(req.session.user.right) >= role)) return res.status(403).json({ error: 'forbidden' })
    next()
  }
  const attempts = new Map()
  let nextCleanup = 0
  const limitPairing = (req, res, next) => {
    const time = Date.now()
    if (time >= nextCleanup) {
      for (const [ip, attempt] of attempts) if (attempt.until <= time) attempts.delete(ip)
      nextCleanup = time + 60_000
    }
    const previous = attempts.get(req.ip)
    const attempt = previous?.until > time ? previous : { count: 0, until: time + 60_000 }
    if (attempt.count >= 60 || (!previous && attempts.size >= 10_000)) {
      return res.set('Retry-After', '60').status(429).json({ error: 'too_many_attempts' })
    }
    attempt.count++
    attempts.set(req.ip, attempt)
    next()
  }

  agent.use(noStore)
  agent.post('/pair', limitPairing, json, respond(req => battery.pair(req.body)))
  agent.post('/enroll', requireSchoolGateway, limitPairing, json, respond(req => battery.enroll(req.body, req.batteryPeer)))
  agent.post('/samples', json, respond(req => battery.ingest(/^Bearer ([0-9a-f]{64})$/.exec(req.get('Authorization') ?? '')?.[1], req.body)))
  agent.use(errors)

  browser.use(noStore)
  browser.get('/status', requireRole(1), respond(() => battery.status()))
  browser.get('/history/:rentalId', requireRole(5), respond(req => battery.history(Number(req.params.rentalId))))
  if (getRentalOverview) {
    browser.get('/rental-overview', requireRole(5), respond(() => getRentalOverview()))
  }
  browser.post('/pairing', requireRole(5), (req, res, next) => {
    if (req.get('X-Requested-With') !== 'XMLHttpRequest' || req.get('Sec-Fetch-Site') === 'cross-site') {
      return res.status(403).json({ error: 'forbidden' })
    }
    next()
  }, json, respond(req => battery.issueCode(req.body?.computerId)))
  browser.use(errors)
  return { agent, browser }
}
