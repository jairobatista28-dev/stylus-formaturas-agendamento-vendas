// ============================================================================
// DOIS NUMEROS DE WHATSAPP (duas instancias da UAZAPI)
//
// - Numero 1: o numero de sempre. Usa os Secrets UAZAPI_BASE_URL / UAZAPI_TOKEN
//   (se faltarem, cai na tabela whatsapp_settings, como antes).
// - Numero 2: cadastrado na tela de Configuracoes (tabela whatsapp_numeros).
//
// REGRA: cada contato conversa sempre pelo mesmo numero. O numero do contato fica
// na tabela whatsapp_numero_contato (telefone normalizado -> 1 ou 2). Quem define:
//   * o disparo da campanha, no primeiro contato
//   * o webhook, quando o formando escreve para um dos numeros
// Todo o resto (IA, resgate, fotos, mensagens agendadas) so le esse numero.
//
// Se qualquer coisa falhar (tabela ausente, numero 2 desligado...), o sistema
// usa o Numero 1 - ou seja, funciona exatamente como funcionava antes.
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

export type NumeroWhatsApp = 1 | 2;

export interface CredenciaisUazapi {
  url: string;
  token: string;
  numero: NumeroWhatsApp;
}

/** Mesma normalizacao usada no webhook e no dispatcher (55 + DDD + 9 + numero) */
export function normalizarTelefoneBR(phone: string): string {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('55') && digits.length > 11) digits = digits.slice(2);
  if (digits.length === 10) digits = digits.slice(0, 2) + '9' + digits.slice(2);
  return digits ? '55' + digits : '';
}

let clienteServico: any = null;
function sb(): any {
  if (!clienteServico) {
    clienteServico = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  }
  return clienteServico;
}

function limparUrl(u?: string | null): string {
  return String(u || '').trim().replace(/\/$/, '');
}

// ---------------------------------------------------------------------------
// Configuracao dos numeros (com cache curto para nao consultar o banco a cada envio)
// ---------------------------------------------------------------------------

let cacheN1: { url: string; token: string } | null = null;
let cacheN1Em = 0;
let cacheN2: { url: string; token: string; ativo: boolean } | null = null;
let cacheN2Em = 0;
const CACHE_MS = 60_000;

async function configNumero1(): Promise<{ url: string; token: string } | null> {
  const urlEnv = limparUrl(Deno.env.get('UAZAPI_BASE_URL') || Deno.env.get('UAZAPI_URL'));
  const tokenEnv = String(Deno.env.get('UAZAPI_TOKEN') || '').trim();
  if (urlEnv && tokenEnv) return { url: urlEnv, token: tokenEnv };

  if (cacheN1 && Date.now() - cacheN1Em < CACHE_MS) return cacheN1;
  try {
    const { data } = await sb().from('whatsapp_settings').select('api_url, api_token').limit(1).maybeSingle();
    const url = urlEnv || limparUrl(data?.api_url);
    const token = tokenEnv || String(data?.api_token || '').trim();
    cacheN1 = url && token ? { url, token } : null;
    cacheN1Em = Date.now();
    return cacheN1;
  } catch {
    return null;
  }
}

async function configNumero2(): Promise<{ url: string; token: string; ativo: boolean } | null> {
  if (cacheN2Em && Date.now() - cacheN2Em < CACHE_MS) return cacheN2;
  try {
    const { data, error } = await sb()
      .from('whatsapp_numeros')
      .select('api_url, api_token, ativo')
      .eq('numero', 2)
      .maybeSingle();
    if (error || !data) {
      cacheN2 = null;
    } else {
      // Mesmo servidor UAZAPI do numero 1 quando a URL nao for preenchida
      const url = limparUrl(data.api_url) || limparUrl(Deno.env.get('UAZAPI_BASE_URL') || Deno.env.get('UAZAPI_URL'));
      cacheN2 = { url, token: String(data.api_token || '').trim(), ativo: data.ativo !== false };
    }
  } catch {
    cacheN2 = null;
  }
  cacheN2Em = Date.now();
  return cacheN2;
}

/** O numero 2 esta cadastrado e ligado? */
export async function numero2Disponivel(): Promise<boolean> {
  const n2 = await configNumero2();
  return !!(n2 && n2.ativo && n2.url && n2.token);
}

/** Credenciais de um numero. Se o 2 nao estiver disponivel, usa o 1. */
export async function credenciaisDoNumero(numero: NumeroWhatsApp): Promise<CredenciaisUazapi | null> {
  if (numero === 2) {
    const n2 = await configNumero2();
    if (n2 && n2.ativo && n2.url && n2.token) return { url: n2.url, token: n2.token, numero: 2 };
    console.warn('[Numeros] Numero 2 indisponivel (nao cadastrado ou desligado) - usando o Numero 1');
  }
  const n1 = await configNumero1();
  return n1 ? { url: n1.url, token: n1.token, numero: 1 } : null;
}

// ---------------------------------------------------------------------------
// Numero de cada contato
// ---------------------------------------------------------------------------

/** Numero salvo para o contato, ou null se ele ainda nao tem um */
export async function numeroSalvoDoTelefone(telefone: string): Promise<NumeroWhatsApp | null> {
  const tel = normalizarTelefoneBR(telefone);
  if (!tel) return null;
  try {
    const { data, error } = await sb().from('whatsapp_numero_contato').select('numero').eq('telefone', tel).maybeSingle();
    if (error || !data) return null;
    return data.numero === 2 ? 2 : 1;
  } catch {
    return null;
  }
}

/** Numero pelo qual o contato conversa (padrao: 1) */
export async function numeroDoTelefone(telefone: string): Promise<NumeroWhatsApp> {
  return (await numeroSalvoDoTelefone(telefone)) || 1;
}

/** Credenciais do numero do contato */
export async function credenciaisDoTelefone(telefone: string): Promise<CredenciaisUazapi | null> {
  return credenciaisDoNumero(await numeroDoTelefone(telefone));
}

/** Grava por qual numero o contato passa a conversar */
export async function fixarNumeroDoTelefone(telefone: string, numero: NumeroWhatsApp): Promise<void> {
  const tel = normalizarTelefoneBR(telefone);
  if (!tel) return;
  try {
    const { error } = await sb()
      .from('whatsapp_numero_contato')
      .upsert({ telefone: tel, numero, atualizado_em: new Date().toISOString() }, { onConflict: 'telefone' });
    if (error) console.warn('[Numeros] Nao foi possivel gravar o numero do contato:', error.message);
  } catch (e) {
    console.warn('[Numeros] Erro ao gravar o numero do contato:', e);
  }
}

/** Le ?numero=2 da URL do webhook (sem parametro = Numero 1) */
export function numeroDaUrl(url: string): NumeroWhatsApp {
  try {
    return new URL(url).searchParams.get('numero') === '2' ? 2 : 1;
  } catch {
    return 1;
  }
}
