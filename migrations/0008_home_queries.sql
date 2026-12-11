-- Favoritas que aparecem como cards na tela Início
ALTER TABLE saved_queries ADD COLUMN show_on_home INTEGER NOT NULL DEFAULT 0;
