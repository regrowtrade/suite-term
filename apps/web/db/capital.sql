-- Aplicar antes de desplegar la web. No modifica los importes del diario.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS target_balance numeric(14,2);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS capital_version integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS capital_movements (
  id serial PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  occurred_at timestamptz NOT NULL,
  note varchar(240) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz
);
CREATE INDEX IF NOT EXISTS capital_movements_account_date_idx
  ON capital_movements(account_id, occurred_at, id);
