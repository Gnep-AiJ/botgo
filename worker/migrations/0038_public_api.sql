ALTER TABLE upstream_leases ADD COLUMN api_key_id TEXT;
CREATE INDEX upstream_leases_key_active ON upstream_leases(api_key_id, state, expires_at);

DROP TRIGGER upstream_lease_limits;
CREATE TRIGGER upstream_lease_limits BEFORE INSERT ON upstream_leases
WHEN NEW.state='active' BEGIN
  SELECT RAISE(ABORT,'API_KEY_CONCURRENCY_LIMIT') WHERE
    NEW.api_key_id IS NOT NULL AND
    (SELECT COUNT(*) FROM upstream_leases
     WHERE api_key_id=NEW.api_key_id AND state='active' AND expires_at>CURRENT_TIMESTAMP) >= 5;
  SELECT RAISE(ABORT,'ACCOUNT_CONCURRENCY_LIMIT') WHERE
    NEW.api_key_id IS NULL AND
    (SELECT COUNT(*) FROM upstream_leases
     WHERE account_id=NEW.account_id AND api_key_id IS NULL AND state='active' AND expires_at>CURRENT_TIMESTAMP) >= 2;
  SELECT RAISE(ABORT,'UPSTREAM_CAPACITY_LIMIT') WHERE
    (SELECT COUNT(*) FROM upstream_leases
     WHERE profile_id=NEW.profile_id AND state='active' AND expires_at>CURRENT_TIMESTAMP) >=
    (SELECT max_concurrency FROM upstream_profiles WHERE id=NEW.profile_id);
END;

CREATE TRIGGER public_api_key_limit BEFORE INSERT ON api_keys
WHEN NEW.scope='public_api' AND NEW.revoked_at IS NULL BEGIN
  SELECT RAISE(ABORT,'API_KEY_LIMIT_REACHED') WHERE
    (SELECT COUNT(*) FROM api_keys
     WHERE account_id=NEW.account_id AND scope='public_api' AND revoked_at IS NULL) >= 5;
END;
