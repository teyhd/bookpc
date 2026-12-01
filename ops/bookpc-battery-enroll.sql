ALTER TABLE bookpc_battery_agents
  ADD COLUMN IF NOT EXISTS auto_token_seed BINARY(16) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS auto_token_hash BINARY(32) DEFAULT NULL,
  ADD UNIQUE INDEX IF NOT EXISTS uq_bookpc_battery_auto_token (auto_token_hash);
