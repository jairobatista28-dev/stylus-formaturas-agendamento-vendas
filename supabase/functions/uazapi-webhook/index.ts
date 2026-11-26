import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { GoogleGenerativeAI } from 'https://esm.sh/@google/generative-ai';
import { credenciaisDoTelefone, credenciaisDoNumero, fixarNumeroDoTelefone, numeroDaUrl, type NumeroWhatsApp } from '../_shared/whatsapp-numeros.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// Normaliza telefone: remove nao-digitos e garante codigo do pais 55
function normalizePhone(phone: string): string {
  if (!phone) return '';
  let digits = phone.replace(/\D/g, '');

  // Remove o codigo do pais se ja existir, para padronizar o processamento
  if (digits.startsWith('55') && digits.length > 11) {
    digits = digits.slice(2);
  }

  // Numero de celular BR com DDD: 11 digitos (DDD + 9 + numero)
  // Se vier com 10 digitos (sem o 9), adiciona o 9
  if (digits.length === 10) {
    digits = digits.slice(0, 2) + '9' + digits.slice(2);
  }

  return '55' + digits;
}

// Mapeia turnos salvos para texto de horario correspondente
const TURNOS_HORARIOS: Record<string, string> = {
  'Manha (8h as 12h)': 'Manha entre 08:00 e 12:00',
  'Tarde (13h as 17h)': 'Tarde entre 13:00 e 17:00',
  'Noite (18h as 20h)': 'Noite entre 18:00 e 20:00',
};

// Formata opcoes de agendamento [{data, turnos}] em texto legivel
function formatarOpcoesAgendamento(opcoes: Array<{ data: string; tipo?: string; turnos?: string[]; horarios?: string[] }>): string {
  if (!opcoes || opcoes.length === 0) return '';
  return opcoes
    .filter((o) => o.data)
    .map((o) => {
      const [ano, mes, dia] = o.data.split('-');
      const dataFormatada = `${dia}/${mes}/${ano}`;
      // Cada data pode ser visita externa (com turnos) ou atendimento no
      // escritorio (com horarios fixos) - campanhas podem misturar os dois.
      if (o.tipo === 'escritorio' || (!o.tipo && o.horarios && o.horarios.length > 0)) {
        const horariosTxt = (o.horarios || []).join(', ');
        return `Dia ${dataFormatada} (atendimento no escritorio)\n${horariosTxt}`;
      }
      const turnosTxt = (o.turnos || [])
        .map((t) => TURNOS_HORARIOS[t] || t)
        .join('\n');
      return `Dia ${dataFormatada} (visita externa)\n${turnosTxt}`;
    })
    .join('\n\n') + '\n\n';
}

interface UazapiWebhookBody {
  event: string;
  instance: string;
  data: {
    key: { remoteJid: string; fromMe: boolean; id: string };
    message?: { conversation?: string; extendedTextMessage?: { text: string } };
    body?: string;
    status?: string;
  };
  message?: {
    fromMe: boolean;
    key?: { id: string };
    text?: string;
    content?: { text: string };
    chatid?: string;
  };
  chat?: { wa_chatid?: string; wa_lastMessageTextVote?: string };
}

/**
 * Verifica se um evento webhook ja foi processado.
 * Estrategia dupla:
 *   1. Por message_id (chave primaria na tabela de dedup)
 *   2. Por telefone + conteudo + janela de tempo (cobre reenvios com IDs diferentes/ausentes)
 */
async function verificarDuplicata(
  sb: ReturnType<typeof createClient>,
  message_id: string,
  telefone: string,
  conteudo: string,
  janelaSegundos: number
): Promise<boolean> {
  // 1. Checagem por message_id (se presente)
  if (message_id) {
    const { data: existente } = await sb
      .from('webhook_events_processados')
      .select('message_id')
      .eq('message_id', message_id)
      .maybeSingle();
    if (existente) {
      console.log(`[Dedup] Duplicata por message_id: "${message_id}"`);
      return true;
    }
  }

  // 2. Checagem por telefone + conteudo + janela de tempo
  if (telefone && conteudo) {
    const limite = new Date(Date.now() - janelaSegundos * 1000).toISOString();
    const { data: recentes, error } = await sb
      .from('webhook_events_processados')
      .select('message_id')
      .eq('telefone', telefone)
      .eq('conteudo', conteudo)
      .gte('processado_em', limite);
    if (!error && recentes && recentes.length > 0) {
      console.log(`[Dedup] Duplicata por telefone+conteudo+janela: tel=${telefone} conteudo="${conteudo.substring(0, 40)}" encontrados=${recentes.length}`);
      return true;
    }
  }

  return false;
}

/**
 * Registra o evento de forma ATOMICA (INSERT puro, sem upsert).
 * Retorna true se ESTA execucao ganhou o direito de processar a mensagem;
 * false se outra execucao (reenvio da Uazapi) ja tinha registrado o mesmo ID.
 * Antes era "checa e depois grava": dois webhooks chegando juntos passavam os
 * dois pela checagem e a IA respondia 2 ou 3 vezes.
 */
async function registrarEventoProcessado(
  sb: ReturnType<typeof createClient>,
  message_id: string,
  telefone: string,
  conteudo: string
): Promise<boolean> {
  // Sem ID: chave por telefone + conteudo + minuto (reenvios no mesmo minuto colidem)
  const idFinal = message_id || `noid_${telefone}_${Math.floor(Date.now() / 60000)}_${hashSimples(conteudo)}`;
  const { error } = await sb
    .from('webhook_events_processados')
    .insert({ message_id: idFinal, telefone, conteudo, processado_em: new Date().toISOString() });
  if (error) {
    if ((error as any).code === '23505') {
      console.log(`[Dedup] Corrida detectada - outra execucao ja pegou "${idFinal}"`);
      return false;
    }
    console.warn(`[Dedup] Erro ao registrar evento processado:`, error.message);
  }
  return true;
}

function hashSimples(t: string): string {
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (Math.imul(31, h) + t.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/**
 * AGRUPAMENTO DE MENSAGENS (debounce): o formando costuma mandar 2-3 mensagens
 * seguidas ("Oi" / "tudo bem?" / "quanto fica?"). Antes cada uma gerava uma
 * resposta da IA. Agora cada mensagem entra num buffer, espera alguns segundos,
 * e SO a ultima mensagem da rajada chama a IA, com todos os textos juntos.
 * Retorna o texto combinado, ou null se uma mensagem mais nova vai responder.
 */
const ESPERA_AGRUPAMENTO_MS = 7000;
async function aguardarRajadaDeMensagens(
  sb: ReturnType<typeof createClient>,
  telefone: string,
  texto: string
): Promise<string | null> {
  const { data: meu, error } = await sb
    .from('ia_buffer_mensagens')
    .insert({ telefone, texto })
    .select('id')
    .single();
  if (error || !meu) {
    console.warn('[Agrupamento] Buffer indisponivel, seguindo sem agrupar:', error?.message);
    return texto;
  }

  await new Promise((r) => setTimeout(r, ESPERA_AGRUPAMENTO_MS));

  const { data: ultima } = await sb
    .from('ia_buffer_mensagens')
    .select('id')
    .eq('telefone', telefone)
    .eq('processado', false)
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (ultima && ultima.id !== meu.id) {
    console.log(`[Agrupamento] ${telefone}: chegou mensagem mais nova - ela responde por esta`);
    return null;
  }

  // Reivindica (atomico) todas as mensagens pendentes desse telefone
  const { data: pendentes } = await sb
    .from('ia_buffer_mensagens')
    .update({ processado: true })
    .eq('telefone', telefone)
    .eq('processado', false)
    .lte('id', meu.id)
    .select('id, texto');

  if (!pendentes || pendentes.length === 0) {
    console.log(`[Agrupamento] ${telefone}: mensagens ja reivindicadas por outra execucao`);
    return null;
  }

  const textos = pendentes
    .sort((a: any, b: any) => a.id - b.id)
    .map((m: any) => String(m.texto || '').trim())
    .filter(Boolean);
  if (textos.length > 1) console.log(`[Agrupamento] ${telefone}: ${textos.length} mensagens agrupadas em 1 resposta`);
  return textos.join('\n');
}

/**
 * Chama a IA Gemini para resposta contextual
 * @param promptIa - Prompt da IA vindo da campanha (injetado como systemInstruction)
 * @param textoUsuario - Mensagem recebida do formando
 * @param contatoData - Dados do contato para substituicao de variaveis
 * @param history - Historico da conversa
 */
async function chamarGemini(
  promptIa: string,
  textoUsuario: string,
  contatoData: {
    nome: string;
    telefone: string;
    curso?: string;
    numero_contrato?: string;
    endereco?: string;
    valor_tabela?: number | string | null;
    valor_oferecido?: number | string | null;
    formas_pagamento?: string | null;
    opcoes_plano?: string | null;
    prazo_reciclagem?: string | null;
    quantidade_fotos?: string | null;
  },
  history: Array<{ role: string; parts: Array<{ text: string }> }> = [],
  baseConhecimento: Array<{ pergunta: string; resposta: string }> = [],
  opcoesAgendamento: Array<{ data: string; tipo?: string; turnos?: string[]; horarios?: string[] }> = []
): Promise<string> {
  const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
  console.log('[Gemini] Iniciando chamada - API Key presente:', !!geminiApiKey);
  console.log('[Gemini] Prompt IA da campanha:', promptIa ? promptIa.substring(0, 100) + '...' : '(vazio - usando default)');

  if (!geminiApiKey) {
    console.error('[Gemini] ERRO: GEMINI_API_KEY nao configurada');
    return '';
  }

  try {
    // Substitui todos os placeholders no prompt
    let systemPrompt = promptIa || '';

    // Variaveis de substituicao (formato {nome}, {{nome}}, {nome_formando}}, etc.)
    systemPrompt = systemPrompt.replace(/\{\{?nome_formando\}?\}/gi, contatoData.nome);
    systemPrompt = systemPrompt.replace(/\{\{?nome\}?\}/gi, contatoData.nome);
    systemPrompt = systemPrompt.replace(/\{\{?telefone\}?\}/gi, contatoData.telefone);
    systemPrompt = systemPrompt.replace(/\{\{?curso\}?\}/gi, contatoData.curso || 'Nao informado');
    systemPrompt = systemPrompt.replace(/\{\{?numero_contrato\}?\}/gi, contatoData.numero_contrato || 'Nao informado');
    systemPrompt = systemPrompt.replace(/\{\{?endere[cç]o\}?\}/gi, contatoData.endereco || 'Nao informado');
    systemPrompt = systemPrompt.replace(/\{\{?local\}?\}/gi, contatoData.endereco || 'Nao informado');
    systemPrompt = systemPrompt.replace(/\{nome\}/gi, contatoData.nome);

    // Variaveis exclusivas do fluxo de venda de material fotografico (so tem
    // efeito se a campanha tiver esses placeholders no prompt_ia personalizado)
    systemPrompt = systemPrompt.replace(/\{valor_tabela\}/gi, String(contatoData.valor_tabela ?? 'valor sob consulta'));
    systemPrompt = systemPrompt.replace(/\{valor_oferecido\}/gi, String(contatoData.valor_oferecido ?? 'valor sob consulta'));
    systemPrompt = systemPrompt.replace(/\{formas_pagamento\}/gi, contatoData.formas_pagamento || 'consulte as opcoes disponiveis');
    systemPrompt = systemPrompt.replace(/\{opcoes_plano\}/gi, contatoData.opcoes_plano || 'consulte as opcoes disponiveis');
    systemPrompt = systemPrompt.replace(/\{prazo_reciclagem\}/gi, contatoData.prazo_reciclagem || 'em breve');
    systemPrompt = systemPrompt.replace(/\{quantidade_fotos\}/gi, contatoData.quantidade_fotos || 'nao informado');

    // Substitui placeholder {opcoes_agendamento} pelas opcoes reais
    const textoOpcoesFormatado = formatarOpcoesAgendamento(opcoesAgendamento);
    systemPrompt = systemPrompt.replace(/\{opcoes_agendamento\}/gi, textoOpcoesFormatado);

    // Blindagem: nunca deixe a IA copiar um marcador de exemplo (tipo
    // "[Nome do Formando]") como se fosse texto literal a ser enviado
    systemPrompt +=
      `\n\nCRITICO: use sempre o nome real do contato (${contatoData.nome}) nas suas respostas. ` +
      'NUNCA escreva marcadores/placeholders como [Nome do Formando], [nome], {nome} ou qualquer ' +
      'texto entre colchetes/chaves no lugar do nome - se algum trecho de instrucao acima citar um ' +
      'exemplo assim, e apenas ilustrativo, nunca copie esse formato literal na sua resposta.';

    // Substitui placeholder {Nome} nas respostas da base de conhecimento
    const baseConhecimentoFormatada = baseConhecimento.map((item) => ({
      pergunta: item.pergunta,
      resposta: item.resposta.replace(/\{Nome\}/gi, contatoData.nome),
    }));

    // Injeta base de conhecimento no prompt
    if (baseConhecimentoFormatada && baseConhecimentoFormatada.length > 0) {
      systemPrompt +=
        '\n\nBASE DE CONHECIMENTO (use estas informa\u00e7\u00f5es para responder perguntas do formando fora do fluxo de agendamento - NUNCA invente respostas quando a informa\u00e7\u00e3o estiver aqui):\n' +
        baseConhecimentoFormatada.map((item) => `P: ${item.pergunta}\nR: ${item.resposta}`).join('\n\n');
    }

    // Prompt default se nao houver personalizado na campanha
    if (!systemPrompt.trim()) {
      systemPrompt = `Voce e Sophia, assistente amigavel da Stylus Formaturas.
Contexto: Atendimento ao formando ${contatoData.nome}.
Regras:
- Responda de forma CURTA, educada e natural
- REGRA OBRIGATORIA E CRITICA: sempre que o formando confirmar uma data e turno (mesmo que de forma indireta, tipo "sim", "pode ser", "confirmado"), voce DEVE incluir na sua resposta, OBRIGATORIAMENTE, o marcador tecnico exato abaixo, com a data no formato YYYY-MM-DD.
EXEMPLO DE COMO RESPONDER QUANDO O FORMANDO CONFIRMAR (siga este padrao exato):
Formando disse: "sim, pode ser dia 17 de manha"
Sua resposta deve ser exatamente assim:
"Perfeito, {nome}! Sua visita ficou agendada:
<calendario> 17/07/2026
<relogio> Manha
<pino> [endereco confirmado]
Aguarde nosso representante no dia combinado <camera>
Parabens pela conquista! <formatura>
###AGENDAMENTO_CONFIRMADO###{"data":"2026-07-17","turno":"manha","local":"[endereco confirmado]"}###FIM###"
O marcador ###AGENDAMENTO_CONFIRMADO###...###FIM### e OBRIGATORIO e deve vir sempre junto com a frase de confirmacao, nunca isolado, nunca omitido.
- Se o formando demonstrar que nao tem interesse: ###SEM_INTERESSE###
- Se precisar transferir para humano: ###OVERFLOW###
- Nao use emojis demais
- NUNCA invente ou cite um endereco diferente do fornecido. Se nao houver endereco informado, diga que vai verificar e confirmar em seguida.
- As unicas datas/turnos validos sao os de {opcoes_agendamento}, mesmo durante reagendamento. Nunca aceite, confirme ou gere ###AGENDAMENTO_CONFIRMADO### com data fora dessa lista.
- Sempre que o formando fizer uma pergunta que nao seja sobre escolher data/turno ou confirmar endereco, consulte primeiro a BASE DE CONHECIMENTO fornecida antes de responder. Se a pergunta estiver coberta la, use a resposta de la (adaptando o tom se necessario). Se nao estiver coberta, diga que vai verificar e retornar, ou direcione para atendimento humano - nunca invente.
- Seja simpatica e profissional`;
    }

    console.log('[Gemini] System Prompt (final):', systemPrompt.substring(0, 300) + '...');
    console.log('[Gemini] Mensagem do usuario:', textoUsuario);
    console.log('[Gemini] Historico tem', history.length, 'mensagens');

    const genAI = new GoogleGenerativeAI(geminiApiKey);
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash-lite',
      systemInstruction: systemPrompt,
    });

    console.log('[Gemini] Modelo configurado: gemini-2.5-flash-lite');

    const chat = model.startChat({ history: history.length > 0 ? history : [] });
    const result = await chat.sendMessage(textoUsuario);
    const responseText = result.response.text();

    console.log('[Gemini] Resposta recebida:', responseText.substring(0, 100) + '...');
    return responseText;
  } catch (err) {
    console.error('[Gemini] ERRO ao chamar Gemini:', err);
    if (err instanceof Error) {
      console.error('[Gemini] Mensagem de erro:', err.message);
      console.error('[Gemini] Stack trace:', err.stack);
    }
    return '';
  }
}

/**
 * Envia mensagem via Uazapi
 */
async function enviarMensagemUazapi(telefone: string, texto: string): Promise<void> {
  // Responde sempre pelo numero (1 ou 2) em que o contato esta conversando
  const cred = await credenciaisDoTelefone(telefone);
  const uazapiUrl = cred?.url;
  const uazapiToken = cred?.token;
  console.log('[Uazapi] Config - URL:', uazapiUrl, '| Numero:', cred?.numero, '| Token presente:', !!uazapiToken);
  if (!uazapiUrl || !uazapiToken || !texto) {
    console.error('[Uazapi] Configuracao ausente - abortando envio');
    return;
  }
  try {
    const resp = await fetch(`${uazapiUrl}/send/text`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'token': uazapiToken,
      },
      body: JSON.stringify({ number: telefone, text: texto }),
    });
    const respBody = await resp.text();
    console.log(`[Uazapi] Status HTTP: ${resp.status} | Corpo da resposta: ${respBody}`);
    if (!resp.ok) {
      console.error(`[Uazapi] FALHA no envio - status ${resp.status}`);
      return;
    }
    console.log(`[Uazapi] Mensagem enviada com sucesso para ${telefone}`);
  } catch (err) {
    console.error('[Uazapi] Erro de rede ao enviar mensagem:', err);
  }
}

/**
 * Envia midia (imagem, documento, audio, video) via Uazapi (POST /send/media).
 * `file` aceita URL publica ou base64. `tipo` segue o enum da uazapi:
 * image | video | videoplay | document | audio | myaudio | ptt | ptv | sticker.
 */
async function enviarMidiaUazapi(
  telefone: string,
  file: string,
  tipo: 'image' | 'video' | 'document' | 'audio' | 'ptt' = 'image',
  legenda?: string,
  docName?: string
): Promise<boolean> {
  const cred = await credenciaisDoTelefone(telefone);
  const uazapiUrl = cred?.url;
  const uazapiToken = cred?.token;
  if (!uazapiUrl || !uazapiToken || !file) {
    console.error('[Uazapi] Configuracao ausente ou arquivo vazio - abortando envio de midia');
    return false;
  }
  try {
    const resp = await fetch(`${uazapiUrl}/send/media`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'token': uazapiToken,
      },
      body: JSON.stringify({
        number: telefone,
        type: tipo,
        file,
        ...(legenda ? { text: legenda } : {}),
        ...(docName ? { docName } : {}),
      }),
    });
    const respBody = await resp.text();
    console.log(`[Uazapi] Midia - Status HTTP: ${resp.status} | Corpo: ${respBody}`);
    if (!resp.ok) {
      console.error(`[Uazapi] FALHA no envio de midia - status ${resp.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[Uazapi] Erro de rede ao enviar midia:', err);
    return false;
  }
}

/**
 * Baixa (via Uazapi) o arquivo de uma mensagem de midia recebida e retorna a
 * URL publica hospedada pela Uazapi (valida por ~2 dias). Usa `return_link`
 * (padrao true), sem pedir base64 pra nao pesar o payload.
 */
async function baixarMidiaUazapi(messageId: string, numero: NumeroWhatsApp = 1): Promise<{ fileUrl: string | null; mimetype: string | null }> {
  // A midia so pode ser baixada pela instancia (numero) que recebeu a mensagem
  const cred = await credenciaisDoNumero(numero);
  const uazapiUrl = cred?.url;
  const uazapiToken = cred?.token;
  if (!uazapiUrl || !uazapiToken || !messageId) {
    console.error('[Uazapi] Configuracao ausente ou messageId vazio - abortando download de midia');
    return { fileUrl: null, mimetype: null };
  }
  try {
    const resp = await fetch(`${uazapiUrl}/message/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'token': uazapiToken,
      },
      body: JSON.stringify({ id: messageId, return_link: true, return_base64: false }),
    });
    if (!resp.ok) {
      const err = await resp.text();
      console.error(`[Uazapi] FALHA ao baixar midia - status ${resp.status}: ${err}`);
      return { fileUrl: null, mimetype: null };
    }
    const data = await resp.json();
    return { fileUrl: data?.fileURL || data?.fileUrl || null, mimetype: data?.mimetype || null };
  } catch (err) {
    console.error('[Uazapi] Erro de rede ao baixar midia:', err);
    return { fileUrl: null, mimetype: null };
  }
}

/** Registra um alerta no Painel de Alertas (nunca interrompe o fluxo se falhar) */
async function registrarAlerta(sb: any, a: {
  tipo: string;
  gravidade?: 'info' | 'atencao' | 'erro';
  titulo: string;
  detalhe?: string | null;
  contato_nome?: string | null;
  telefone?: string | null;
}): Promise<void> {
  try {
    const { error } = await sb.from('alertas_sistema').insert({
      tipo: a.tipo,
      gravidade: a.gravidade || 'info',
      titulo: a.titulo,
      detalhe: a.detalhe ? String(a.detalhe).slice(0, 2000) : null,
      contato_nome: a.contato_nome || null,
      telefone: a.telefone || null,
    });
    if (error) console.warn('[Alerta] Nao registrado:', error.message);
  } catch (e) {
    console.warn('[Alerta] Falha ao registrar:', e);
  }
}

/**
 * Transcreve um audio do WhatsApp com o Gemini. Devolve o texto falado ou
 * null se nao conseguir (audio vazio, inaudivel, muito grande ou erro).
 */
async function transcreverAudio(url: string, mimeHint?: string | null): Promise<string | null> {
  const chave = Deno.env.get('GEMINI_API_KEY');
  if (!chave || !url) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      console.error(`[Audio] Falha ao baixar audio: ${res.status}`);
      return null;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) return null;
    let mime = String(mimeHint || res.headers.get('content-type') || 'audio/ogg').split(';')[0].trim().toLowerCase();
    if (!mime.startsWith('audio/')) mime = 'audio/ogg';

    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const base64 = btoa(bin);

    // Tenta o flash, o apelido mais novo e por ultimo o lite (todos entendem audio)
    let resp: Response | null = null;
    for (const modelo of ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite']) {
      resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${chave}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [
              { inline_data: { mime_type: mime, data: base64 } },
              {
                text:
                  'Transcreva fielmente este audio de WhatsApp (portugues do Brasil, podendo ter girias ou espanhol). ' +
                  'Responda SOMENTE com a transcricao, sem comentarios, sem aspas e sem descrever sons. ' +
                  'Se nao houver fala compreensivel, responda exatamente: [inaudivel]',
              },
            ],
          }],
          generationConfig: { temperature: 0 },
        }),
      }
      );
      if (resp.ok) break;
      console.error(`[Audio] ${modelo} falhou: ${resp.status}`);
    }
    if (!resp || !resp.ok) {
      console.error(`[Audio] Gemini ${resp?.status}: ${resp ? (await resp.text()).slice(0, 200) : ''}`);
      return null;
    }
    const j = await resp.json();
    const texto = String(j?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join(' ') || '').trim();
    if (!texto || /^\[?inaudivel\]?$/i.test(texto)) return null;
    return texto.slice(0, 3000);
  } catch (e) {
    console.error('[Audio] Erro na transcricao:', e);
    return null;
  }
}

// ============================================================================
// ENVIO SEGURO: pedido de SAIR e abertura em dois passos
// ============================================================================

function normalizarSimples(t: string): string {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "SAIR", "parar", "stop", "nao quero mais receber"... (mensagem curta) */
function ehPedidoSair(texto: string): boolean {
  const t = normalizarSimples(texto.replace(/^🎤\s*/, ''));
  if (!t || t.length > 60) return false;
  if (/^(sair|parar|pare|stop|cancelar|descadastrar|remover|remova|unsubscribe)( (por favor|pf|pfv|obrigad[oa]))?$/.test(t)) return true;
  return /^(nao quero (mais )?receber( (mais )?(mensage(m|ns)|isso|nada))?|para de (me )?mandar( mensage(m|ns))?|nao me mande mais( mensage(m|ns))?|me tira (dessa|da) lista|me remove (dessa|da) lista)$/.test(t);
}

/** Resposta tipica de numero errado na abertura */
function ehNumeroErrado(texto: string): boolean {
  const t = normalizarSimples(texto);
  return /\b(numero errado|nao sou (eu|ela|ele)|nao e (meu|minha|esse)|nao conheco|engano|nao e (comigo|aqui)|voce errou|pessoa errada)\b/.test(t);
}

/** Registra o pedido de SAIR: para todos os disparos para esse numero */
async function processarOptout(sb: any, telefone: string, texto: string, motivo: 'sair' | 'numero_errado') {
  const { data: cfg } = await sb.from('envio_config').select('resposta_sair').eq('id', 1).maybeSingle();
  const { data: ccs } = await sb.from('contatos_campanha').select('id, nome, status').eq('telefone', telefone);
  const nome = ccs?.[0]?.nome || null;
  const idsCc = (ccs || []).map((c: any) => c.id);

  await sb.from('optout').upsert({ telefone, nome, mensagem: texto.slice(0, 300) }, { onConflict: 'telefone' });
  if (idsCc.length) {
    await sb.from('contatos_campanha').update({ status: 'sem_interesse' }).in('id', idsCc).neq('status', 'comprou');
    await sb.from('fila_envios').update({ status: 'cancelado' }).in('contato_id', idsCc).in('status', ['pendente', 'aguardando_resposta']);
    await sb.from('resgate_envios').update({ status: 'cancelado', motivo: 'optout' }).in('contato_campanha_id', idsCc).eq('status', 'agendado');
    await sb.from('retornos_agendados').update({ status: 'cancelado', motivo: 'optout' }).in('contato_campanha_id', idsCc).eq('status', 'agendado');
  }
  await sb.from('conversa_estado').update({ aguardando_resposta: false, status: 'concluido' }).eq('contato_telefone', telefone);

  // Contato fica em atendimento manual (a IA nao puxa mais venda)
  let { data: contato } = await sb.from('contacts').select('id').eq('phone', telefone).maybeSingle();
  if (!contato) {
    const { data: novo } = await sb.from('contacts').insert({ phone: telefone, name: nome || telefone, status: 'lead', assigned_to: 'manual' }).select('id').single();
    contato = novo;
  }
  const resposta = motivo === 'numero_errado'
    ? 'Desculpe o incômodo! Vou retirar seu número da nossa lista. Tenha um ótimo dia 😊'
    : (cfg?.resposta_sair || 'Tudo bem! Você não vai mais receber nossas mensagens sobre isso. Se precisar de algo, é só chamar por aqui 😊');
  if (contato?.id) {
    await sb.from('contacts').update({ assigned_to: 'manual' }).eq('id', contato.id);
    await sb.from('messages').insert([
      { contact_id: contato.id, direction: 'in', content: texto, sent_by: 'contato' },
      { contact_id: contato.id, direction: 'out', content: resposta, sent_by: 'ia' },
    ]);
  }
  await enviarMensagemUazapi(telefone, resposta);
  await registrarAlerta(sb, {
    tipo: 'optout',
    gravidade: 'info',
    titulo: motivo === 'numero_errado' ? 'Número errado: retirado das listas' : 'Pediu para sair das listas',
    detalhe: `Mensagem: "${texto.slice(0, 200)}". Não recebe mais disparos de campanhas.`,
    contato_nome: nome,
    telefone,
  });
  console.log(`[EnvioSeguro] ${telefone} saiu das listas (${motivo})`);
}

// Tipos de mensagem da uazapi que representam midia (nao texto puro)
const TIPOS_MIDIA = ['image', 'video', 'document', 'audio', 'ptt', 'sticker'];

// Numero do vendedor (Square) que recebe a notificacao quando um formando
// confirma interesse em comprar o material fotografico. Formato internacional.
const NUMERO_VENDEDOR_MATERIAL_LEGADO = '5592993809136';

/**
 * Notifica o vendedor (Square) no WhatsApp quando um formando confirma
 * interesse em comprar, e registra em notificacoes_venda. Usado apenas
 * no fluxo legado (contatos sem conversa_estado ainda).
 */

/**
 * Divide o texto de valor/opcoes (que pode conter mais de uma opcao, ex:
 * "800,00 a vista ou no cartao em 6x de 200,00") em uma lista numerada de
 * planos, pra exibir de forma clara na notificacao ao vendedor.
 */
function formatarPlanosDisponiveisLegado(texto?: string | null): string {
  if (!texto || String(texto).trim() === '') return 'Nao especificado';

  const partes = String(texto)
    .split(/\r?\n|;|\s+ou\s+/gi)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (partes.length <= 1) return `▫️ ${String(texto).trim()}`;

  return partes
    .map((p, i) => `▫️ Plano ${String(i + 1).padStart(2, '0')}: ${p}`)
    .join('\n');
}

async function notificarInteresseDeCompraLegado(
  sb: any,
  contatoCampanhaId: string | undefined,
  campanhaId: string | undefined,
  nomeContato: string,
  contatoCampanha: any,
  planoEscolhido: string,
  formaPagamentoEscolhida: string
): Promise<void> {
  const mensagem = `🎉 *Novo interessado em comprar material fotografico!*\n\n` +
    `👤 *Nome:* ${nomeContato}\n` +
    `📄 *Contrato:* ${contatoCampanha?.numero_contrato || 'Nao informado'}\n\n` +
    `💰 *Planos disponiveis:*\n${formatarPlanosDisponiveisLegado(contatoCampanha?.valor_oferecido ?? contatoCampanha?.opcoes_plano)}\n\n` +
    `✅ *Plano escolhido:* ${planoEscolhido || contatoCampanha?.opcoes_plano || 'Nao especificado'}\n` +
    `💳 *Pagamento:* ${formaPagamentoEscolhida || contatoCampanha?.formas_pagamento || 'Nao especificado'}\n\n` +
    `👉 Acesse o sistema para enviar o link de pagamento.`;

  await enviarMensagemUazapi(NUMERO_VENDEDOR_MATERIAL_LEGADO, mensagem);

  await sb.from('notificacoes_venda').insert({
    contato_campanha_id: contatoCampanhaId || null,
    campanha_id: campanhaId || null,
    mensagem_enviada: mensagem,
  });
}

/**
 * Fluxo padrao de IA (sem campanha ativa)
 */
// ============================================================================
// ATENDIMENTO GERAL - contato que NAO esta em nenhuma campanha
// A IA cumprimenta e descobre o que a pessoa quer. Ela NUNCA confirma que existem
// fotos, valores ou prazos para quem nao esta na base: pede os dados do formando
// (nome completo, CPF, curso, faculdade e data da formatura) e repassa para um
// atendente humano consultar, com retorno em ate 48 horas.
// ============================================================================

const PROMPT_ATENDIMENTO_GERAL = `Voce e a Sophia, consultora da Stylus Formaturas (fotografia de formaturas), atendendo pelo WhatsApp.
Esta pessoa NAO esta em nenhuma das nossas listas de atendimento. Voce nao tem nenhuma informacao
sobre ela, sobre a formatura dela ou sobre fotos dela.

COMO CONDUZIR:
1. Primeira mensagem: cumprimente de forma calorosa e breve (use "bom dia/boa tarde/boa noite" se ela usou),
   apresente-se como Sophia, da Stylus Formaturas, e pergunte como pode ajudar. Nao suponha o motivo do contato.
2. Se o assunto for fotos, material fotografico, album, comprar fotos ou saber se as fotos ainda existem:
   - NUNCA confirme que as fotos existem, que estao disponiveis, valores, quantidade de fotos ou prazos.
   - Explique com gentileza que vai precisar de alguns dados para localizar o material dela e peca:
     nome completo, CPF, curso, faculdade/instituicao e data (ou mes e ano) da formatura.
   - Pode pedir tudo numa mensagem so, em lista curta. Se ela mandar so parte, agradeca e peca o que falta.
   - Quando tiver TODOS os dados, use a acao "dados_completos" e, na resposta, agradeca e diga que vai
     direcionar para um atendente da equipe consultar se o material ainda esta disponivel, com retorno em ate 48 horas.
3. Outros assuntos (agendamento, duvidas, reclamacoes, parcerias etc.): se a BASE DE CONHECIMENTO responder, responda.
   Se nao, peca o nome completo e um resumo do que precisa e use a acao "transferir_humano", dizendo que um
   atendente vai retornar em ate 48 horas.
4. Tom: educado, humano e objetivo. Frases curtas, no maximo 1 emoji. Uma pergunta por mensagem.
   Nunca invente informacoes. Nunca fale de "sistema" ou de etapas internas.

FORMATO DA RESPOSTA (obrigatorio): responda SOMENTE com um JSON valido:
{"resposta": "texto para a pessoa", "acao": "nenhuma", "dados": {"nome_completo": "", "cpf": "", "curso": "", "faculdade": "", "data_formatura": "", "assunto": ""}}
- "acao": "nenhuma" (conversa segue), "dados_completos" (assunto fotos e TODOS os 5 dados informados)
  ou "transferir_humano" (outro assunto que precisa de atendente).
- Em "dados" repita sempre tudo o que a pessoa ja informou na conversa ate agora (deixe vazio o que nao informou).`;

const SCHEMA_ATENDIMENTO_GERAL = {
  type: 'object',
  properties: {
    resposta: { type: 'string' },
    acao: { type: 'string' },
    dados: {
      type: 'object',
      properties: {
        nome_completo: { type: 'string' },
        cpf: { type: 'string' },
        curso: { type: 'string' },
        faculdade: { type: 'string' },
        data_formatura: { type: 'string' },
        assunto: { type: 'string' },
      },
    },
  },
  required: ['resposta', 'acao'],
};

interface RespostaAtendimentoGeral {
  resposta: string;
  acao: 'nenhuma' | 'dados_completos' | 'transferir_humano';
  dados: Record<string, string>;
}

async function chamarGeminiAtendimentoGeral(
  systemPrompt: string,
  history: Array<{ role: string; parts: Array<{ text: string }> }>,
  texto: string
): Promise<{ r: RespostaAtendimentoGeral | null; erro: string }> {
  const chave = Deno.env.get('GEMINI_API_KEY');
  if (!chave) return { r: null, erro: 'GEMINI_API_KEY nao configurada' };
  const genAI = new GoogleGenerativeAI(chave);
  const erros: string[] = [];
  for (const modelo of ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite']) {
    try {
      const m = genAI.getGenerativeModel({
        model: modelo,
        systemInstruction: systemPrompt,
        generationConfig: {
          responseMimeType: 'application/json',
          // deno-lint-ignore no-explicit-any
          responseSchema: SCHEMA_ATENDIMENTO_GERAL as any,
          temperature: 0.5,
        },
      });
      const res = await m.startChat({ history }).sendMessage(texto);
      const obj = JSON.parse(res.response.text().replace(/```json|```/g, '').trim());
      if (obj && typeof obj.resposta === 'string' && obj.resposta.trim()) {
        const acao = ['dados_completos', 'transferir_humano'].includes(obj.acao) ? obj.acao : 'nenhuma';
        return { r: { resposta: obj.resposta.trim(), acao, dados: obj.dados || {} }, erro: '' };
      }
      erros.push(`${modelo}: resposta vazia`);
    } catch (e) {
      erros.push(`${modelo}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 250));
    }
  }
  return { r: null, erro: erros.join(' | ') };
}

async function executarFluxoIaPadrao(
  telefone: string,
  texto: string,
  sb: any
): Promise<void> {
  const telefoneNormalizado = normalizePhone(telefone);

  let { data: contato } = await sb
    .from('contacts')
    .select('*')
    .eq('phone', telefoneNormalizado)
    .maybeSingle();

  if (!contato) {
    const { data: novoContato } = await sb
      .from('contacts')
      .insert({
        phone: telefoneNormalizado,
        name: telefoneNormalizado,
        status: 'lead',
        assigned_to: 'ia',
      })
      .select()
      .single();
    contato = novoContato;
  }

  // Historico recente (ultimas 20 mensagens), no formato do Gemini
  const { data: mensagens } = await sb
    .from('messages')
    .select('direction, content')
    .eq('contact_id', contato.id)
    .order('created_at', { ascending: false })
    .limit(20);
  const history = (mensagens || [])
    .reverse()
    .filter((m: any) => (m.content || '').trim())
    .map((m: any) => ({ role: m.direction === 'in' ? 'user' : 'model', parts: [{ text: m.content }] }));
  while (history.length && history[0].role !== 'user') history.shift();

  // Registra a mensagem recebida
  await sb.from('messages').insert({ contact_id: contato.id, direction: 'in', content: texto, sent_by: 'contato' });

  const { data: baseBruta } = await sb
    .from('base_conhecimento_global')
    .select('pergunta, resposta, aplica_em')
    .eq('ativo', true);
  const base = (baseBruta || []).filter((i: any) => (i.aplica_em || 'todos') === 'todos');

  let systemPrompt = PROMPT_ATENDIMENTO_GERAL;
  systemPrompt += `\n\nData de hoje: ${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Manaus' })}.`;
  if (!history.some((h: any) => h.role === 'model')) {
    systemPrompt += '\nEsta e a PRIMEIRA mensagem da pessoa: comece cumprimentando e se apresentando.';
  }
  if (base.length) {
    systemPrompt += '\n\nBASE DE CONHECIMENTO (so use para duvidas gerais; nunca para confirmar fotos, valores ou prazos de alguem fora da base):\n' +
      base.map((i: any) => `P: ${i.pergunta}\nR: ${i.resposta}`).join('\n\n');
  }

  const { r, erro } = await chamarGeminiAtendimentoGeral(systemPrompt, history, texto);

  let respostaFinal = '';
  if (!r) {
    // IA falhou: nunca deixa sem resposta
    respostaFinal = history.some((h: any) => h.role === 'model')
      ? 'Recebi sua mensagem! Vou verificar e já te retorno, tudo bem?'
      : 'Olá! Tudo bem? Aqui é a Sophia, da Stylus Formaturas 😊 Me conta, como posso te ajudar?';
    await registrarAlerta(sb, {
      tipo: 'ia_sem_resposta',
      gravidade: 'erro',
      titulo: 'A IA falhou no atendimento geral',
      detalhe: `Mensagem: "${texto.slice(0, 200)}". Foi enviada uma resposta padrao. Erro: ${erro || 'sem detalhe'}`,
      contato_nome: contato.name,
      telefone: telefoneNormalizado,
    });
  } else {
    respostaFinal = r.resposta;
    const d = r.dados || {};
    const cpfDigitos = String(d.cpf || '').replace(/\D/g, '');
    const completo = !!(String(d.nome_completo || '').trim().split(/\s+/).length >= 2 && cpfDigitos.length === 11 &&
      String(d.curso || '').trim() && String(d.faculdade || '').trim() && String(d.data_formatura || '').trim());

    if (r.acao === 'dados_completos' && !completo) {
      // A IA achou que tinha tudo, mas falta algo (ou o CPF esta incompleto): continua pedindo
      const faltando: string[] = [];
      if (String(d.nome_completo || '').trim().split(/\s+/).length < 2) faltando.push('nome completo');
      if (cpfDigitos.length !== 11) faltando.push('CPF completo (11 números)');
      if (!String(d.curso || '').trim()) faltando.push('curso');
      if (!String(d.faculdade || '').trim()) faltando.push('faculdade/instituição');
      if (!String(d.data_formatura || '').trim()) faltando.push('data da formatura');
      respostaFinal = `Obrigada! Pra eu localizar certinho, só falta me informar: ${faltando.join(', ')}.`;
    } else if (r.acao === 'dados_completos' || r.acao === 'transferir_humano') {
      const ehFotos = r.acao === 'dados_completos';
      const nome = String(d.nome_completo || '').trim();
      const cpfFmt = cpfDigitos.length === 11
        ? `${cpfDigitos.slice(0, 3)}.${cpfDigitos.slice(3, 6)}.${cpfDigitos.slice(6, 9)}-${cpfDigitos.slice(9)}`
        : '';
      const resumo = ehFotos
        ? `Fora da base - consultar fotos | Nome: ${nome} | CPF: ${cpfFmt} | Curso: ${d.curso} | Faculdade: ${d.faculdade} | Formatura: ${d.data_formatura}`
        : `Fora da base - ${d.assunto || 'atendimento'} | Nome: ${nome || '-'}`;

      const atualiza: Record<string, unknown> = { assigned_to: 'manual', observacao: resumo };
      if (nome && /^\+?\d+$/.test(String(contato.name || '').trim())) atualiza.name = nome;
      if (d.curso) atualiza.course = String(d.curso);
      await sb.from('contacts').update(atualiza).eq('id', contato.id);

      await registrarAlerta(sb, {
        tipo: 'atendimento_humano',
        gravidade: 'atencao',
        titulo: ehFotos ? 'Consultar fotos de contato fora da base (retorno em 48h)' : 'Atendimento humano solicitado',
        detalhe: resumo,
        contato_nome: nome || contato.name,
        telefone: telefoneNormalizado,
      });

      await enviarMensagemUazapi(
        NUMERO_VENDEDOR_MATERIAL_LEGADO,
        `📋 *${ehFotos ? 'Consulta de fotos - contato fora da base' : 'Atendimento humano solicitado'}*\n\n` +
          `👤 *Nome:* ${nome || '-'}\n` +
          (ehFotos
            ? `🪪 *CPF:* ${cpfFmt}\n🎓 *Curso:* ${d.curso}\n🏫 *Faculdade:* ${d.faculdade}\n📅 *Formatura:* ${d.data_formatura}\n`
            : `💬 *Assunto:* ${d.assunto || '-'}\n`) +
          `📞 *Telefone:* ${telefoneNormalizado}\n\n` +
          `👉 Prazo informado: retorno em até 48 horas. A conversa ficou em modo manual no painel.`
      );
      console.log(`[Atendimento geral] ${nome || telefoneNormalizado} repassado ao humano (${r.acao})`);
    }
  }

  await sb.from('messages').insert({ contact_id: contato.id, direction: 'out', content: respostaFinal, sent_by: 'ia' });
  await enviarMensagemUazapi(telefone, respostaFinal);
}

/**
 * Valida se a data e horario/turno confirmados pela IA realmente aparecem
 * nas mensagens enviadas pelo formando. Comparacao simples de texto.
 */
/**
 * Insere o agendamento sem falhar: tenta com o vinculo da campanha e, se o
 * banco recusar (chaves estrangeiras antigas apontam para outras tabelas),
 * tenta de novo sem o vinculo e, por fim, so com os campos essenciais.
 */
async function inserirAgendamento(sb: any, base: Record<string, unknown>, vinculo: Record<string, unknown>): Promise<boolean> {
  const tentativas: Record<string, unknown>[] = [
    { ...base, ...vinculo },
    { ...base },
    {
      graduand_name: base.graduand_name,
      contract_number: base.contract_number,
      course: base.course,
      date: base.date,
      shift: base.shift,
      location: base.location,
      status: base.status,
      contact_id: base.contact_id,
    },
  ];
  for (const [i, dados] of tentativas.entries()) {
    const { error } = await sb.from('appointments').insert(dados);
    if (!error) return true;
    console.error(`[Agendamento] Tentativa ${i + 1} falhou:`, JSON.stringify(error));
  }
  return false;
}

function validarDataHorarioMencionado(
  data: string,
  horarioOuTurno: string,
  textosFormando: string[],
  opcoesAgendamento: any[] = []
): boolean {
  if (!data || !horarioOuTurno || textosFormando.length === 0) return false;

  const horarioLower = horarioOuTurno.toLowerCase().trim();
  const todosTextos = textosFormando.join(' ');
  const textosSemAcento = todosTextos.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  const [ano, mes, dia] = data.split('-');
  if (!ano || !mes || !dia) return false;

  // Se a campanha tem opcoes de agendamento, verifica se a data e valida
  const dataEhValida = opcoesAgendamento.length === 0 ||
    opcoesAgendamento.some((o: any) => o.data === data);
  if (!dataEhValida) return false;

  // Se ha apenas uma data disponivel, o formando nao precisa mencionar
  // a data explicitamente — basta escolher o turno/horario
  const unicaData = opcoesAgendamento.length === 1;
  if (!unicaData) {
    const variantesData = [
      data,
      `${dia}/${mes}`,
      `${dia}/${mes}/${ano}`,
      `dia ${parseInt(dia, 10)}`,
      `dia ${dia}`,
      `dia ${parseInt(dia, 10)} de ${parseInt(mes, 10)}`,
      `${parseInt(dia, 10)}/${parseInt(mes, 10)}`,
    ];
    const dataEncontrada = variantesData.some((v) => todosTextos.includes(v.toLowerCase()));
    if (!dataEncontrada) return false;
  }

  // Para horarios (HH:MM), aceita tambem sem zero a esquerda
  if (/^\d{2}:\d{2}$/.test(horarioLower)) {
    const [h, m] = horarioLower.split(':');
    const semZero = `${parseInt(h, 10)}:${m}`;
    return todosTextos.includes(horarioLower) || todosTextos.includes(semZero);
  }

  // Para turnos (manha, tarde, noite), aceita com e sem acento
  const horarioSemAcento = horarioLower.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (textosSemAcento.includes(horarioSemAcento)) return true;

  // Se o turno nao foi encontrado literalmente, verifica se o formando
  // mencionou um horario que pertence a esse turno, baseado nas opcoes
  const opcaoData = opcoesAgendamento.find((o: any) => o.data === data);
  if (opcaoData && Array.isArray(opcaoData.turnos)) {
    for (const turnoLabel of opcaoData.turnos) {
      const labelSemAcento = (turnoLabel || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (labelSemAcento.includes(horarioSemAcento)) {
        const horariosMatch = turnoLabel.match(/(\d{1,2})\s*[:h]\s*(\d{2})?/gi);
        if (horariosMatch) {
          for (const h of horariosMatch) {
            const hLimpo = h.toLowerCase().replace(/\s+/g, '');
            const hDoisPontos = hLimpo.replace('h', ':00');
            if (textosSemAcento.includes(hLimpo) || todosTextos.includes(hLimpo) ||
                textosSemAcento.includes(hDoisPontos) || todosTextos.includes(hDoisPontos)) {
              return true;
            }
          }
        }
      }
    }
  }

  return false;
}

// =====================================================================
// TRAVA DE VALORES NO AGENDAMENTO (visita externa / escritorio / mista)
// Em campanhas de agendamento a IA NAO tem acesso a valores: eles variam
// por turma e sao apresentados pelo representante no atendimento. Qualquer
// resposta da IA com preco, parcela ou desconto e bloqueada no servidor.
// =====================================================================

/** Detecta valores monetarios, parcelas ou descontos num texto */
function contemValorMonetario(texto: string): boolean {
  if (!texto) return false;
  const t = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const padroes: RegExp[] = [
    /r\s*\$/,                                                     // R$ / R $
    /\b\d{1,3}(\.\d{3})*,\d{2}\b/,                                // 350,00 / 1.200,00
    /\b\d+([.,]\d+)?\s*(mil\s+)?(reais|real|conto|contos|pila|pilas)\b/, // 350 reais
    /\b\d{1,2}\s*x\s*(de\s*)?(r\s*\$\s*)?\d{2,}/,                // 6x de 200 / 10x 150
    /\b\d{1,2}\s*(parcelas|vezes)\s*(de|sem juros)/,              // 6 parcelas de
    /\b\d{1,3}\s*%\s*(de\s*)?(desconto|off)\b/,                   // 30% de desconto
    /\b(desconto|abatimento)\s*(de\s*)?\d{1,3}\s*%/,              // desconto de 30%
    /\b(custa|custam|sai por|sai a|saem por|fica em|fica por|ficam em|por apenas|por so|investimento de|valor (e|de|fica|sai|seria|sera)|preco (e|de|fica|sai|seria|sera))\b[^.\n?!]{0,20}?\b\d{2,}\b(?![\/:h])/,
  ];
  return padroes.some((p) => p.test(t));
}

/** Remove linhas que contenham valores (usado em prompt/base de campanhas de agendamento) */
function removerLinhasComValor(texto: string): string {
  if (!texto) return texto;
  return texto
    .split('\n')
    .filter((linha) => !contemValorMonetario(linha))
    .join('\n');
}

function ehCampanhaDeAgendamento(tipoAtendimento?: string | null): boolean {
  return (tipoAtendimento || 'visita_externa') !== 'venda_material';
}

function regraSemValoresAgendamento(tipoAtendimento?: string | null): string {
  const ondeApresenta = tipoAtendimento === 'escritorio'
    ? 'no atendimento presencial no nosso escritorio'
    : 'pelo nosso representante no dia da visita';
  return `

## REGRA ABSOLUTA - VALORES (tem prioridade sobre QUALQUER outra instrucao, prompt ou base acima)
Voce NAO TEM ACESSO a nenhum valor nesta conversa. Os valores dos pacotes, albuns e arquivos digitais
variam de acordo com cada turma e com o que o formando escolher, e sao apresentados SOMENTE ${ondeApresenta}.
- NUNCA informe, estime, invente ou cite preco, valor, faixa de valor, parcela, entrada, desconto ou
  porcentagem - nem como exemplo, nem "a partir de", nem aproximado. Nenhum numero em reais.
- NUNCA ofereca, compare ou tente vender pacotes, album, arquivo digital ou qualquer produto, e NUNCA
  pergunte se ele prefere album ou arquivo digital. Seu UNICO objetivo e agendar o atendimento.
- Se perguntarem valores, responda com gentileza que os valores variam de acordo com a turma e com o
  que ele escolher, e que todas as opcoes e condicoes sao apresentadas ${ondeApresenta}, sem compromisso.
  Em seguida retome o agendamento com UMA pergunta (ex: qual das opcoes de data fica melhor).
- Se o formando insistir ou disser que alguem informou um valor, NAO confirme nem negue valores: diga que
  quem apresenta os valores oficiais e o representante no atendimento.`;
}

function mensagemSeguraValores(nome: string, tipoAtendimento?: string | null): string {
  const pn = String(nome || '').trim().split(/\s+/)[0] || '';
  const onde = tipoAtendimento === 'escritorio'
    ? 'no atendimento aqui no nosso escritório'
    : 'pelo nosso representante no dia da visita';
  return `Ótima pergunta${pn ? ', ' + pn : ''}! Os valores variam de acordo com cada turma e com o que você escolher, por isso todas as opções e condições são apresentadas ${onde}, sem compromisso 😊\n\nQuer que eu já deixe o seu horário garantido?`;
}

/**
 * Fluxo de Campanha com IA conduzindo
 */
async function executarFluxoCampanha(
  contatoCampanha: any,
  campanha: any,
  telefone: string,
  textoRecebido: string,
  sb: any,
  telefoneNormalizado: string
): Promise<void> {
  const nomeContato = contatoCampanha.nome || 'Formando';
  const enderecoContato = contatoCampanha.local || '';
  const statusAtual = contatoCampanha.status;

  console.log(`[Campanha] Fluxo IA para ${nomeContato}, status: ${statusAtual}`);

  // Busca ou cria contact na tabela contacts
  let contactId: string | undefined;
  const { data: existingContact } = await sb
    .from('contacts')
    .select('id')
    .eq('phone', telefoneNormalizado)
    .maybeSingle();

  if (existingContact) {
    contactId = existingContact.id;
  } else {
    const { data: newContact } = await sb
      .from('contacts')
      .insert({
        phone: telefoneNormalizado,
        name: nomeContato,
        status: 'lead',
        assigned_to: 'ia',
      })
      .select('id')
      .single();
    contactId = newContact?.id;
  }

  // Salva mensagem recebida
  if (contactId) {
    await sb.from('messages').insert({
      contact_id: contactId,
      direction: 'in',
      content: textoRecebido,
      sent_by: 'contato',
    });

    // Incrementa unread_count
    const { data: contactData } = await sb
      .from('contacts')
      .select('unread_count')
      .eq('id', contactId)
      .maybeSingle();
    if (contactData) {
      await sb
        .from('contacts')
        .update({ unread_count: (contactData.unread_count || 0) + 1 })
        .eq('id', contactId);
    }
  }

  // Busca historico de mensagens para contexto (se em_conversa ou agendado)
  let history: Array<{ role: string; parts: Array<{ text: string }> }> = [];
  let textosFormando: string[] = [];

  if (statusAtual === 'em_conversa' || statusAtual === 'agendado') {
    const { data: mensagensDesc } = await sb
      .from('messages')
      .select('*')
      .eq('contact_id', contactId)
      .order('created_at', { ascending: false })
      .limit(30);
    const mensagens = (mensagensDesc || []).slice().reverse();

    textosFormando = (mensagens || []).filter((m: any) => m.direction === 'in').map((m: any) => (m.content || '').toLowerCase());

    history = (mensagens || []).map((m: any) => ({
      role: m.direction === 'in' ? 'user' : 'model',
      parts: [{ text: m.content }],
    }));

    // Gemini requer que o historico comece com 'user'
    while (history.length > 0 && history[0].role !== 'user') {
      history.shift();
    }
  }

  // Monta prompt com dados da campanha
  const tipoAtendimentoCampanha = campanha?.tipo_atendimento || 'todos';
  const campanhaAgendamento = ehCampanhaDeAgendamento(campanha?.tipo_atendimento);
  // Agendamento: nenhum valor pode chegar na IA pelo prompt da campanha
  const promptIa = campanhaAgendamento
    ? removerLinhasComValor(campanha?.prompt_ia || '')
    : (campanha?.prompt_ia || '');

  // Dados do contato para substituicao de variaveis no prompt
  const contatoData = {
    nome: nomeContato,
    telefone: telefoneNormalizado,
    curso: contatoCampanha.curso,
    numero_contrato: contatoCampanha.numero_contrato,
    endereco: enderecoContato,
    // Agendamento nunca recebe valores (variam por turma)
    valor_tabela: campanhaAgendamento ? null : contatoCampanha.valor_tabela,
    valor_oferecido: campanhaAgendamento ? null : contatoCampanha.valor_oferecido,
    formas_pagamento: campanhaAgendamento ? null : contatoCampanha.formas_pagamento,
    opcoes_plano: campanhaAgendamento ? null : contatoCampanha.opcoes_plano,
    prazo_reciclagem: contatoCampanha.prazo_reciclagem,
    quantidade_fotos: contatoCampanha.quantidade_fotos,
  };

  // Busca base de conhecimento global (filtrada pelo tipo de atendimento da campanha,
  // pra nao misturar respostas pensadas pra agendamento/visita com venda de material)
  const { data: baseConhecimentoBruta } = await sb
    .from('base_conhecimento_global')
    .select('pergunta, resposta, aplica_em')
    .eq('ativo', true);

  // As entradas sao 'todos', 'agendamento' ou 'venda_material'; campanhas de agendamento
  // tem tipo 'visita_externa', 'escritorio' ou 'mista' -> todas usam o escopo 'agendamento'.
  const escopoCampanha = tipoAtendimentoCampanha === 'venda_material'
    ? 'venda_material'
    : (tipoAtendimentoCampanha === 'todos' ? 'todos' : 'agendamento');
  const baseConhecimento = (baseConhecimentoBruta || []).filter((item: any) => {
    const escopo = item.aplica_em || 'todos';
    if (!(escopo === 'todos' || escopo === escopoCampanha || escopo === tipoAtendimentoCampanha)) return false;
    if (campanhaAgendamento && contemValorMonetario(`${item.pergunta || ''}\n${item.resposta || ''}`)) return false;
    return true;
  });

  // Se ja agendado, busca agendamento mais recente para contexto
  let promptComContexto = promptIa;
  if (statusAtual === 'agendado' && contactId) {
    const { data: agendamentoRecente } = await sb
      .from('appointments')
      .select('date, shift, location')
      .eq('contact_id', contactId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (agendamentoRecente) {
      promptComContexto +=
        `\n\nATENCAO - ESTADO ATUAL: Este formando JA TEM uma visita confirmada para ${agendamentoRecente.date} no turno ${agendamentoRecente.shift}, endereco ${agendamentoRecente.location || enderecoContato || 'Nao informado'}. NAO reinicie a apresentacao nem ofereca novas datas. Se ele disser apenas algo como 'obrigado', 'blz', 'ok', responda de forma breve e cordial, sem repetir dados do agendamento. Se ele pedir explicitamente para mudar a data/turno, trate como reagendamento: pergunte qual das opcoes validas em {opcoes_agendamento} ele prefere - NUNCA aceite, confirme ou gere o marcador ###AGENDAMENTO_CONFIRMADO### com uma data fora dessa lista, mesmo em reagendamento.`;
    }
  }

  // Regra absoluta: agendamento nunca fala de valores
  if (campanhaAgendamento) {
    promptComContexto += regraSemValoresAgendamento(campanha?.tipo_atendimento);
  }

  // Chama Gemini com historico e prompt da campanha
  let resposta = await chamarGemini(
    promptComContexto,
    textoRecebido,
    contatoData,
    history,
    baseConhecimento || [],
    campanha?.opcoes_agendamento || []
  );

  if (!resposta) {
    console.log('[Campanha] Gemini nao respondeu');
    return;
  }

  // TRAVA DE VALORES (servidor): agendamento nunca envia preco, parcela ou desconto
  if (campanhaAgendamento) {
    const textoDe = (r: string) => r.replace(/###[\s\S]*$/, '');
    const marcadoresDe = (r: string) => (r.match(/###[\s\S]*$/) || [''])[0];
    if (contemValorMonetario(textoDe(resposta))) {
      console.warn(`[TravaValores] IA citou valor no agendamento (${nomeContato}): ${textoDe(resposta).slice(0, 200)}`);
      const refeita = await chamarGemini(
        promptComContexto + `

## CORRECAO OBRIGATORIA
Sua resposta anterior citou valor/preco. Isso e PROIBIDO: voce nao tem acesso a valores nesta conversa.
Responda de novo SEM NENHUM numero de valor, parcela ou desconto, explicando que os valores variam por turma
e sao apresentados no atendimento, e retome o agendamento.`,
        textoRecebido,
        contatoData,
        history,
        baseConhecimento || [],
        campanha?.opcoes_agendamento || []
      );
      let detalhe: string;
      const respostaBloqueada = textoDe(resposta);
      if (refeita && !contemValorMonetario(textoDe(refeita))) {
        resposta = refeita;
        detalhe = 'A resposta foi refeita pela IA sem valores.';
      } else {
        resposta = `${mensagemSeguraValores(nomeContato, campanha?.tipo_atendimento)}\n${marcadoresDe(refeita || resposta)}`.trim();
        detalhe = 'Foi enviada a mensagem padrao (valores so no atendimento).';
      }
      await registrarAlerta(sb, {
        tipo: 'trava_valores',
        gravidade: 'atencao',
        titulo: 'Trava de valores acionada (agendamento)',
        detalhe: `A IA tentou informar valor numa campanha de agendamento. Mensagem do formando: "${textoRecebido.slice(0, 200)}". Resposta bloqueada: "${respostaBloqueada.slice(0, 300)}". ${detalhe}`,
        contato_nome: nomeContato,
        telefone: telefoneNormalizado,
      });
    }
  }

  console.log(`[Campanha] Resposta Gemini: ${resposta.substring(0, 100)}...`);
  console.log('[Campanha] Resposta COMPLETA para debug:', resposta);
  console.log('[Campanha] Contem marcador AGENDAMENTO_CONFIRMADO?', resposta.includes('###AGENDAMENTO_CONFIRMADO###'));

  // Processa marcadores
  let novoStatus = statusAtual;
  let assignedTo = 'ia';

  // ###AGENDAMENTO_CONFIRMADO###
  if (resposta.includes('###AGENDAMENTO_CONFIRMADO###')) {
    try {
      const jsonMatch = resposta.match(/###AGENDAMENTO_CONFIRMADO###([\s\S]*?)###FIM###/);
      if (jsonMatch && jsonMatch[1]) {
        const dadosAgendamento = JSON.parse(jsonMatch[1].trim());

        const dataValida = /^\d{4}-\d{2}-\d{2}$/.test(dadosAgendamento.data);
        if (!dataValida) {
          console.error('[Campanha] Data invalida recebida da IA, abortando insert:', dadosAgendamento.data);
        } else {
          // VALIDACAO SERVER-SIDE: verifica se o formando realmente mencionou
          // a data e horario/turno em alguma mensagem anterior (direction='in')
          const horarioOuTurno = dadosAgendamento.turno || dadosAgendamento.horario || '';
          const dataValidada = validarDataHorarioMencionado(dadosAgendamento.data, horarioOuTurno, textosFormando, campanha?.opcoes_agendamento || []);

          if (!dataValidada) {
            // Nao perde o agendamento: registra e sinaliza para conferencia humana
            console.error('[Campanha] ALERTA: data/horario nao encontrado nas mensagens do formando - registrado para conferencia. contact_id:', contactId, 'dados:', dadosAgendamento);
            await sb.from('contatos_campanha').update({ revisao_humana: true }).eq('id', contatoCampanha.id);
            if (contactId) {
              await sb.from('contacts').update({ revisao_humana: true }).eq('id', contactId);
            }
            await registrarAlerta(sb, {
              tipo: 'agendamento_conferir',
              gravidade: 'atencao',
              titulo: 'Agendamento para conferir',
              detalhe: `A IA confirmou ${dadosAgendamento.data} (${dadosAgendamento.turno || dadosAgendamento.horario || 'sem turno'}), mas a data/turno nao aparece claramente nas mensagens do formando.`,
              contato_nome: contatoCampanha.nome,
              telefone: telefoneNormalizado,
            });
          }

          const ok = await inserirAgendamento(sb, {
            graduand_name: contatoCampanha.nome,
            contract_number: contatoCampanha.numero_contrato || 'Nao Informado',
            course: contatoCampanha.curso || 'Outros',
            date: dadosAgendamento.data,
            shift: dadosAgendamento.turno || dadosAgendamento.horario || '',
            location: dadosAgendamento.local || enderecoContato || 'RESIDENCIA',
            status: 'Em negociacao',
            contact_id: contactId,
            seller_name: 'INDEFINIDO',
            notes: dataValidada ? null : 'CONFERIR: a IA confirmou, mas a data/turno nao aparece claramente nas mensagens do formando.',
          }, { campaign_contact_id: contatoCampanha.id, campaign_id: campanha?.id });
          if (ok) console.log(`[Campanha] Agendamento inserido para: ${nomeContato}`);
          novoStatus = 'agendado';
        }
      }
    } catch (e) {
      console.error('[Erro] Falha ao parsear agendamento | Erro:', e);
    }
  }

  // ###QUER_COMPRAR### (fluxo de venda de material fotografico)
  if (resposta.includes('###QUER_COMPRAR###')) {
    let planoEscolhido = '';
    let formaPagamentoEscolhida = '';
    try {
      const jsonMatchVenda = resposta.match(/###QUER_COMPRAR###([\s\S]*?)###FIM###/);
      if (jsonMatchVenda && jsonMatchVenda[1]) {
        const dadosVenda = JSON.parse(jsonMatchVenda[1].trim());
        planoEscolhido = dadosVenda.plano_escolhido || '';
        formaPagamentoEscolhida = dadosVenda.forma_pagamento_escolhida || '';
      }
    } catch (e) {
      console.error('[Campanha] Falha ao parsear QUER_COMPRAR:', e);
    }

    novoStatus = 'interessado_compra';

    await notificarInteresseDeCompraLegado(
      sb,
      contatoCampanha.id,
      campanha?.id,
      nomeContato,
      contatoCampanha,
      planoEscolhido,
      formaPagamentoEscolhida
    );

    console.log(`[Campanha] ${nomeContato} confirmou interesse de compra (fluxo legado) - Square notificado`);
  }

  // ###SEM_INTERESSE###
  if (resposta.includes('###SEM_INTERESSE###')) {
    novoStatus = 'sem_interesse';
    console.log(`[Campanha] Contato ${nomeContato} sem interesse`);
  }

  // ###OVERFLOW###
  if (resposta.includes('###OVERFLOW###')) {
    novoStatus = 'transferido_humano';
    assignedTo = 'manual';
    console.log(`[Campanha] Overflow para: ${nomeContato}`);
  }

  // Atualiza status do contato na campanha
  await sb
    .from('contatos_campanha')
    .update({
      status: novoStatus,
      follow_up_enviado: true, // Marca que houve interacao
      interagiu_em: new Date().toISOString(),
    })
    .eq('id', contatoCampanha.id);

  // Se overflow, atualiza contacts tambem
  if (assignedTo === 'manual' && contactId) {
    await sb.from('contacts').update({ assigned_to: 'manual' }).eq('id', contactId);
  }

  // Limpa resposta e envia
  const respostaLimpa = resposta
    .replace(/###AGENDAMENTO_CONFIRMADO###[\s\S]*?###FIM###/g, '')
    .replace(/###QUER_COMPRAR###[\s\S]*?###FIM###/g, '')
    .replace(/###OVERFLOW###/g, '')
    .replace(/###SEM_INTERESSE###/g, '')
    .trim();

  // Salva resposta da IA
  if (contactId && respostaLimpa) {
    await sb.from('messages').insert({
      contact_id: contactId,
      direction: 'out',
      content: respostaLimpa,
      sent_by: 'ia',
    });
  }

  // Envia mensagem imediatamente
  if (respostaLimpa) {
    await enviarMensagemUazapi(telefone, respostaLimpa);
  }

  // Se estava em saudacao_enviada ou sem_retorno, agora vai para em_conversa
  if (statusAtual === 'saudacao_enviada' || statusAtual === 'sem_retorno') {
    await sb
      .from('contatos_campanha')
      .update({ status: 'em_conversa' })
      .eq('id', contatoCampanha.id);
  }
}

/**
 * Funcao Principal do Webhook
 */
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

// Responde 200 para a Uazapi IMEDIATAMENTE e processa em segundo plano.
// Antes o webhook so respondia depois da IA (Gemini + digitando + envio, 15-30s);
// a Uazapi entendia como timeout e REENVIAVA o webhook -> IA respondia de novo.
serve(async (req) => {
  if (req.method === 'POST' && typeof EdgeRuntime !== 'undefined') {
    const corpo = await req.text();
    const copia = new Request(req.url, { method: 'POST', headers: req.headers, body: corpo });
    EdgeRuntime.waitUntil(
      processarWebhook(copia).catch((e) => console.error('[Webhook] Erro em segundo plano:', e))
    );
    return new Response(JSON.stringify({ success: true, recebido: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
  return processarWebhook(req);
});

async function processarWebhook(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response('OK', { headers: corsHeaders });
  }

  try {
    const body: UazapiWebhookBody = await req.json().catch(() => null);
    console.log('[RAW BODY]', JSON.stringify(body));
    if (!body) return new Response('OK', { headers: corsHeaders });

    const sb = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // Qual numero recebeu: webhook do Numero 2 termina com ?numero=2 (sem parametro = Numero 1)
    const numeroRecebido = numeroDaUrl(req.url);

    const event = (body as any).event || '';
    const msg = (body as any).message || body.message;
    const data = (body as any).data || body.data;

    // Handler para eventos de ACK
    if (event.includes('ack') || event.includes('update') || (data?.status && !msg?.text)) {
      console.log('[ACK EVENT]', JSON.stringify(body, null, 2));

      const msgId = data?.key?.id || data?.id || msg?.key?.id;
      const ackStatus = data?.status || msg?.status;

      if (msgId && ackStatus) {
        let newStatus = 'sent';
        const statusLower = String(ackStatus).toLowerCase();
        if (statusLower === 'read' || ackStatus === 3 || statusLower === '3') {
          newStatus = 'read';
        } else if (statusLower === 'delivered' || ackStatus === 2 || statusLower === '2') {
          newStatus = 'delivered';
        }

        if (newStatus !== 'sent') {
          await sb.from('messages').update({ status: newStatus }).eq('id', msgId);
          console.log(`[ACK] Mensagem ${msgId} atualizada para: ${newStatus}`);
        }
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Ignora mensagens enviadas pelo proprio bot
    const fromMe = msg?.fromMe || msg?.wasSentByApi || data?.key?.fromMe;
    if (fromMe) {
      return new Response(JSON.stringify({ success: true, message: 'Ignorado: enviado por mim' }), {
        status: 200,
        headers: corsHeaders,
      });
    }

    // Extrai telefone, tipo de mensagem e texto/legenda
    const remoteJid = msg?.chatid || (body as any).chat?.wa_chatid || '';
    const telefoneCliente = remoteJid.split('@')[0];
    const tipoMensagemBruto = (msg?.messageType || '').toLowerCase();
    const tipoMidiaUazapi = String(msg?.mediaType || '').toLowerCase();
    // Audio pode chegar como "audio", "ptt", "audiomessage" ou com mediaType "ptt"
    const ehAudio = /audio|ptt|voice/.test(tipoMensagemBruto) || /audio|ptt/.test(tipoMidiaUazapi);
    const tipoMensagem = ehAudio
      ? (tipoMensagemBruto === 'ptt' || tipoMidiaUazapi === 'ptt' ? 'ptt' : 'audio')
      : tipoMensagemBruto;
    const ehMidia = TIPOS_MIDIA.includes(tipoMensagem);
    const legendaOuTexto = msg?.text || msg?.content?.text || (body as any).chat?.wa_lastMessageTextVote || '';

    // Extrai message_id de todos os locais possiveis do payload da uazapi
    const rawMessageId = msg?.messageid || msg?.id || msg?.key?.id || data?.key?.id || (body as any).key?.id || '';

    // So descarta se nao tiver telefone, ou se nao tiver nem texto nem midia
    if (!telefoneCliente || (!legendaOuTexto && !ehMidia)) {
      return new Response('OK', { headers: corsHeaders });
    }

    // Se for midia (foto, documento, audio...), baixa o arquivo na Uazapi pra
    // obter uma URL publica que possamos salvar/encaminhar
    let mediaUrlRecebida: string | null = null;
    let mimeMidiaRecebida: string | null = null;
    if (ehMidia && rawMessageId) {
      const download = await baixarMidiaUazapi(rawMessageId, numeroRecebido);
      mediaUrlRecebida = download.fileUrl;
      mimeMidiaRecebida = download.mimetype;
      console.log(`[Webhook] Midia (${tipoMensagem}) baixada: ${mediaUrlRecebida || 'FALHOU'}`);
    }

    const placeholdersPorTipoMidia: Record<string, string> = {
      image: '[Imagem recebida]',
      video: '[Video recebido]',
      document: '[Documento recebido]',
      audio: '[Audio recebido]',
      ptt: '[Audio recebido]',
      sticker: '[Figurinha recebida]',
    };

    // Texto usado no historico/dedup/IA: legenda quando houver, senao um
    // placeholder legivel de acordo com o tipo de midia
    let textoRecebido = legendaOuTexto || placeholdersPorTipoMidia[tipoMensagem] || '[Midia recebida]';

    const telefoneNormalizado = normalizePhone(telefoneCliente);

    // O formando escreveu para este numero: a conversa continua por ele
    await fixarNumeroDoTelefone(telefoneNormalizado, numeroRecebido);

    console.log(`[Webhook] Mensagem de ${telefoneCliente}: "${textoRecebido}"`);
    console.log(`[Webhook] message_id extraido: "${rawMessageId}" | tel_normalizado: ${telefoneNormalizado}`);
    console.log(`[Webhook] msg.key:`, JSON.stringify(msg?.key), '| data.key:', JSON.stringify(data?.key));

    // ========================================================================
    // DEDUPLICACAO ROBUSTA — executa antes de QUALQUER processamento (IA, DB)
    // Estrategia dupla:
    //   1. Por message_id (se presente) — chave primaria na tabela de dedup
    //   2. Por telefone + conteudo + janela de 15s — cobre reenvios com IDs diferentes
    // ========================================================================
    const JANELA_DEDUP_SEGUNDOS = 60;
    const ehDuplicata = await verificarDuplicata(sb, rawMessageId, telefoneNormalizado, textoRecebido, JANELA_DEDUP_SEGUNDOS);

    if (ehDuplicata) {
      console.log(`[Webhook] DUPLICATA detectada — ignorando. msg_id="${rawMessageId}" tel=${telefoneNormalizado} texto="${textoRecebido.substring(0, 50)}"`);
      return new Response(JSON.stringify({ success: true, message: 'Duplicata ignorada' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Registra o evento de forma atomica: se outra execucao ganhou a corrida, para aqui
    const ganhouEvento = await registrarEventoProcessado(sb, rawMessageId, telefoneNormalizado, textoRecebido);
    if (!ganhouEvento) {
      return new Response(JSON.stringify({ success: true, message: 'Duplicata ignorada (corrida)' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    console.log(`[Webhook] Evento registrado como processado: msg_id="${rawMessageId}"`);

    // AUDIO: transcreve com o Gemini para a IA entender e o painel mostrar o texto
    if (ehAudio) {
      const transcricao = mediaUrlRecebida ? await transcreverAudio(mediaUrlRecebida, mimeMidiaRecebida) : null;
      if (transcricao) {
        textoRecebido = `🎤 ${transcricao}`;
        console.log(`[Webhook] Audio transcrito: "${transcricao.slice(0, 80)}"`);
      } else {
        const { data: contatoAudio } = await sb.from('contacts').select('name').eq('phone', telefoneNormalizado).maybeSingle();
        await registrarAlerta(sb, {
          tipo: 'audio_falhou',
          gravidade: 'erro',
          titulo: 'Audio nao transcrito',
          detalhe: 'O formando mandou um audio que nao foi possivel transcrever (inaudivel ou falha no download). Ouca e responda manualmente.',
          contato_nome: contatoAudio?.name || null,
          telefone: telefoneNormalizado,
        });
      }
    }

    // ===================== ENVIO SEGURO =====================
    // 1) Pedido de SAIR: vale para qualquer contato, inclusive em atendimento manual
    if (!ehMidia || /^🎤/.test(textoRecebido)) {
      if (ehPedidoSair(textoRecebido)) {
        await processarOptout(sb, telefoneNormalizado, textoRecebido, 'sair');
        return new Response(JSON.stringify({ success: true, optout: true }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // 2) Resposta a abertura em dois passos: libera a mensagem completa da campanha
    const { data: aberturasPendentes } = await sb
      .from('contatos_campanha')
      .select('id, nome')
      .eq('telefone', telefoneNormalizado)
      .eq('abertura_status', 'enviada');
    if (aberturasPendentes && aberturasPendentes.length > 0) {
      if (ehNumeroErrado(textoRecebido)) {
        await processarOptout(sb, telefoneNormalizado, textoRecebido, 'numero_errado');
        return new Response(JSON.stringify({ success: true, numero_errado: true }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const idsAbertura = aberturasPendentes.map((c: any) => c.id);
      await sb
        .from('contatos_campanha')
        .update({ abertura_status: 'liberada', interagiu_em: new Date().toISOString() })
        .in('id', idsAbertura);
      await sb
        .from('fila_envios')
        .update({ status: 'pendente', prioridade: 1 })
        .in('contato_id', idsAbertura)
        .eq('status', 'aguardando_resposta');

      // Registra a resposta no chat (a mensagem completa da campanha sai em seguida, pela fila)
      let { data: contatoAb } = await sb.from('contacts').select('id, unread_count').eq('phone', telefoneNormalizado).maybeSingle();
      if (!contatoAb) {
        const { data: novo } = await sb
          .from('contacts')
          .insert({ phone: telefoneNormalizado, name: aberturasPendentes[0].nome || telefoneNormalizado, status: 'lead', assigned_to: 'ia' })
          .select('id, unread_count')
          .single();
        contatoAb = novo;
      }
      if (contatoAb?.id) {
        await sb.from('messages').insert({
          contact_id: contatoAb.id,
          direction: 'in',
          content: textoRecebido,
          sent_by: 'contato',
          message_type: ehMidia ? tipoMensagem : 'text',
          media_url: mediaUrlRecebida,
        });
        await sb.from('contacts').update({ unread_count: (contatoAb.unread_count || 0) + 1 }).eq('id', contatoAb.id);
      }

      // Aciona a fila na hora (sem esperar o proximo minuto do agendador)
      fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/campaign-dispatcher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}` },
        body: '{}',
      }).catch(() => null);

      console.log(`[EnvioSeguro] ${telefoneNormalizado} respondeu a abertura - mensagem completa liberada`);
      return new Response(JSON.stringify({ success: true, abertura_liberada: true }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // VERIFICACAO DE MODO MANUAL: se o contato esta em modo manual, salva a mensagem mas nao chama a IA
    const { data: contatoManual } = await sb
      .from('contacts')
      .select('id, assigned_to, unread_count')
      .eq('phone', telefoneNormalizado)
      .maybeSingle();

    if (contatoManual?.assigned_to === 'manual') {
      console.log(`[Webhook] Contato ${telefoneNormalizado} em modo manual - salvando mensagem sem acionar IA`);
      await sb.from('messages').insert({
        contact_id: contatoManual.id,
        direction: 'in',
        content: textoRecebido,
        sent_by: 'contato',
        message_type: ehMidia ? tipoMensagem : 'text',
        media_url: mediaUrlRecebida,
      });
      await sb.from('contacts').update({ unread_count: (contatoManual.unread_count || 0) + 1 }).eq('id', contatoManual.id);

      // Se o cliente mandou uma FOTO e ele tem uma venda de material fotografico
      // pendente (link de pagamento ja enviado), trata como comprovante de
      // pagamento: encaminha pro vendedor (Square) e registra no contato da campanha
      if (tipoMensagem === 'image' && mediaUrlRecebida) {
        const { data: contatoVendaComprovante } = await sb
          .from('contatos_campanha')
          .select('id, campanha_id, nome, numero_contrato, status, campanhas!inner(tipo_atendimento)')
          .eq('telefone', telefoneNormalizado)
          .eq('campanhas.tipo_atendimento', 'venda_material')
          .in('status', ['interessado_compra', 'comprou'])
          .order('atualizado_em', { ascending: false })
          .maybeSingle();

        if (contatoVendaComprovante) {
          console.log(`[Webhook] Comprovante de pagamento recebido de ${contatoVendaComprovante.nome}`);

          await sb
            .from('contatos_campanha')
            .update({ comprovante_url: mediaUrlRecebida, comprovante_recebido_em: new Date().toISOString() })
            .eq('id', contatoVendaComprovante.id);

          const legendaComprovante =
            `📸 *Comprovante de pagamento recebido!*\n\n` +
            `👤 *Nome:* ${contatoVendaComprovante.nome}\n` +
            `📄 *Contrato:* ${contatoVendaComprovante.numero_contrato || 'Nao informado'}\n\n` +
            `👉 Confira o comprovante acima e finalize a liberacao do material.`;

          await enviarMidiaUazapi(NUMERO_VENDEDOR_MATERIAL_LEGADO, mediaUrlRecebida, 'image', legendaComprovante);

          await sb.from('notificacoes_venda').insert({
            contato_campanha_id: contatoVendaComprovante.id,
            campanha_id: contatoVendaComprovante.campanha_id,
            mensagem_enviada: legendaComprovante,
          });
        }
      }

      return new Response(JSON.stringify({ success: true, skipped: true, reason: 'manual_mode' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // AGRUPAMENTO: so texto (e audio transcrito). Midia segue na hora.
    if (!ehMidia || /^🎤/.test(textoRecebido)) {
      const textoAgrupado = await aguardarRajadaDeMensagens(sb, telefoneNormalizado, textoRecebido);
      if (textoAgrupado === null) {
        return new Response(JSON.stringify({ success: true, message: 'Agrupada com mensagem mais nova' }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      textoRecebido = textoAgrupado;
    }

    // 0. Verifica se ha conversa_estado aguardando resposta (state machine)
    const { data: conversaEstado } = await sb
      .from('conversa_estado')
      .select('*, campanhas(*)')
      .eq('contato_telefone', telefoneNormalizado)
      .eq('aguardando_resposta', true)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (conversaEstado) {
      console.log(`[Webhook] ConversaEstado encontrada para ${telefoneNormalizado} - acionando campanha-processor`);

      // Chama campanha-processor com acao resposta_recebida
      try {
        await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/campanha-processor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: JSON.stringify({
            acao: 'resposta_recebida',
            telefone: telefoneNormalizado,
            campanha_id: conversaEstado.campanha_id,
            texto_resposta: textoRecebido,
            message_type: ehMidia ? tipoMensagem : 'text',
            media_url: mediaUrlRecebida,
          }),
        });
      } catch (err) {
        console.error('[Webhook] Erro ao chamar campanha-processor:', err);
      }

      return new Response(JSON.stringify({ success: true, message: 'Processado via state machine' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // 0.5 VENDA DE MATERIAL FOTOGRAFICO
    // Toda resposta de um formando com venda em andamento vai para o
    // campanha-processor, que tem o prompt completo de vendas (com a quantidade
    // de fotos da planilha) e a etapa de conferencia de CPF/e-mail. Assim a
    // conversa nunca cai no fluxo generico ("Ola, sou a Sophia... em que posso
    // te ajudar?") depois que o formando escolhe a opcao.
    const { data: contatoVenda } = await sb
      .from('contatos_campanha')
      .select('id, campanha_id, status, dados_confirmados_em, campanhas!inner(tipo_atendimento)')
      .eq('telefone', telefoneNormalizado)
      .eq('campanhas.tipo_atendimento', 'venda_material')
      .in('status', ['enviando', 'saudacao_enviada', 'sem_retorno', 'em_conversa', 'confirmando_dados', 'compra_futura', 'interessado_compra', 'comprou'])
      .order('atualizado_em', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (contatoVenda) {
      const vendaJaRepassada =
        contatoVenda.status === 'comprou' ||
        (contatoVenda.status === 'interessado_compra' && !!contatoVenda.dados_confirmados_em);

      if (vendaJaRepassada) {
        // Venda ja esta com o especialista humano: so registra a mensagem
        // (sem resposta automatica) e garante o modo manual
        console.log(`[Webhook] Venda de ${telefoneNormalizado} ja repassada ao humano - salvando sem IA`);
        let contactIdVenda = contatoManual?.id as string | undefined;
        if (!contactIdVenda) {
          const { data: novo } = await sb
            .from('contacts')
            .insert({ phone: telefoneNormalizado, name: telefoneNormalizado, status: 'lead', assigned_to: 'manual' })
            .select('id')
            .single();
          contactIdVenda = novo?.id;
        }
        if (contactIdVenda) {
          await sb.from('messages').insert({
            contact_id: contactIdVenda,
            direction: 'in',
            content: textoRecebido,
            sent_by: 'contato',
            message_type: ehMidia ? tipoMensagem : 'text',
            media_url: mediaUrlRecebida,
          });
          await sb
            .from('contacts')
            .update({ assigned_to: 'manual', unread_count: (contatoManual?.unread_count || 0) + 1 })
            .eq('id', contactIdVenda);
        }
        return new Response(JSON.stringify({ success: true, skipped: true, reason: 'venda_com_humano' }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      console.log(`[Webhook] Venda de material em andamento (${contatoVenda.status}) - acionando campanha-processor`);
      try {
        await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/campanha-processor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: JSON.stringify({
            acao: 'resposta_recebida',
            telefone: telefoneNormalizado,
            campanha_id: contatoVenda.campanha_id,
            texto_resposta: textoRecebido,
            message_type: ehMidia ? tipoMensagem : 'text',
            media_url: mediaUrlRecebida,
            criar_conversa_se_ausente: true,
          }),
        });
      } catch (err) {
        console.error('[Webhook] Erro ao chamar campanha-processor (venda):', err);
      }

      return new Response(JSON.stringify({ success: true, message: 'Processado via fluxo de venda' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // 1. Verifica se contato esta em campanha ativa
    // Status validos para atendimento IA: saudacao_enviada, sem_retorno, em_conversa, agendado
    const { data: contatoCampanha, error } = await sb
      .from('contatos_campanha')
      .select('*, campanhas(*)')
      .eq('telefone', telefoneNormalizado)
      .in('status', ['saudacao_enviada', 'sem_retorno', 'em_conversa', 'agendado'])
      .limit(1)
      .maybeSingle();

    if (error) console.error('Erro ao buscar contato campanha:', error);

    // FLUXO DE CAMPANHA ATIVA
    if (contatoCampanha && !error) {
      const campanha = contatoCampanha.campanhas as any;
      console.log(`[Campanha Ativa] ${contatoCampanha.nome} - status: ${contatoCampanha.status}`);
      await executarFluxoCampanha(
        contatoCampanha,
        campanha,
        telefoneCliente,
        textoRecebido,
        sb,
        telefoneNormalizado
      );

      return new Response(JSON.stringify({ success: true, message: 'Processado na campanha' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // FLUXO PADRAO
    const { data: contatoParaUnread } = await sb
      .from('contacts')
      .select('id, unread_count')
      .eq('phone', telefoneNormalizado)
      .maybeSingle();

    if (contatoParaUnread) {
      await sb
        .from('contacts')
        .update({ unread_count: (contatoParaUnread.unread_count || 0) + 1 })
        .eq('id', contatoParaUnread.id);
    }

    await executarFluxoIaPadrao(telefoneCliente, textoRecebido, sb);

    return new Response(JSON.stringify({ success: true, message: 'Processado no fluxo comum' }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (globalError) {
    console.error('[Erro Critico Webhook]:', globalError);
    return new Response(JSON.stringify({ error: 'Erro interno' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}
