import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

// Create and verify off to the side. Never merge into or overwrite a live table.
const createStaging = `CREATE TABLE bookpc_assignments_staging (
  lapid INT NOT NULL PRIMARY KEY CHECK (lapid > 0),
  label VARCHAR(100) NOT NULL CHECK (CHAR_LENGTH(TRIM(label)) > 0),
  room VARCHAR(60) DEFAULT NULL CHECK (room IS NULL OR CHAR_LENGTH(TRIM(room)) > 0),
  show_in_important TINYINT NOT NULL DEFAULT 0 CHECK (
    show_in_important = 0 OR (show_in_important = 1 AND room IS NOT NULL)
  ),
  version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  updated_by INT DEFAULT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`

function legacyRows(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw Error('invalid_source')
  const rows = Object.entries(source)
  if (!rows.length) throw Error('empty_source')
  return rows.map(([key, label]) => {
    if (!/^[1-9][0-9]{0,9}$/.test(key) || Number(key) > 2147483647 ||
        typeof label !== 'string' || label !== label.trim() || !label || [...label].length > 100 ||
        /[\p{Cc}\p{Cs}\uFFFD]/u.test(label)) throw Error('invalid_source')
    return [Number(key), label, randomUUID()]
  })
}

export async function migrateAssignments(pool, source, mode = 'preview') {
  if (!['preview', 'verify', 'apply'].includes(mode)) throw Error('invalid_mode')
  const data = legacyRows(source)
  const [tables] = await pool.query(`SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name IN ('bookpc_assignments', 'bookpc_assignments_staging')`)
  const live = tables.find(t => t.TABLE_NAME === 'bookpc_assignments')
  if (tables.some(t => t.TABLE_NAME === 'bookpc_assignments_staging')) throw Error('inspect_staging')
  if (live && (live.ENGINE !== 'InnoDB' || !live.TABLE_COLLATION.startsWith('utf8mb4_'))) throw Error('wrong_table')

  function verify(rows) {
    if (rows.length !== data.length || rows.some((row, i) =>
      row.lapid !== data[i][0] || row.label !== data[i][1] || !row.version ||
      row.room !== null || row.show_in_important !== 0 || row.updated_by !== null)) throw Error('data_mismatch')
  }

  if (!live) {
    if (mode === 'verify') throw Error('table_missing')
    if (mode === 'preview') return { status: 'pending', count: data.length }
    await pool.query(createStaging)
    await pool.query('INSERT INTO bookpc_assignments_staging (lapid, label, version) VALUES ?', [data])
    verify((await pool.query('SELECT * FROM bookpc_assignments_staging ORDER BY lapid'))[0])
    await pool.query('RENAME TABLE bookpc_assignments_staging TO bookpc_assignments')
  }
  verify((await pool.query('SELECT * FROM bookpc_assignments ORDER BY lapid'))[0])
  return { status: 'verified', count: data.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let pool
  try {
    const { default: dotenv } = await import('dotenv')
    dotenv.config({ quiet: true })
    const { bookpcPool } = await import('../vendor/db.js')
    pool = bookpcPool
    const text = await readFile('/etc/platonportal/bookpc-assignments.json', 'utf8')
    console.log(await migrateAssignments(pool, JSON.parse(text), process.argv[2]))
  } catch (error) {
    // SQL and JSON parser errors can contain private names.
    console.error('Assignment migration failed:', error.code ?? (/^[a-z_]+$/.test(error.message) ? error.message : 'check_failed'))
    process.exitCode = 1
  } finally {
    await pool?.end()
  }
}
