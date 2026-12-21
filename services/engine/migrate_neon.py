"""Migración aditiva e idempotente para Neon PostgreSQL.

Agrega las columnas y tablas necesarias para Regrow Trade Terminal sin alterar
ni borrar ningún dato existente de trading-journal.
"""

import psycopg
from config import DATABASE_URL, logger

STATEMENTS = [
    "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_binance_synced BOOLEAN DEFAULT FALSE;",
    "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS exchange VARCHAR(24) DEFAULT 'MANUAL';",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'MANUAL';",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS external_cycle_id VARCHAR(64);",
    "CREATE UNIQUE INDEX IF NOT EXISTS trades_external_cycle_id_idx ON trades (external_cycle_id) WHERE external_cycle_id IS NOT NULL;",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS rebuy_count INTEGER DEFAULT 0;",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS commission NUMERIC;",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS funding_fee NUMERIC;",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS notes TEXT;",
    "ALTER TABLE trades ADD COLUMN IF NOT EXISTS tags TEXT;",
    "CREATE TABLE IF NOT EXISTS engine_sync_receipts (event_id TEXT PRIMARY KEY);",
    """
    CREATE INDEX IF NOT EXISTS trades_user_account_effective_date_idx
    ON trades (user_id, account_id, (coalesce(exit_date, entry_date)));
    """,
    """
    CREATE TABLE IF NOT EXISTS trade_events (
        id SERIAL PRIMARY KEY,
        trade_id INTEGER NOT NULL REFERENCES trades(id) ON DELETE CASCADE,
        event_type VARCHAR(32) NOT NULL,
        price NUMERIC,
        qty NUMERIC,
        details TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
    );
    """,
    """
    CREATE TABLE IF NOT EXISTS market_alerts (
        id SERIAL PRIMARY KEY,
        symbol VARCHAR(20) NOT NULL,
        alert_type VARCHAR(24) NOT NULL,
        var_30m NUMERIC,
        var_2m NUMERIC,
        quote_volume NUMERIC NOT NULL,
        price NUMERIC NOT NULL,
        vet_bucket VARCHAR(32) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
    );
    """,
]


def run():
    if not DATABASE_URL:
        raise SystemExit("DATABASE_URL no configurado en services/engine/.env")
    with psycopg.connect(DATABASE_URL, connect_timeout=15) as conn:
        with conn.cursor() as cur:
            for sql in STATEMENTS:
                cur.execute(sql)
        conn.commit()
    logger.info("Migración aditiva de Neon PostgreSQL aplicada correctamente.")


if __name__ == "__main__":
    run()
