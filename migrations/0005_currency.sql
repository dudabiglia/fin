-- Contas internacionais: moeda da conta e valores originais na moeda
ALTER TABLE accounts ADD COLUMN currency TEXT NOT NULL DEFAULT 'BRL';          -- BRL, EUR, USD
ALTER TABLE accounts ADD COLUMN initial_balance_foreign INTEGER NOT NULL DEFAULT 0; -- centavos na moeda da conta
ALTER TABLE transactions ADD COLUMN foreign_amount INTEGER;                     -- centavos na moeda da conta
ALTER TABLE transactions ADD COLUMN fx_rate REAL;                               -- R$ por 1 unidade da moeda
