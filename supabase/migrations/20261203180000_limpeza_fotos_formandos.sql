/*
# Limpeza automatica das fotos sincronizadas (Meus Albuns) + sincronizacao so de quem esta nas campanhas

1. contatos_campanha.fotos_limpas_em: quando as fotos daquele formando foram apagadas
   (a IA/resgate nao tenta mais enviar foto e nao dispara alerta para ele)
2. resgate_config: prazos da limpeza (editaveis no painel)
   - fotos_limpar_dias_envio  (padrao 10): dias apos o envio da foto ao formando
   - fotos_limpar_dias_inicio (padrao 5):  dias apos o inicio da campanha para o formando
   As fotos do formando sao apagadas quando AS DUAS condicoes forem atingidas.
   Tambem sao apagadas as fotos de quem comprou, nao tem interesse, esta em campanha
   concluida ou nao esta em nenhuma campanha de venda.
3. Indice em contatos_campanha.meusalbuns_aluno (ligacao formando <-> fotos)
4. Cron diario (01:20 de Brasilia) chamando fotos-formando { acao: 'limpar' }

Idempotente.
*/

ALTER TABLE contatos_campanha ADD COLUMN IF NOT EXISTS fotos_limpas_em timestamptz;

ALTER TABLE resgate_config ADD COLUMN IF NOT EXISTS fotos_limpar_dias_envio int NOT NULL DEFAULT 10;
ALTER TABLE resgate_config ADD COLUMN IF NOT EXISTS fotos_limpar_dias_inicio int NOT NULL DEFAULT 5;

CREATE INDEX IF NOT EXISTS idx_contatos_campanha_meusalbuns_aluno ON contatos_campanha (meusalbuns_aluno);

-- Agenda a limpeza diaria (04:20 UTC = 01:20 em Brasilia)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'limpar-fotos-formandos') THEN
    PERFORM cron.unschedule('limpar-fotos-formandos');
  END IF;
END $$;

SELECT cron.schedule(
  'limpar-fotos-formandos',
  '20 4 * * *',
  $$
  SELECT net.http_post(
    url := 'https://jnusnsktoddihfoizlpr.supabase.co/functions/v1/fotos-formando',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{"acao": "limpar"}'::jsonb
  );
  $$
);

NOTIFY pgrst, 'reload schema';
