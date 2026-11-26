-- ============================================================================
-- DOIS NUMEROS DE WHATSAPP (segunda instancia da UAZAPI)
--
-- Numero 1 continua exatamente como hoje (Secrets UAZAPI_* + whatsapp_settings).
-- Numero 2 fica cadastrado na tabela whatsapp_numeros (tela Configuracoes).
-- Cada contato conversa sempre pelo mesmo numero (whatsapp_numero_contato).
-- Script seguro para rodar mais de uma vez. Nao apaga nada.
-- ============================================================================

-- 1) Cadastro do Numero 2
CREATE TABLE IF NOT EXISTS whatsapp_numeros (
  numero smallint PRIMARY KEY CHECK (numero IN (1, 2)),
  apelido text NOT NULL DEFAULT '',
  api_url text NOT NULL DEFAULT '',
  api_token text NOT NULL DEFAULT '',
  ativo boolean NOT NULL DEFAULT false,
  atualizado_em timestamptz NOT NULL DEFAULT now()
);

INSERT INTO whatsapp_numeros (numero, apelido, ativo)
VALUES (2, 'Numero 2', false)
ON CONFLICT (numero) DO NOTHING;

ALTER TABLE whatsapp_numeros ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "whatsapp_numeros_select" ON whatsapp_numeros;
CREATE POLICY "whatsapp_numeros_select" ON whatsapp_numeros FOR SELECT USING (true);

DROP POLICY IF EXISTS "whatsapp_numeros_update" ON whatsapp_numeros;
CREATE POLICY "whatsapp_numeros_update" ON whatsapp_numeros FOR UPDATE USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "whatsapp_numeros_insert" ON whatsapp_numeros;
CREATE POLICY "whatsapp_numeros_insert" ON whatsapp_numeros FOR INSERT WITH CHECK (true);

-- 2) Por qual numero cada contato conversa (sem linha = Numero 1)
CREATE TABLE IF NOT EXISTS whatsapp_numero_contato (
  telefone text PRIMARY KEY,
  numero smallint NOT NULL DEFAULT 1 CHECK (numero IN (1, 2)),
  atualizado_em timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE whatsapp_numero_contato ENABLE ROW LEVEL SECURITY;

-- O painel so le (etiqueta Nº 1 / Nº 2 e envio manual). Quem grava sao as Edge Functions.
DROP POLICY IF EXISTS "whatsapp_numero_contato_select" ON whatsapp_numero_contato;
CREATE POLICY "whatsapp_numero_contato_select" ON whatsapp_numero_contato FOR SELECT USING (true);

-- 3) Escolha do numero na campanha: '1', '2' ou 'alternar'
ALTER TABLE campanhas ADD COLUMN IF NOT EXISTS numero_envio text NOT NULL DEFAULT '1';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campanhas_numero_envio_check') THEN
    ALTER TABLE campanhas ADD CONSTRAINT campanhas_numero_envio_check CHECK (numero_envio IN ('1', '2', 'alternar'));
  END IF;
END $$;

-- 4) Numero usado no primeiro contato de cada formando da campanha (vazio = Numero 1)
ALTER TABLE contatos_campanha ADD COLUMN IF NOT EXISTS numero_whatsapp smallint;

-- 5) Aquecimento proprio do Numero 2 (limite diario comeca baixo e sobe por semana)
ALTER TABLE envio_config ADD COLUMN IF NOT EXISTS aquecimento_inicio_n2 date;

SELECT 'ok' AS resultado;
