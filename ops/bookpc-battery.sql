CREATE TABLE IF NOT EXISTS bookpc_battery_agents (
  lapid INT NOT NULL,
  pairing_hash BINARY(32) DEFAULT NULL,
  pairing_expires_ms BIGINT UNSIGNED DEFAULT NULL,
  pairing_installation CHAR(36) CHARACTER SET ascii DEFAULT NULL,
  token_hash BINARY(32) DEFAULT NULL,
  PRIMARY KEY (lapid),
  UNIQUE KEY uq_bookpc_battery_pairing (pairing_hash),
  UNIQUE KEY uq_bookpc_battery_token (token_hash)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bookpc_battery_samples (
  lapid INT NOT NULL,
  sample_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  measured_ms BIGINT UNSIGNED NOT NULL,
  pct TINYINT UNSIGNED DEFAULT NULL,
  ac TINYINT UNSIGNED DEFAULT NULL,
  charging TINYINT UNSIGNED DEFAULT NULL,
  PRIMARY KEY (lapid, sample_id),
  KEY ix_bookpc_battery_time (lapid, measured_ms, sample_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bookpc_battery_rental_times (
  rental_id INT NOT NULL,
  start_ms BIGINT UNSIGNED DEFAULT NULL,
  end_ms BIGINT UNSIGNED DEFAULT NULL,
  PRIMARY KEY (rental_id)
) ENGINE=InnoDB;
