-- Contas com múltiplas moedas (substitui a "moeda da conta" da migration 0005)
-- Uma conta com multi_currency = 1 tem saldos em BRL, EUR e USD ao mesmo tempo.
ALTER TABLE accounts ADD COLUMN multi_currency INTEGER NOT NULL DEFAULT 0;
-- saldos iniciais nas outras moedas: {"EUR": {"amount": 10000, "brl": 62000}, "USD": {...}}
ALTER TABLE accounts ADD COLUMN initial_balances TEXT;
-- moeda do lançamento (NULL = real). foreign_amount/fx_rate só existem quando a moeda não é real.
ALTER TABLE transactions ADD COLUMN currency TEXT;
ALTER TABLE accounts DROP COLUMN currency;
ALTER TABLE accounts DROP COLUMN initial_balance_foreign;
