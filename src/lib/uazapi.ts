// Uazapi WhatsApp Service - Uses Supabase as source of truth for settings

import { supabase } from './supabase';

const SETTINGS_KEY = 'whatsapp_settings';

interface WhatsAppSettings {
  apiUrl: string;
  apiToken: string;
  instanceName: string;
}

// Cache em memoria (fonte sincrona rapida)
let memoryCache: WhatsAppSettings | null = null;

// Funcao interna para ler do localStorage (cache local)
function getFromLocalStorage(): WhatsAppSettings | null {
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      return {
        apiUrl: parsed.apiUrl?.trim() || '',
        apiToken: parsed.apiToken?.trim() || '',
        instanceName: parsed.instanceName?.trim() || 'stylus_formaturas',
      };
    }
  } catch (e) {
    console.error('[Uazapi] Error reading settings from localStorage:', e);
  }
  return null;
}

// Funcao interna para salvar no localStorage (cache local)
function saveToLocalStorage(settings: WhatsAppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      apiUrl: settings.apiUrl.trim(),
      apiToken: settings.apiToken.trim(),
      instanceName: settings.instanceName.trim(),
    }));
  } catch (e) {
    console.error('[Uazapi] Error saving settings to localStorage:', e);
  }
}

// Busca credenciais do Supabase e atualiza caches
export async function fetchSettingsFromSupabase(): Promise<WhatsAppSettings> {
  try {
    const { data, error } = await supabase
      .from('whatsapp_settings')
      .select('*')
      .maybeSingle();

    if (error) {
      console.error('[Uazapi] Error fetching from Supabase:', error);
      // Retorna cache disponivel se houver erro
      return memoryCache || getFromLocalStorage() || { apiUrl: '', apiToken: '', instanceName: 'stylus_formaturas' };
    }

    if (data) {
      const settings: WhatsAppSettings = {
        apiUrl: data.api_url?.trim() || '',
        apiToken: data.api_token?.trim() || '',
        instanceName: data.instance_name?.trim() || 'stylus_formaturas',
      };
      memoryCache = settings;
      saveToLocalStorage(settings);
      console.log('[Uazapi] Settings loaded from Supabase');
      return settings;
    }

    // Se nao ha dados no Supabase, retorna cache local
    return memoryCache || getFromLocalStorage() || { apiUrl: '', apiToken: '', instanceName: 'stylus_formaturas' };
  } catch (e) {
    console.error('[Uazapi] Exception fetching settings:', e);
    return memoryCache || getFromLocalStorage() || { apiUrl: '', apiToken: '', instanceName: 'stylus_formaturas' };
  }
}

// Retorna o cache em memoria (sincrono, rapido)
export function getSettings(): WhatsAppSettings {
  if (memoryCache) {
    return memoryCache;
  }
  const localCache = getFromLocalStorage();
  if (localCache) {
    memoryCache = localCache;
    return localCache;
  }
  return { apiUrl: '', apiToken: '', instanceName: 'stylus_formaturas' };
}

// Salva credenciais no Supabase (fonte de verdade) e atualiza caches
export async function saveSettingsToStorage(settings: WhatsAppSettings): Promise<void> {
  const cleanSettings = {
    apiUrl: settings.apiUrl.trim(),
    apiToken: settings.apiToken.trim(),
    instanceName: settings.instanceName.trim(),
  };

  // Primeiro tenta fazer upsert no Supabase
  const { error } = await supabase
    .from('whatsapp_settings')
    .upsert({
      id: 1,
      api_url: cleanSettings.apiUrl,
      api_token: cleanSettings.apiToken,
      instance_name: cleanSettings.instanceName,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'id' });

  if (error) {
    console.error('[Uazapi] Error saving to Supabase:', error);
    throw new Error(`Erro ao salvar no Supabase: ${error.message}`);
  }

  // Atualiza caches locais
  memoryCache = cleanSettings;
  saveToLocalStorage(cleanSettings);
  console.log('[Uazapi] Settings saved to Supabase and caches updated');
}

// ============================================================================
// DOIS NUMEROS DE WHATSAPP
// Numero 1 = credenciais acima (whatsapp_settings), como sempre.
// Numero 2 = tabela whatsapp_numeros. Cada contato conversa sempre pelo mesmo
// numero (tabela whatsapp_numero_contato, gravada pelas Edge Functions).
// ============================================================================

export type NumeroWhatsApp = 1 | 2;

export interface Numero2Settings {
  apelido: string;
  apiUrl: string;
  apiToken: string;
  ativo: boolean;
}

/** Mesma normalizacao das Edge Functions (55 + DDD + 9 + numero) */
export function normalizarTelefone(phone: string): string {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('55') && digits.length > 11) digits = digits.slice(2);
  if (digits.length === 10) digits = digits.slice(0, 2) + '9' + digits.slice(2);
  return digits ? '55' + digits : '';
}

export async function fetchNumero2(): Promise<Numero2Settings | null> {
  const { data, error } = await supabase
    .from('whatsapp_numeros')
    .select('apelido, api_url, api_token, ativo')
    .eq('numero', 2)
    .maybeSingle();
  if (error || !data) return null;
  return {
    apelido: data.apelido || 'Numero 2',
    apiUrl: (data.api_url || '').trim(),
    apiToken: (data.api_token || '').trim(),
    ativo: data.ativo === true,
  };
}

export async function saveNumero2(s: Numero2Settings): Promise<void> {
  const { error } = await supabase
    .from('whatsapp_numeros')
    .upsert({
      numero: 2,
      apelido: s.apelido.trim() || 'Numero 2',
      api_url: s.apiUrl.trim(),
      api_token: s.apiToken.trim(),
      ativo: s.ativo,
      atualizado_em: new Date().toISOString(),
    }, { onConflict: 'numero' });
  if (error) throw new Error(`Erro ao salvar o Numero 2: ${error.message}`);
}

/** Credenciais de um numero. Se o 2 nao estiver cadastrado/ligado, usa o 1. */
async function credenciaisDoNumero(numero: NumeroWhatsApp): Promise<{ apiUrl: string; apiToken: string; numero: NumeroWhatsApp }> {
  let n1 = getSettings();
  if (!n1.apiUrl || !n1.apiToken) n1 = await fetchSettingsFromSupabase();

  if (numero === 2) {
    const n2 = await fetchNumero2();
    const url = n2?.apiUrl || n1.apiUrl;
    if (n2 && n2.ativo && url && n2.apiToken) {
      return { apiUrl: url.replace(/\/$/, ''), apiToken: n2.apiToken, numero: 2 };
    }
  }

  if (!n1.apiUrl || !n1.apiToken) {
    throw new Error('Configure as credenciais do WhatsApp em Configuracoes');
  }
  return { apiUrl: n1.apiUrl.replace(/\/$/, ''), apiToken: n1.apiToken, numero: 1 };
}

/** Numero pelo qual o contato conversa (padrao: 1) */
export async function numeroDoTelefone(phone: string): Promise<NumeroWhatsApp> {
  const tel = normalizarTelefone(phone);
  if (!tel) return 1;
  const { data, error } = await supabase
    .from('whatsapp_numero_contato')
    .select('numero')
    .eq('telefone', tel)
    .maybeSingle();
  if (error || !data) return 1;
  return data.numero === 2 ? 2 : 1;
}

/** Telefones (normalizados) que conversam pelo Numero 2 */
export async function fetchTelefonesNumero2(): Promise<Set<string>> {
  const telefones = new Set<string>();
  const PAGINA = 1000;
  for (let inicio = 0; inicio < 50000; inicio += PAGINA) {
    const { data, error } = await supabase
      .from('whatsapp_numero_contato')
      .select('telefone')
      .eq('numero', 2)
      .range(inicio, inicio + PAGINA - 1);
    if (error || !data) break;
    data.forEach((r: { telefone: string }) => telefones.add(r.telefone));
    if (data.length < PAGINA) break;
  }
  return telefones;
}

export async function sendMsg(phone: string, text: string, numero?: NumeroWhatsApp): Promise<string> {
  // Envia pelo numero em que o contato ja conversa (ou pelo numero informado)
  const cred = await credenciaisDoNumero(numero ?? await numeroDoTelefone(phone));
  const settings = { apiUrl: cred.apiUrl, apiToken: cred.apiToken };

  if (!settings.apiUrl || !settings.apiToken) {
    throw new Error('Configure as credenciais do WhatsApp em Configuracoes');
  }

  // Format phone number
  let cleanPhone = phone.replace(/\D/g, '');
  if (!cleanPhone.startsWith('55')) {
    cleanPhone = `55${cleanPhone}`;
  }

  const baseUrl = settings.apiUrl.replace(/\/$/, '');

  console.log(`[Uazapi] Enviando mensagem para ${cleanPhone} pelo Numero ${cred.numero}...`);

  // uazapiGO endpoint: POST /send/text (sem instancia na URL, token identifica a instancia)
  const res = await fetch(`${baseUrl}/send/text`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'token': settings.apiToken,
    },
    body: JSON.stringify({
      number: cleanPhone,
      text,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Uazapi erro ${res.status}: ${err}`);
  }

  const data = await res.json();
  console.log(`[Uazapi] Mensagem enviada com sucesso`);
  // messageid primeiro: e o id que a uazapi aceita para apagar a mensagem depois
  return data?.messageid || data?.key?.id || data?.id || 'sent';
}

/**
 * Envia midia (imagem, documento, audio ou video) via uazapiGO (POST /send/media).
 * `file` aceita URL publica ou uma string base64 (ex: data URI ou base64 puro,
 * a uazapi aceita ambos). Retorna a fileUrl publica que a uazapi gera pro
 * arquivo enviado (util pra salvar em `messages.media_url`).
 */
export async function sendMedia(
  phone: string,
  file: string,
  tipo: 'image' | 'video' | 'document' | 'audio' | 'ptt' = 'image',
  legenda?: string,
  docName?: string,
  numero?: NumeroWhatsApp
): Promise<{ messageId: string; fileUrl: string | null }> {
  const cred = await credenciaisDoNumero(numero ?? await numeroDoTelefone(phone));
  const settings = { apiUrl: cred.apiUrl, apiToken: cred.apiToken };

  let cleanPhone = phone.replace(/\D/g, '');
  if (!cleanPhone.startsWith('55')) {
    cleanPhone = `55${cleanPhone}`;
  }

  const baseUrl = settings.apiUrl.replace(/\/$/, '');

  console.log(`[Uazapi] Enviando midia (${tipo}) para ${cleanPhone}...`);

  const res = await fetch(`${baseUrl}/send/media`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'token': settings.apiToken,
    },
    body: JSON.stringify({
      number: cleanPhone,
      type: tipo,
      file,
      ...(legenda ? { text: legenda } : {}),
      ...(docName ? { docName } : {}),
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Uazapi erro ${res.status}: ${err}`);
  }

  const data = await res.json();
  console.log(`[Uazapi] Midia enviada com sucesso`);
  return {
    messageId: data?.messageid || data?.key?.id || data?.id || 'sent',
    fileUrl: data?.response?.fileUrl || data?.fileUrl || null,
  };
}

export async function getInstanceStatus(numero: NumeroWhatsApp = 1): Promise<{ connected: boolean; status: string }> {
  // Sempre busca fresco do Supabase antes de checar status
  let settings = await fetchSettingsFromSupabase();
  if (numero === 2) {
    const n2 = await fetchNumero2();
    if (!n2 || !n2.apiToken) return { connected: false, status: 'Numero 2 nao cadastrado' };
    settings = { ...settings, apiUrl: n2.apiUrl || settings.apiUrl, apiToken: n2.apiToken };
  }

  if (!settings.apiUrl || !settings.apiToken) {
    return { connected: false, status: 'Credenciais nao configuradas' };
  }

  const baseUrl = settings.apiUrl.replace(/\/$/, '');

  try {
    // uazapiGO endpoint: GET /instance/status (sem instancia na URL)
    const res = await fetch(`${baseUrl}/instance/status`, {
      method: 'GET',
      headers: {
        'token': settings.apiToken,
        'Content-Type': 'application/json',
      },
    });

    if (!res.ok) return { connected: false, status: 'erro' };

    const data = await res.json();
    // uazapiGO pode retornar o status como objeto aninhado: {connected, jid, loggedIn, resetting}
    const statusObj = (data && typeof data.status === 'object' && data.status !== null)
      ? data.status
      : (data.instance && typeof data.instance === 'object' ? data.instance : data);
    const connected =
      statusObj.connected === true ||
      statusObj.loggedIn === true ||
      data.state === 'open' ||
      (typeof data.status === 'string' && (data.status === 'connected' || data.status === 'open'));
    const statusLabel = connected ? 'connected' : 'disconnected';
    return { connected, status: statusLabel };
  } catch (err) {
    console.error('[Uazapi] Erro ao verificar status:', err);
    return { connected: false, status: 'erro de conexao' };
  }
}

export interface UazapiChat {
  id: string;
  phone: string;
  jid?: string;
  name?: string;
  lastMessage?: {
    text: string;
    timestamp: number;
    fromMe: boolean;
  };
  unreadCount?: number;
}

export async function fetchChatsFromUazapi(): Promise<UazapiChat[]> {
  const settings = getSettings();

  if (!settings.apiUrl || !settings.apiToken) {
    console.warn('[Uazapi] Credenciais nao configuradas');
    return [];
  }

  const baseUrl = settings.apiUrl.replace(/\/$/, '');

  try {
    // uazapiGO endpoint: POST /chat/find (sem instancia na URL)
    const res = await fetch(`${baseUrl}/chat/find`, {
      method: 'POST',
      headers: {
        'token': settings.apiToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    if (!res.ok) {
      const err = await res.text();
      console.warn(`[Uazapi] /chat/find falhou: ${res.status} ${err}`);
      return [];
    }

    const data = await res.json();
    console.log('[Uazapi] Resposta completa:', JSON.stringify(data, null, 2));

    const rawItems = Array.isArray(data) ? data : (data.chats || data.contacts || data.data || []);
    console.log(`[Uazapi] ${rawItems.length} itens brutos recebidos antes do filtro`);
    if (rawItems.length > 0) {
      console.log('[Uazapi] Chaves do primeiro item:', Object.keys(rawItems[0]));
      console.log('[Uazapi] Primeiro item completo:', JSON.stringify(rawItems[0], null, 2));
    }

    const chats = normalizeChatsResponse(data);
    console.log(`[Uazapi] ${chats.length} chats carregados (apos filtro)`);
    return chats;
  } catch (err) {
    console.error('[Uazapi] Erro ao buscar chats:', err);
    return [];
  }
}

function normalizeChatsResponse(data: any): UazapiChat[] {
  const items = Array.isArray(data) ? data : (data.chats || data.contacts || data.data || []);

  return items
    .map((item: any) => {
      // Prioriza wa_chatid (formato JID real) e phone (formato com mascara)
      const jid = item.wa_chatid || item.jid || item.remoteJid || item.wa_chatlid || item.id || '';
      const rawPhone = item.phone || jid;
      const phone = String(rawPhone).replace(/\D/g, '').split('@')[0].replace(/^0+/, '');

      return {
        id: jid || phone,
        phone,
        jid,
        name: item.name || item.wa_contactName || item.pushName || item.notify || item.wa_name || phone || 'Contato',
        lastMessage: item.wa_lastMessageTextVote || item.lastMessage || item.wa_lastMsgTimestamp || item.conversationTimestamp ? {
          text: item.lastMessage?.body || item.lastMessage?.conversation || item.wa_lastMessageTextVote || item.lastMessageText || item.wa_lastMessageText || '',
          timestamp: item.lastMessage?.messageTimestamp || item.conversationTimestamp || item.wa_lastMsgTimestamp || Date.now(),
          fromMe: item.lastMessage?.fromMe || item.lastMessage?.key?.fromMe || item.wa_fromMe || false,
        } : undefined,
        unreadCount: item.unreadCount || item.wa_unreadCount || 0,
      };
    })
    .filter((chat) => {
      // Ignora grupos (@g.us), broadcast/status, listas de transmissao
      const jid = chat.jid || '';
      if (jid.includes('@g.us') || jid.includes('@broadcast') || jid === 'status@broadcast') {
        return false;
      }
      if (jid && !jid.includes('@s.whatsapp.net') && jid.includes('@')) {
        return false;
      }
      // Valida telefone brasileiro: 55 + DDD (2 digitos) + 9 + numero = 13 digitos
      // ou 55 + DDD + numero sem 9 = 12 digitos
      const digits = chat.phone;
      if (!digits || !/^\d+$/.test(digits)) return false;
      if (digits.length < 12 || digits.length > 13) return false;
      if (!digits.startsWith('55')) return false;
      // DDD valido (11-89, nao pode comecar com 0)
      const ddd = digits.substring(2, 4);
      if (!/^([1-9]\d)$/.test(ddd)) return false;
      return true;
    });
}

/**
 * Apaga uma mensagem enviada por nos PARA TODOS no WhatsApp (some do celular
 * conectado e do cliente). O WhatsApp so permite isso com mensagens enviadas
 * pelo proprio numero e dentro do prazo dele (cerca de 2 dias).
 */
export async function deleteMsg(waMessageId: string, phone?: string): Promise<void> {
  // A mensagem so pode ser apagada pela instancia (numero) que a enviou
  const cred = await credenciaisDoNumero(phone ? await numeroDoTelefone(phone) : 1);
  const settings = { apiUrl: cred.apiUrl, apiToken: cred.apiToken };
  const baseUrl = settings.apiUrl.replace(/\/$/, '');
  const res = await fetch(`${baseUrl}/message/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'token': settings.apiToken },
    body: JSON.stringify({ id: waMessageId }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Uazapi erro ${res.status}: ${err}`);
  }
  console.log('[Uazapi] Mensagem apagada para todos:', waMessageId);
}
