CREATE TABLE shop_orders_v2 (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  action_id TEXT NOT NULL,
  product_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  state TEXT NOT NULL DEFAULT 'paid' CHECK (state IN ('paid', 'purchasing', 'delivered', 'refunded')),
  handled_by TEXT REFERENCES accounts(id),
  upstream_request_no TEXT UNIQUE,
  supplier_order TEXT UNIQUE,
  card_fingerprint TEXT UNIQUE,
  card_ciphertext TEXT,
  card_iv TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (account_id, action_id),
  CHECK (state <> 'delivered' OR (supplier_order IS NOT NULL AND card_fingerprint IS NOT NULL
    AND card_ciphertext IS NOT NULL AND card_iv IS NOT NULL))
);

INSERT INTO shop_orders_v2 (
  id, account_id, action_id, product_code, product_name, amount_cents, state,
  handled_by, supplier_order, card_fingerprint, card_ciphertext, card_iv,
  created_at, updated_at
)
SELECT
  id, account_id, action_id, product_code, product_name, amount_cents, state,
  handled_by, supplier_order, card_fingerprint, card_ciphertext, card_iv,
  created_at, updated_at
FROM shop_orders;

DROP TABLE shop_orders;
ALTER TABLE shop_orders_v2 RENAME TO shop_orders;

CREATE INDEX shop_orders_by_account ON shop_orders (account_id, created_at DESC);
CREATE INDEX shop_orders_by_state ON shop_orders (state, created_at);

CREATE TRIGGER shop_order_charge
AFTER INSERT ON shop_orders
BEGIN
  UPDATE accounts SET credit_balance = credit_balance - NEW.amount_cents WHERE id = NEW.account_id;
END;

CREATE TRIGGER shop_order_refund
AFTER UPDATE OF state ON shop_orders
WHEN OLD.state IN ('paid', 'purchasing') AND NEW.state = 'refunded'
BEGIN
  UPDATE accounts SET credit_balance = credit_balance + NEW.amount_cents WHERE id = NEW.account_id;
END;
