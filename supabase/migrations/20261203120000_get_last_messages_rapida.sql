-- Ultima mensagem de cada contato, rapida e estavel.
-- A versao anterior (criada fora das migrations) podia estourar o tempo limite
-- com muitos contatos: o lote falhava e os contatos caiam para o fim da lista
-- como "sem mensagem", e as conversas ficavam oscilando.
-- Esta versao usa o indice (contact_id, created_at DESC): 1 leitura por contato.

CREATE INDEX IF NOT EXISTS idx_messages_contact_created ON public.messages (contact_id, created_at DESC);

DROP FUNCTION IF EXISTS public.get_last_messages(uuid[]);
DROP FUNCTION IF EXISTS public.get_last_messages(text[]);

CREATE FUNCTION public.get_last_messages(p_contact_ids uuid[])
RETURNS SETOF public.messages
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT m.*
  FROM unnest(p_contact_ids) AS ids(cid)
  CROSS JOIN LATERAL (
    SELECT *
    FROM public.messages msg
    WHERE msg.contact_id = ids.cid
    ORDER BY msg.created_at DESC
    LIMIT 1
  ) m;
$$;

GRANT EXECUTE ON FUNCTION public.get_last_messages(uuid[]) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
