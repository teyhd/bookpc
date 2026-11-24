-- Apply to the BookPC database. Existing duplicate active rows must be resolved before this migration.
ALTER TABLE story
  ADD COLUMN IF NOT EXISTS bookpc_active_lapid INT
    GENERATED ALWAYS AS (CASE WHEN timestop = 0 AND lapid > 0 THEN lapid ELSE NULL END) PERSISTENT,
  ADD UNIQUE INDEX IF NOT EXISTS uq_story_bookpc_active_lapid (bookpc_active_lapid);

CREATE TABLE IF NOT EXISTS bookpc_harmony_operations (
  actor VARBINARY(128) NOT NULL,
  request_id VARBINARY(120) NOT NULL,
  user_id INT NOT NULL,
  action ENUM('rent', 'return') NOT NULL,
  body_hash BINARY(32) NOT NULL,
  receipt JSON DEFAULT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (actor, request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
