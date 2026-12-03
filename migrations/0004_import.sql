-- Marca os lançamentos que vieram de uma importação de CSV (permite desfazer a importação inteira)
ALTER TABLE transactions ADD COLUMN import_id TEXT;
CREATE INDEX idx_tx_import ON transactions (import_id);
