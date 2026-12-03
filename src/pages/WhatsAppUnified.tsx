import { useState, useEffect, useRef, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Search,
  Send,
  Bot,
  User,
  Calendar,
  Loader2,
  MessageSquare,
  Check,
  X,
  UserPlus,
  CheckCheck,
  Trash2,
  CheckCircle2,
  Paperclip,
  StickyNote,
  Clock,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { sendMsg, sendMedia, deleteMsg, fetchNumero2, fetchTelefonesNumero2, normalizarTelefone } from '../lib/uazapi';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from '../components/Toast';
import { WhatsAppConnection } from '../components/WhatsAppConnection';
import type { Contact, Message } from '../types';

type ContactFilter = 'todos' | 'ia' | 'manual' | 'aguarda' | 'vendas' | 'agendados' | 'notas';

const FILTER_LABELS: Record<ContactFilter, string> = {
  todos: 'Todos',
  ia: 'IA',
  manual: 'Manual',
  aguarda: 'Aguarda',
  vendas: 'Vendas',
  agendados: 'AG',
  notas: 'Notas',
};

// Cores padrao das marcacoes na lista de conversas
const COR_AG = '#22C55E'; // Agendado (verde)
const COR_VD = '#3B82F6'; // Vendido (azul)

type CampanhaInfo = {
  id: string;
  numero_contrato: string | null;
  curso: string | null;
  tipo_atendimento?: string;
  status?: string;
  valor_tabela?: number | null;
  valor_oferecido?: number | null;
  plano_escolhido?: string | null;
  forma_pagamento_escolhida?: string | null;
  formas_pagamento?: string | null;
};

type VendaResumo = { id: string; valor: number; forma: string | null; data: string; origem: string };

const FORMAS_PAGAMENTO = ['Pix', 'Dinheiro', 'Cartão 2x', 'Cartão AC 2x', 'DCC', 'Boleto'];

/** Divide uma lista em blocos (evita URL gigante e o limite de 1000 linhas do Supabase) */
const LOTE_LISTA = 120;

// ECONOMIA DE COTA DO SUPABASE
// Antes, com a tela aberta, a cada 60s a lista INTEIRA (contatos + ultima mensagem de
// cada um + agendamentos + campanhas + todas as vendas) era baixada de novo. Agora:
//  - o tempo real continua sendo a fonte principal (mensagem chega na hora)
//  - a conferencia de garantia busca SO as mensagens novas desde a ultima vista
//  - a lista completa so e recarregada a cada 15 min (ou ao voltar depois de 10 min fora)
//  - marcacoes AG / VD / campanha: recarregadas a cada 10 min (ou na hora, quando forcado)
const VERIFICACAO_COM_TEMPO_REAL_MS = 2 * 60000;
const VERIFICACAO_SEM_TEMPO_REAL_MS = 20000;
const RECARGA_COMPLETA_MS = 15 * 60000;
const VOLTA_DA_ABA_RECARGA_MS = 10 * 60000;
const DADOS_LATERAIS_MS = 10 * 60000;
const COLUNAS_MSG = 'id, contact_id, direction, content, sent_by, delivered, read, created_at, status, message_type, media_url, seq';

function emBlocos<T>(lista: T[], tamanho = 150): T[][] {
  const blocos: T[][] = [];
  for (let i = 0; i < lista.length; i += tamanho) blocos.push(lista.slice(i, i + tamanho));
  return blocos;
}

interface ContactWithLastMsg extends Contact {
  lastMessage?: Message;
  lastAppointment?: { date: string; shift: string; status: string };
  tipo_atendimento_campanha?: string;
  vendaProdutoConcluida?: boolean;
  vendaRegistrada?: { id: string; valor: number; forma: string | null; data: string; origem: string } | null;
  campanhaContatoId?: string;
  valorTabela?: number | null;
  valorOferecido?: number | null;
  planoEscolhido?: string | null;
  formaPagamentoEscolhida?: string | null;
  formasPagamento?: string | null;
}

export function WhatsAppUnified() {
  const [contacts, setContacts] = useState<ContactWithLastMsg[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);

  const [selectedContact, setSelectedContact] = useState<ContactWithLastMsg | null>(null);
  const [contactFilter, setContactFilter] = useState<ContactFilter>('todos');
  const [contactSearch, setContactSearch] = useState('');
  // Desenha so os primeiros contatos da lista (desenhar milhares de uma vez travava a tela)
  const [limiteLista, setLimiteLista] = useState(LOTE_LISTA);
  const [messageInput, setMessageInput] = useState('');
  const [sendingImage, setSendingImage] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [isManualMode, setIsManualMode] = useState(true);

  const [showNewContactModal, setShowNewContactModal] = useState(false);
  const [newContactForm, setNewContactForm] = useState({ name: '', phone: '' });
  const [savingContact, setSavingContact] = useState(false);

  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [scheduleForm, setScheduleForm] = useState({
    date: new Date().toISOString().split('T')[0],
    shift: 'Manha',
    location: '',
    status: 'scheduled',
    notes: '',
  });
  const [savingSchedule, setSavingSchedule] = useState(false);

  const [showVendaModal, setShowVendaModal] = useState(false);
  const [salvandoVenda, setSalvandoVenda] = useState(false);
  const [vendaForm, setVendaForm] = useState({
    valor: '',
    forma: 'Pix',
    data: '',
    formando: '',
    projeto: '',
    instituicao: '',
    curso: '',
    contratoCtt: '',
  });
  const [showNotaModal, setShowNotaModal] = useState(false);
  const [notaInput, setNotaInput] = useState('');
  const [savingNota, setSavingNota] = useState(false);

  const [showAgendarMensagemModal, setShowAgendarMensagemModal] = useState(false);
  const [agendarMensagemForm, setAgendarMensagemForm] = useState({
    conteudo: '',
    data: new Date().toISOString().split('T')[0],
    hora: '09:00',
  });
  const [savingMensagemAgendada, setSavingMensagemAgendada] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
const messagesContainerRef = useRef<HTMLDivElement>(null);
const shouldAutoScrollRef = useRef(true);
const lastMessageIdRef = useRef<string | null>(null);
  const realtimeConnectedRef = useRef(false);
  // Agendamentos e dados de campanha (marcacoes AG / VD): recarregados a cada 20s
  // no polling, ou na hora quando forcado (ex: depois de criar um agendamento)
  const dadosLateraisRef = useRef<{
    em: number;
    ids: number;
    agendamentos: Map<string, { date: string; shift: string; status: string }>;
    campanhas: Map<string, CampanhaInfo>;
    vendas: Map<string, VendaResumo>;
  } | null>(null);
  const selectedContactRef = useRef<ContactWithLastMsg | null>(null);
  // Anti-oscilacao: so uma busca de contatos por vez (as demais viram 1 pendente)
  // e so a resposta da busca de mensagens mais recente e aplicada na tela
  const contactsEmAndamentoRef = useRef(false);
  const contactsPendenteRef = useRef<{ forcar: boolean } | null>(null);
  const messagesReqRef = useRef(0);
  // Data (do servidor) da mensagem mais nova ja vista: a conferencia busca so o que veio depois
  const ultimaMsgVistaRef = useRef<string | null>(null);
  const ultimaRecargaCompletaRef = useRef(0);
  const verificandoRef = useRef(false);
  const { toasts, showToast, removeToast } = useToast();

  // Abre direto a conversa quando vem de outra tela (ex: Painel de Alertas): #/whatsapp?tel=5592...
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const tel = (searchParams.get('tel') || '').replace(/\D/g, '');
    if (!tel || contacts.length === 0) return;
    const fim = tel.slice(-8);
    const alvo = contacts.find((c) => String(c.phone || '').replace(/\D/g, '').endsWith(fim));
    if (alvo) {
      setSelectedContact(alvo);
      setContactFilter('todos');
    }
    setSearchParams({}, { replace: true });
  }, [contacts, searchParams]);

  // Mantem ref atualizada
  useEffect(() => {
    selectedContactRef.current = selectedContact;
  }, [selectedContact]);

  // Dois numeros de WhatsApp: quais conversas estao no Numero 2 (etiqueta Nº 1 / Nº 2)
  const [numero2Ativo, setNumero2Ativo] = useState(false);
  const [telefonesNumero2, setTelefonesNumero2] = useState<Set<string>>(new Set());
  useEffect(() => {
    let ativo = true;
    const carregar = async () => {
      const n2 = await fetchNumero2();
      if (!ativo) return;
      const ligado = !!(n2 && n2.ativo && n2.apiToken);
      setNumero2Ativo(ligado);
      if (ligado) {
        const tels = await fetchTelefonesNumero2();
        if (ativo) setTelefonesNumero2(tels);
      }
    };
    carregar();
    // A lista de telefones do Numero 2 muda pouco: confere a cada 10 min (antes a cada 1 min)
    const intervalo = setInterval(() => !document.hidden && carregar(), 10 * 60000);
    return () => {
      ativo = false;
      clearInterval(intervalo);
    };
  }, []);
  const numeroDaConversa = (phone?: string | null): 1 | 2 =>
    telefonesNumero2.has(normalizarTelefone(String(phone || ''))) ? 2 : 1;

  useEffect(() => {
    fetchContacts();

    // Listen for contacts sync events
    const handleContactsSynced = () => {
      fetchContacts(true);
    };
    window.addEventListener('contacts-synced', handleContactsSynced);

    return () => {
      window.removeEventListener('contacts-synced', handleContactsSynced);
    };
  }, []);

  // Recarrega as mensagens SO quando troca de conversa (pelo id). Antes dependia do
  // objeto inteiro: mudar nota/IA/manual recriava o objeto e a conversa "sumia"
  // (tela de carregando) e voltava.
  const selectedContactId = selectedContact?.id || null;
  useEffect(() => {
    const atual = selectedContactRef.current;
    if (!selectedContactId || !atual) {
      setMessages([]);
      return;
    }
    shouldAutoScrollRef.current = true;
    lastMessageIdRef.current = null;
    setMessages([]); // nao mostra mensagens da conversa anterior
    fetchMessages(selectedContactId);

    // Clear unread_count when opening conversation
    if (atual.unread_count && atual.unread_count > 0) {
      supabase
        .from('contacts')
        .update({ unread_count: 0 })
        .eq('id', selectedContactId)
        .then(() => {
          setContacts((prev) =>
            prev.map((c) => (c.id === selectedContactId ? { ...c, unread_count: 0 } : c))
          );
        });
    }
  }, [selectedContactId]);

  useEffect(() => {
    if (selectedContact) setIsManualMode(selectedContact.assigned_to === 'manual');
  }, [selectedContactId, selectedContact?.assigned_to]);

  // Funcao auxiliar para ordenar contatos por ultima mensagem
  const sortContactsByLastMessage = (contactsList: ContactWithLastMsg[]): ContactWithLastMsg[] => {
    const sorted = [...contactsList].sort((a, b) => {
      const aTime = a.lastMessage?.created_at ? new Date(a.lastMessage.created_at).getTime() : 0;
      const bTime = b.lastMessage?.created_at ? new Date(b.lastMessage.created_at).getTime() : 0;
      if (bTime !== aTime) return bTime - aTime;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
    return sorted;
  };

  // Realtime listener for new messages and status updates
  useEffect(() => {
    console.log('[WhatsApp] Configurando Realtime...');

    const channel = supabase
      .channel('messages-realtime', {
        config: {
          broadcast: { self: true },
        },
      })
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'messages',
        },
        (payload) => {
          console.log('[WhatsApp Realtime] ====== INSERT EVENT RECEIVED ======');
          console.log('[WhatsApp Realtime] Payload new:', payload.new);

          // Garantir que todos os campos existam
          const rawData = payload.new as Record<string, unknown>;
          const newMsg: Message = {
            id: String(rawData.id || ''),
            contact_id: String(rawData.contact_id || ''),
            direction: (rawData.direction as 'in' | 'out') || 'in',
            content: String(rawData.content || ''),
            sent_by: String(rawData.sent_by || 'contato'),
            delivered: Boolean(rawData.delivered),
            read: Boolean(rawData.read),
            created_at: String(rawData.created_at || new Date().toISOString()),
            status: (rawData.status as 'sent' | 'delivered' | 'read') || 'sent',
            message_type: (rawData.message_type as Message['message_type']) || 'text',
            media_url: (rawData.media_url as string | null) || null,
          };

          console.log('[WhatsApp Realtime] Mensagem processada:', newMsg.id, 'contact_id:', newMsg.contact_id, 'direction:', newMsg.direction);
          if (!ultimaMsgVistaRef.current || newMsg.created_at > ultimaMsgVistaRef.current) ultimaMsgVistaRef.current = newMsg.created_at;

                const currentSelectedContact = selectedContactRef.current;

          // Update messages list if viewing this contact
          if (currentSelectedContact?.id === newMsg.contact_id) {
            setMessages((prev) => {
              if (prev.some((m) => m.id === newMsg.id)) {
                console.log('[WhatsApp Realtime] Mensagem ja existe na lista');
                return prev;
              }
              console.log('[WhatsApp Realtime] Adicionando mensagem ao chat aberto, total:', prev.length + 1);
              return [...prev, newMsg];
            });
          }

          // Update contacts list: update lastMessage and re-sort
          setContacts((prev) => {
            console.log('[WhatsApp Realtime] Processando contato, prev length:', prev.length);
            console.log('[WhatsApp Realtime] newMsg.contact_id:', newMsg.contact_id, 'type:', typeof newMsg.contact_id);


            const existingContact = prev.find((c) => c.id === newMsg.contact_id);
            if (!existingContact) {
              console.log('[WhatsApp Realtime] Contato NAO ENCONTRADO para contact_id:', newMsg.contact_id);
              // Busca o contato novo FORA do setState (chamar aqui dentro disparava
              // varias buscas ao mesmo tempo e a lista ficava oscilando)
              setTimeout(() => fetchContacts(true), 0);
              return prev;
            }

            console.log('[WhatsApp Realtime] Contato ENCONTRADO:', existingContact.name, 'id:', existingContact.id);

            // Cria NOVO array com updated contact
            const updated = prev.map((c) => {
              if (c.id === newMsg.contact_id) {
                const newUnread = newMsg.direction === 'in' && currentSelectedContact?.id !== newMsg.contact_id
                  ? (c.unread_count || 0) + 1
                  : c.unread_count;
                console.log('[WhatsApp Realtime] Atualizando contato:', c.name, 'unread:', newUnread, 'msg time:', newMsg.created_at);
                // Retorna NOVO objeto para garantir mudanca de referencia
                return { ...c, lastMessage: newMsg, unread_count: newUnread };
              }
              return c;
            });

            // Re-sort - isso cria um novo array
            const sorted = sortContactsByLastMessage(updated);

            // Forca NOVA referencia do array para garantir re-render
            const sortedNewRef = [...sorted];

            console.log('[WhatsApp Realtime] Lista reordenada, len:', sortedNewRef.length);
            console.log('[WhatsApp Realtime] Primeiro:', sortedNewRef[0]?.name, 'lastMsg:', sortedNewRef[0]?.lastMessage?.created_at);
            console.log('[WhatsApp Realtime] Segundo:', sortedNewRef[1]?.name, 'lastMsg:', sortedNewRef[1]?.lastMessage?.created_at);
            return sortedNewRef;
          });
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'messages',
        },
        (payload) => {
          const updatedMsg = payload.new as Message;
          console.log('[WhatsApp Realtime] Status de mensagem atualizado:', updatedMsg.status);

          // Update message status in messages list
          setMessages((prev) =>
            prev.map((m) => (m.id === updatedMsg.id ? { ...m, status: updatedMsg.status } : m))
          );
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'contacts',
        },
        (payload) => {
          const updatedContact = payload.new as Contact;
          console.log('[WhatsApp Realtime] Contato atualizado:', updatedContact.id);
          setContacts((prev) => {
            const updated = prev.map((c) =>
              c.id === updatedContact.id ? { ...c, ...updatedContact } : c
            );
            return sortContactsByLastMessage(updated);
          });
        }
      )
      .subscribe((status) => {
        console.log('[WhatsApp Realtime] Status da conexao:', status);
        if (status === 'SUBSCRIBED') {
          console.log('[WhatsApp Realtime] Conectado com sucesso! Aguardando eventos...');
          realtimeConnectedRef.current = true;
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') {
          console.error('[WhatsApp Realtime] Erro na conexao:', status);
          realtimeConnectedRef.current = false;
        }
      });

    // Tempo real e a fonte principal. Conferencia de garantia LEVE (so mensagens novas):
    // a cada 2 min com o tempo real conectado, ou a cada 20s se ele cair. Lista completa
    // so a cada 15 min. Aba escondida nao consulta nada.
    let ultimaVerificacao = Date.now();
    let escondidaDesde = 0;
    const pollInterval = setInterval(() => {
      if (document.hidden) return;
      const intervalo = realtimeConnectedRef.current ? VERIFICACAO_COM_TEMPO_REAL_MS : VERIFICACAO_SEM_TEMPO_REAL_MS;
      if (Date.now() - ultimaVerificacao < intervalo) return;
      ultimaVerificacao = Date.now();
      if (Date.now() - ultimaRecargaCompletaRef.current >= RECARGA_COMPLETA_MS) fetchContacts(true);
      else verificarNovidades();
    }, 5000);

    // Ao voltar para a aba: conferencia leve; recarga completa so se ficou 10+ min fora
    const aoVoltarParaAba = () => {
      if (document.hidden) {
        escondidaDesde = Date.now();
        return;
      }
      ultimaVerificacao = Date.now();
      const ficouFora = escondidaDesde ? Date.now() - escondidaDesde : 0;
      if (ficouFora >= VOLTA_DA_ABA_RECARGA_MS) fetchContacts(true);
      else verificarNovidades();
    };
    document.addEventListener('visibilitychange', aoVoltarParaAba);

    return () => {
      console.log('[WhatsApp Realtime] Desconectando...');
      realtimeConnectedRef.current = false;
      supabase.removeChannel(channel);
      clearInterval(pollInterval);
      document.removeEventListener('visibilitychange', aoVoltarParaAba);
    };
  }, []); // Removido selectedContact da dependencia - agora usa ref

 useEffect(() => {
  if (messages.length === 0) return;
  const lastMsg = messages[messages.length - 1];
  const isNewMessage = lastMsg.id !== lastMessageIdRef.current;
  lastMessageIdRef.current = lastMsg.id;

  if (isNewMessage && shouldAutoScrollRef.current) {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }
}, [messages]);

const tempoMsg = (m?: { created_at?: string } | null) => (m?.created_at ? new Date(m.created_at).getTime() || 0 : 0);

// Uma busca por vez. Se outra for pedida no meio (polling, tempo real, voltar
// para a aba, envio), ela roda UMA vez depois que a atual terminar. Antes varias
// rodavam juntas e a resposta mais velha podia chegar por ultimo e sobrescrever a
// lista com conversas antigas.
const fetchContacts = async (silent = false, forcarLaterais = false): Promise<void> => {
  if (contactsEmAndamentoRef.current) {
    contactsPendenteRef.current = { forcar: (contactsPendenteRef.current?.forcar || false) || forcarLaterais };
    return;
  }
  contactsEmAndamentoRef.current = true;
  try {
    await fetchContactsInterno(silent, forcarLaterais);
  } finally {
    contactsEmAndamentoRef.current = false;
    const pendente = contactsPendenteRef.current;
    if (pendente) {
      contactsPendenteRef.current = null;
      fetchContacts(true, pendente.forcar);
    }
  }
};

const fetchContactsInterno = async (silent = false, forcarLaterais = false) => {
  if (!silent) setIsInitialLoading(true);
  try {
    // O Supabase devolve no maximo 1000 linhas por consulta: busca em paginas
    // de 1000 para nao "sumir" contato quando a base passa desse numero.
    let contactsData: any[] | null = [];
    let error: any = null;
    for (let inicio = 0; inicio < 50000; inicio += 1000) {
      const { data: pagina, error: erroPagina } = await supabase
        .from('contacts')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(inicio, inicio + 999);
      if (erroPagina) { error = erroPagina; contactsData = null; break; }
      contactsData.push(...(pagina || []));
      if (!pagina || pagina.length < 1000) break;
    }

    // Remove repetidos (contato novo entrando no meio da paginacao empurra a
    // pagina e o mesmo contato vinha 2x, bagunçando a lista)
    if (contactsData) {
      const vistos = new Set<string>();
      contactsData = contactsData.filter((c) => (vistos.has(c.id) ? false : (vistos.add(c.id), true)));
    }
    if (error) console.error('[fetchContacts] Erro ao buscar contatos (lista atual mantida):', error);

    if (!error && contactsData) {
      const contactIds = contactsData.map((c) => c.id);

      // Busca so a ultima mensagem de cada contato via funcao no banco
      // (evita o limite de 1000 linhas do PostgREST que fazia contatos
      // aparecerem como "Nenhuma mensagem" quando o total de mensagens
      // do sistema passava de 1000 - hoje ja sao milhares).
      // Em lotes de 1000 ids: a funcao tambem respeita o teto de 1000 linhas.
      let lastMessages: any[] = [];
      let lastMessagesError: any = null;
      // Lotes menores (300) para nao estourar o tempo limite do banco. Se um lote
      // falhar, os contatos dele ficam marcados e MANTEM a ultima mensagem que ja
      // estava na tela (antes iam para o fim da lista como "sem mensagem").
      const lotesIds: string[][] = [];
      for (let i = 0; i < contactIds.length; i += 300) lotesIds.push(contactIds.slice(i, i + 300));
      const idsComFalha = new Set<string>();
      const respostasLotes = await Promise.all(
        lotesIds.map(async (lote) => {
          let resp = await supabase.rpc('get_last_messages', { p_contact_ids: lote });
          if (resp.error) resp = await supabase.rpc('get_last_messages', { p_contact_ids: lote }); // 1 nova tentativa
          return { lote, resp };
        })
      );
      respostasLotes.forEach(({ lote, resp }: { lote: string[]; resp: { data: any; error: any } }) => {
        if (resp.error) {
          lastMessagesError = resp.error;
          lote.forEach((id) => idsComFalha.add(id));
          return;
        }
        lastMessages.push(...((resp.data as any[]) || []));
      });
      // Garante 1 mensagem por contato (a mais nova), mesmo se a funcao devolver mais
      {
        const porContato = new Map<string, any>();
        lastMessages.forEach((m) => {
          const atual = porContato.get(m.contact_id);
          if (!atual || tempoMsg(m) > tempoMsg(atual)) porContato.set(m.contact_id, m);
        });
        lastMessages = Array.from(porContato.values());
      }

      if (lastMessagesError) {
        console.error('[WhatsApp] Erro ao buscar ultimas mensagens:', lastMessagesError);
      }

      const cache = dadosLateraisRef.current;
      const precisaRecarregar =
        !silent || forcarLaterais || !cache || cache.ids !== contactIds.length || Date.now() - cache.em > DADOS_LATERAIS_MS;

      let lastAptByContact = cache?.agendamentos || new Map<string, { date: string; shift: string; status: string }>();
      let campanhaByPhone = cache?.campanhas || new Map<string, CampanhaInfo>();
      let vendasPorChave = cache?.vendas || new Map<string, VendaResumo>();

      const lastMsgPrimeiro = new Map<string, Message>();
      (lastMessages || []).forEach((m: Message) => lastMsgPrimeiro.set(m.contact_id, m));
      ultimaRecargaCompletaRef.current = Date.now();
      (lastMessages || []).forEach((m: Message) => {
        if (m.created_at && (!ultimaMsgVistaRef.current || m.created_at > ultimaMsgVistaRef.current)) ultimaMsgVistaRef.current = m.created_at;
      });
      if (!cache && !silent) {
        setContacts(
          sortContactsByLastMessage(
            (contactsData as Contact[]).map((contact) => ({ ...contact, lastMessage: lastMsgPrimeiro.get(contact.id) }))
          )
        );
        setIsInitialLoading(false);
      }

      if (precisaRecarregar) {
        // Agendamentos: busca em blocos de contatos (antes era uma consulta so com
        // todos os IDs na URL, que passava do limite e falhava em silencio -
        // por isso a marcacao de agendado tinha sumido)
        const novosAgendamentos = new Map<string, { date: string; shift: string; status: string; created_at?: string }>();
        const respostasApt = await Promise.all(
          emBlocos(contactIds).map((bloco) =>
            supabase
              .from('appointments')
              .select('contact_id, date, shift, status, created_at')
              .in('contact_id', bloco)
              .order('created_at', { ascending: false })
          )
        );
        let falhouApt = false;
        respostasApt.forEach(({ data, error: errApt }) => {
          if (errApt) {
            falhouApt = true;
            console.error('[WhatsApp] Erro ao buscar agendamentos:', errApt);
          }
          (data || []).forEach((a: any) => {
            const atual = novosAgendamentos.get(a.contact_id);
            if (!atual || String(a.created_at) > String(atual.created_at)) novosAgendamentos.set(a.contact_id, a);
          });
        });

        // Dados de campanha pelo telefone (contrato, curso, venda)
        const contactPhones = (contactsData as Contact[]).map((c) => c.phone).filter(Boolean);
        const novasCampanhas = new Map<string, CampanhaInfo>();
        const respostasCamp = await Promise.all(
          emBlocos(contactPhones).map((bloco) =>
            supabase
              .from('contatos_campanha')
              .select('id, telefone, numero_contrato, curso, status, valor_tabela, valor_oferecido, plano_escolhido, forma_pagamento_escolhida, formas_pagamento, campanhas(tipo_atendimento)')
              .in('telefone', bloco)
          )
        );
        let falhouCamp = false;
        respostasCamp.forEach(({ data, error: errCamp }) => {
          if (errCamp) {
            falhouCamp = true;
            console.error('[WhatsApp] Erro ao buscar dados de campanha:', errCamp);
          }
          (data || []).forEach((cc: any) => {
            const info: CampanhaInfo = {
              id: cc.id,
              numero_contrato: cc.numero_contrato,
              curso: cc.curso,
              tipo_atendimento: cc.campanhas?.tipo_atendimento,
              status: cc.status,
              valor_tabela: cc.valor_tabela,
              valor_oferecido: cc.valor_oferecido,
              plano_escolhido: cc.plano_escolhido,
              forma_pagamento_escolhida: cc.forma_pagamento_escolhida,
              formas_pagamento: cc.formas_pagamento,
            };
            const atual = novasCampanhas.get(cc.telefone);
            // Mesmo telefone em mais de uma campanha: o registro VENDIDO prevalece
            if (!atual || (info.status === 'comprou' && atual.status !== 'comprou')) {
              novasCampanhas.set(cc.telefone, info);
            }
          });
        });

        // Vendas registradas (marcacao VD): por contato e por telefone. Inclui
        // clientes fora da base que foram vendidos manualmente.
        const novasVendas = new Map<string, VendaResumo>();
        let falhouVendas = false;
        for (let inicio = 0; inicio < 20000; inicio += 1000) {
          const { data: vs, error: errV } = await supabase
            .from('vendas')
            .select('id, contact_id, telefone, valor_total, forma_pagamento, data_venda, origem')
            .order('data_venda', { ascending: false })
            .range(inicio, inicio + 999);
          if (errV) {
            falhouVendas = true;
            break;
          }
          (vs || []).forEach((v: any) => {
            const resumo: VendaResumo = { id: v.id, valor: Number(v.valor_total) || 0, forma: v.forma_pagamento, data: v.data_venda, origem: v.origem };
            if (v.contact_id && !novasVendas.has(`c:${v.contact_id}`)) novasVendas.set(`c:${v.contact_id}`, resumo);
            if (v.telefone && !novasVendas.has(`t:${v.telefone}`)) novasVendas.set(`t:${v.telefone}`, resumo);
          });
          if (!vs || vs.length < 1000) break;
        }
        if (!falhouVendas || !cache) vendasPorChave = novasVendas;

        // Se uma consulta falhar, mantem os dados anteriores (nao some com as marcacoes)
        if (!falhouApt || !cache) lastAptByContact = novosAgendamentos;
        if (!falhouCamp || !cache) campanhaByPhone = novasCampanhas;
        dadosLateraisRef.current = {
          em: Date.now(),
          ids: contactIds.length,
          agendamentos: lastAptByContact,
          campanhas: campanhaByPhone,
          vendas: vendasPorChave,
        };
      }

      const lastMsgByContact = new Map<string, Message>();
      (lastMessages || []).forEach((m: Message) => {
        lastMsgByContact.set(m.contact_id, m);
      });

      const contactsWithMsgs = (contactsData as Contact[]).map((contact) => {
        const campanhaData = campanhaByPhone.get(contact.phone);
        const venda = vendasPorChave.get(`c:${contact.id}`) || vendasPorChave.get(`t:${contact.phone}`) || null;
        return {
          ...contact,
          contract_number: contact.contract_number || campanhaData?.numero_contrato || undefined,
          course: contact.course || campanhaData?.curso || undefined,
          tipo_atendimento_campanha: campanhaData?.tipo_atendimento,
          vendaProdutoConcluida: campanhaData?.status === 'comprou' || !!venda,
          vendaRegistrada: venda,
          campanhaContatoId: campanhaData?.id,
          valorTabela: campanhaData?.valor_tabela,
          valorOferecido: campanhaData?.valor_oferecido,
          planoEscolhido: campanhaData?.plano_escolhido,
          formaPagamentoEscolhida: campanhaData?.forma_pagamento_escolhida,
          formasPagamento: campanhaData?.formas_pagamento,
          lastMessage: lastMsgByContact.get(contact.id),
          lastAppointment: lastAptByContact.get(contact.id),
        };
      });

      // Mescla com o que ja esta na tela: a busca leva alguns segundos e, nesse
      // meio tempo, o tempo real pode ter trazido uma mensagem mais nova. Sem isso
      // a resposta "velha" sobrescrevia, a conversa descia na lista e depois voltava.
      const agora = Date.now();
      setContacts((prev) => {
        const prevPorId = new Map(prev.map((c) => [c.id, c]));
        const mesclados = contactsWithMsgs.map((c) => {
          const antigo = prevPorId.get(c.id);
          if (!antigo) return c;
          const msgTela = antigo.lastMessage;
          const msgBusca = c.lastMessage;
          const telaMaisNova = !!msgTela && (!msgBusca || tempoMsg(msgTela) > tempoMsg(msgBusca));
          // Mantem a da tela se a consulta desse contato falhou, ou se ela chegou
          // agora pelo tempo real (ultimos 3 min) e a busca ainda nao a viu
          const manter = telaMaisNova && (idsComFalha.has(c.id) || agora - tempoMsg(msgTela) < 180000);
          if (!manter) return c;
          return { ...c, lastMessage: msgTela, unread_count: Math.max(c.unread_count || 0, antigo.unread_count || 0) };
        });
        return sortContactsByLastMessage(mesclados);
      });
      console.log('[fetchContacts] Carregados', contactsWithMsgs.length, 'contatos', idsComFalha.size ? `(${idsComFalha.size} com falha na ultima msg - mantidos)` : '');
    }
  } catch (err) {
    console.error('[fetchContacts] Erro:', err);
  }
  if (!silent) setIsInitialLoading(false);
};

  /**
   * Conferencia leve: busca SO as mensagens criadas depois da ultima vista (com 2 min de
   * folga) e atualiza a lista e a conversa aberta. Contato desconhecido -> recarga completa.
   */
  const verificarNovidades = async () => {
    if (verificandoRef.current) return;
    const desde = ultimaMsgVistaRef.current;
    if (!desde) {
      fetchContacts(true);
      return;
    }
    verificandoRef.current = true;
    try {
      const inicio = new Date(new Date(desde).getTime() - 2 * 60000).toISOString();
      const { data, error } = await supabase
        .from('messages')
        .select(COLUNAS_MSG)
        .gt('created_at', inicio)
        .order('created_at', { ascending: true })
        .limit(500);
      if (error || !data) return;
      const novas = data as Message[];
      if (!novas.length) return;
      if (novas.length >= 500) {
        // Muita coisa nova (ex: ficou muito tempo sem conexao): recarrega tudo
        fetchContacts(true);
        return;
      }
      novas.forEach((m) => {
        if (m.created_at && (!ultimaMsgVistaRef.current || m.created_at > ultimaMsgVistaRef.current)) ultimaMsgVistaRef.current = m.created_at;
      });

      const ultimaPorContato = new Map<string, Message>();
      novas.forEach((m) => ultimaPorContato.set(m.contact_id, m));
      let contatoDesconhecido = false;
      setContacts((prev) => {
        const ids = new Set(prev.map((c) => c.id));
        ultimaPorContato.forEach((_, cid) => {
          if (!ids.has(cid)) contatoDesconhecido = true;
        });
        let mudou = false;
        const atualizados = prev.map((c) => {
          const m = ultimaPorContato.get(c.id);
          if (!m || (c.lastMessage && tempoMsg(c.lastMessage) >= tempoMsg(m))) return c;
          mudou = true;
          return { ...c, lastMessage: m };
        });
        return mudou ? sortContactsByLastMessage(atualizados) : prev;
      });
      if (contatoDesconhecido) setTimeout(() => fetchContacts(true), 0);

      const aberta = selectedContactRef.current?.id;
      const daAberta = aberta ? novas.filter((m) => m.contact_id === aberta) : [];
      if (daAberta.length) {
        setMessages((prev) => {
          const ids = new Set(prev.map((m) => m.id));
          const extras = daAberta.filter((m) => !ids.has(m.id));
          return extras.length ? [...prev, ...extras] : prev;
        });
      }
    } finally {
      verificandoRef.current = false;
    }
  };

  const fetchMessages = async (contactId: string, silent = false) => {
    const req = ++messagesReqRef.current;
    if (!silent) setIsLoadingMessages(true);
    // Busca as 1000 MAIS RECENTES (antes vinham as 1000 mais antigas: em conversa
    // longa as atuais nao apareciam)
    const { data, error } = await supabase
      .from('messages')
      .select('*')
      .eq('contact_id', contactId)
      .order('created_at', { ascending: false })
      .order('seq', { ascending: false })
      .limit(1000);

    // Resposta atrasada (ja trocou de conversa ou ja saiu busca mais nova): descarta
    if (req !== messagesReqRef.current || selectedContactRef.current?.id !== contactId) return;

    if (!error && data) {
      const lista = (data as Message[]).slice().reverse();
      setMessages((prev) => {
        // Mantem mensagens que chegaram pelo tempo real depois que a busca saiu
        const ids = new Set(lista.map((m) => m.id));
        const ultimoTempo = lista.length ? tempoMsg(lista[lista.length - 1]) : 0;
        const agora = Date.now();
        const extras = prev.filter(
          (m) => m.contact_id === contactId && !ids.has(m.id) && tempoMsg(m) >= ultimoTempo && agora - tempoMsg(m) < 180000
        );
        return extras.length ? [...lista, ...extras] : lista;
      });
    } else if (error) {
      console.error('[fetchMessages] Erro (mensagens atuais mantidas):', error);
    }
    setIsLoadingMessages(false);
  };

  const normalizePhone = (phone: string): string => {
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
};

  const handleCreateContact = async () => {
    if (!newContactForm.name.trim() || !newContactForm.phone.trim()) {
      showToast('Preencha nome e telefone', 'error');
      return;
    }

    setSavingContact(true);
    const phoneNormalized = normalizePhone(newContactForm.phone);

    // Verifica se ja existe contato com esse telefone
    const { data: existing } = await supabase
      .from('contacts')
      .select('id')
      .eq('phone', phoneNormalized)
      .maybeSingle();

    if (existing) {
      showToast('Ja existe um contato com esse telefone', 'error');
      setSavingContact(false);
      return;
    }

    const { data: created, error } = await supabase
      .from('contacts')
      .insert({
        name: newContactForm.name.trim(),
        phone: phoneNormalized,
        status: 'lead',
        assigned_to: 'manual',
      })
      .select()
      .single();

    if (error) {
      showToast('Erro ao criar contato: ' + error.message, 'error');
    } else {
      showToast('Contato criado com sucesso!', 'success');
      setShowNewContactModal(false);
      setNewContactForm({ name: '', phone: '' });
      await fetchContacts(true);
      if (created) setSelectedContact({ ...created, lastMessage: undefined });
    }
    setSavingContact(false);
  };

  // useMemo garante recalcular quando contacts mudar
  const filteredContacts = useMemo(() => {
    const filtered = contacts.filter((c) => {
      const matchesFilter =
        contactFilter === 'todos' ||
        (contactFilter === 'ia' && c.assigned_to === 'ia') ||
        (contactFilter === 'manual' && c.assigned_to === 'manual') ||
        (contactFilter === 'aguarda' && c.status === 'lead') ||
        (contactFilter === 'vendas' && c.tipo_atendimento_campanha === 'venda_material') ||
        (contactFilter === 'agendados' && !!c.lastAppointment) ||
        (contactFilter === 'notas' && !!c.observacao);

    const matchesSearch =
  !contactSearch || (c.name || '').toLowerCase().includes(contactSearch.toLowerCase());

      return matchesFilter && matchesSearch;
    });
    return filtered;
  }, [contacts, contactFilter, contactSearch]);

  // Volta para o primeiro lote ao trocar filtro/busca
  useEffect(() => {
    setLimiteLista(LOTE_LISTA);
  }, [contactFilter, contactSearch]);

  const handleSendMessage = async () => {
    if (!messageInput.trim() || !selectedContact) return;

    const sentBy = isManualMode ? 'manual' : 'ia';
    const textToSend = messageInput;

    try {
      // Envia de verdade pelo WhatsApp via uazapiGO ANTES de gravar como enviada
      const waMessageId = await sendMsg(selectedContact.phone, textToSend);

      const { error } = await supabase.from('messages').insert({
        contact_id: selectedContact.id,
        direction: 'out',
        content: textToSend,
        sent_by: sentBy,
        delivered: true,
        read: false,
        wa_message_id: waMessageId !== 'sent' ? waMessageId : null,
      });

      if (!error) {
        setMessageInput('');
        shouldAutoScrollRef.current = true;
        fetchMessages(selectedContact.id, true);
        fetchContacts(true);
        showToast('Mensagem enviada', 'success');
      } else {
        showToast('Enviado no WhatsApp, mas erro ao salvar no banco', 'error');
      }
    } catch (err) {
      // sendMsg falhou - NAO grava como enviada, mostra o erro real
      const msg = err instanceof Error ? err.message : 'Erro desconhecido';
      showToast(`Erro ao enviar: ${msg}`, 'error');
    }
  };

  const handleSelectImage = () => {
    imageInputRef.current?.click();
  };

  const handleImageFileChosen = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !selectedContact) return;

    if (!file.type.startsWith('image/')) {
      showToast('Selecione um arquivo de imagem', 'error');
      return;
    }

    setSendingImage(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error('Falha ao ler o arquivo'));
        reader.readAsDataURL(file);
      });

      const legenda = messageInput.trim() || undefined;
      const sentBy = isManualMode ? 'manual' : 'ia';

      const { fileUrl, messageId: waMessageId } = await sendMedia(selectedContact.phone, base64, 'image', legenda);

      const { error } = await supabase.from('messages').insert({
        contact_id: selectedContact.id,
        direction: 'out',
        content: legenda || '[Imagem enviada]',
        sent_by: sentBy,
        delivered: true,
        read: false,
        message_type: 'image',
        media_url: fileUrl || base64,
        wa_message_id: waMessageId !== 'sent' ? waMessageId : null,
      });

      if (!error) {
        setMessageInput('');
        shouldAutoScrollRef.current = true;
        fetchMessages(selectedContact.id, true);
        fetchContacts(true);
        showToast('Imagem enviada', 'success');
      } else {
        showToast('Enviada no WhatsApp, mas erro ao salvar no banco', 'error');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro desconhecido';
      showToast(`Erro ao enviar imagem: ${msg}`, 'error');
    } finally {
      setSendingImage(false);
    }
  };

  const handleDeleteMessage = async (messageId: string) => {
    // Busca no banco o id da mensagem no WhatsApp (a lista na tela pode nao ter)
    const { data: info } = await supabase
      .from('messages')
      .select('direction, wa_message_id')
      .eq('id', messageId)
      .maybeSingle();
    const podeApagarParaTodos = info?.direction === 'out' && !!info?.wa_message_id;

    if (podeApagarParaTodos) {
      if (!confirm('Apagar esta mensagem PARA TODOS? Ela some do sistema, do WhatsApp conectado e do cliente.')) return;
      try {
        await deleteMsg(info!.wa_message_id as string, selectedContact?.phone);
      } catch (err) {
        const motivo = err instanceof Error ? err.message : 'erro desconhecido';
        if (!confirm(`Nao foi possivel apagar no WhatsApp (${motivo}). O WhatsApp so permite apagar para todos por cerca de 2 dias.\n\nApagar so do sistema?`)) return;
      }
    } else if (info?.direction === 'in') {
      if (!confirm('Esta mensagem foi enviada pelo cliente. O WhatsApp nao permite apagar mensagem do cliente no celular dele.\n\nApagar so do sistema?')) return;
    } else {
      if (!confirm('Esta mensagem foi enviada antes da atualizacao e nao tem o codigo do WhatsApp, entao so pode ser apagada do sistema.\n\nApagar do sistema?')) return;
    }

    const { error } = await supabase.from('messages').delete().eq('id', messageId);
    if (error) {
      showToast('Erro ao excluir mensagem', 'error');
      return;
    }
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
    showToast(podeApagarParaTodos ? 'Mensagem apagada para todos' : 'Mensagem excluida do sistema', 'success');
  };

  const handleDeleteContact = async (contactId: string) => {
    if (!confirm('Excluir este contato e todas as suas mensagens?')) return;
    await supabase.from('messages').delete().eq('contact_id', contactId);
    const { error } = await supabase.from('contacts').delete().eq('id', contactId);
    if (error) {
      showToast('Erro ao excluir contato', 'error');
      return;
    }
    setContacts((prev) => prev.filter((c) => c.id !== contactId));
    if (selectedContact?.id === contactId) setSelectedContact(null);
    showToast('Contato excluido', 'success');
  };

  const handleAssignTo = async (assignTo: 'ia' | 'manual') => {
    if (!selectedContact) return;

    const { error } = await supabase
      .from('contacts')
      .update({ assigned_to: assignTo })
      .eq('id', selectedContact.id);

    if (!error) {
      const updated = { ...selectedContact, assigned_to: assignTo };
      setSelectedContact(updated);
      setContacts((prev) =>
        prev.map((c) => (c.id === selectedContact.id ? updated : c))
      );
      setIsManualMode(assignTo === 'manual');
      showToast(`Contato atribuido para ${assignTo === 'ia' ? 'IA' : 'Manual'}`, 'success');
    }
  };

  // ===================== REGISTRAR VENDA (marcacao VD) =====================
  // Funciona para formando da campanha e para cliente fora da base: a venda vai
  // para a tabela "vendas" e entra no Funil de Vendas.
  const handleMarkAsSold = () => {
    if (!selectedContact) return;
    setVendaForm({
      valor: selectedContact.valorOferecido ? String(selectedContact.valorOferecido) : '',
      forma: 'Pix',
      data: new Date().toLocaleDateString('en-CA'),
      formando: selectedContact.name && !/^\+?\d+$/.test(selectedContact.name) ? selectedContact.name : '',
      projeto: selectedContact.contract_number || '',
      instituicao: '',
      curso: selectedContact.course || '',
      contratoCtt: '',
    });
    setShowVendaModal(true);
  };

  const handleSalvarVenda = async () => {
    if (!selectedContact) return;
    const valor = Number(String(vendaForm.valor).replace(/\./g, '').replace(',', '.'));
    if (!valor || valor <= 0) {
      showToast('Informe o valor da venda', 'error');
      return;
    }
    if (!vendaForm.formando.trim()) {
      showToast('Informe o nome do formando', 'error');
      return;
    }
    setSalvandoVenda(true);
    const colunaPorForma: Record<string, string> = {
      'Pix': 'valor_pix',
      'Dinheiro': 'valor_dinheiro',
      'Cartão 2x': 'valor_cartao',
      'Cartão AC 2x': 'valor_cartao_ac',
      'DCC': 'valor_dcc',
      'Boleto': 'valor_boleto',
    };
    const { data: nova, error } = await supabase
      .from('vendas')
      .insert({
        data_venda: vendaForm.data,
        formando: vendaForm.formando.trim().toUpperCase(),
        telefone: selectedContact.phone,
        contact_id: selectedContact.id,
        contato_campanha_id: selectedContact.campanhaContatoId || null,
        projeto: vendaForm.projeto.trim() || null,
        instituicao: vendaForm.instituicao.trim() || null,
        curso: vendaForm.curso.trim() || null,
        contrato_ctt: vendaForm.contratoCtt.trim() || null,
        valor_total: valor,
        [colunaPorForma[vendaForm.forma] || 'valor_pix']: valor,
        forma_pagamento: vendaForm.forma,
        vendedor: 'JAIRO',
        origem: selectedContact.campanhaContatoId ? 'campanha' : 'manual',
      })
      .select('id')
      .single();
    if (error) {
      setSalvandoVenda(false);
      showToast(
        error.message.includes('contrato_ctt') ? 'Esse contrato CTT já está registrado em outra venda' : 'Erro ao registrar venda: ' + error.message,
        'error'
      );
      return;
    }
    if (selectedContact.campanhaContatoId) {
      await supabase.from('contatos_campanha').update({ status: 'comprou' }).eq('id', selectedContact.campanhaContatoId);
    }
    setSalvandoVenda(false);
    setShowVendaModal(false);

    const resumo: VendaResumo = { id: nova?.id, valor, forma: vendaForm.forma, data: vendaForm.data, origem: selectedContact.campanhaContatoId ? 'campanha' : 'manual' };
    const updated = { ...selectedContact, vendaProdutoConcluida: true, vendaRegistrada: resumo };
    setSelectedContact(updated);
    setContacts((prev) => prev.map((c) => (c.id === selectedContact.id ? updated : c)));
    fetchContacts(true, true);
    showToast('Venda registrada! Já conta no Funil de Vendas.', 'success');
  };

  const handleDesfazerVenda = async () => {
    if (!selectedContact) return;
    const venda = selectedContact.vendaRegistrada;
    if (venda?.origem === 'planilha') {
      showToast('Essa venda veio da planilha de acerto e não pode ser desfeita por aqui', 'error');
      return;
    }
    if (!window.confirm(`Desfazer a venda de ${selectedContact.name}? Ela sai do Funil de Vendas.`)) return;
    if (venda?.id) {
      await supabase.from('vendas').delete().eq('id', venda.id);
    }
    if (selectedContact.campanhaContatoId) {
      await supabase.from('contatos_campanha').update({ status: 'em_conversa' }).eq('id', selectedContact.campanhaContatoId);
    }
    const updated = { ...selectedContact, vendaProdutoConcluida: false, vendaRegistrada: null };
    setSelectedContact(updated);
    setContacts((prev) => prev.map((c) => (c.id === selectedContact.id ? updated : c)));
    fetchContacts(true, true);
    showToast('Venda desfeita', 'success');
  };

  const handleOpenNota = () => {
    if (!selectedContact) return;
    setNotaInput(selectedContact.observacao || '');
    setShowNotaModal(true);
  };

  const handleSaveNota = async () => {
    if (!selectedContact) return;
    setSavingNota(true);

    const novaNota = notaInput.trim() || null;

    const { error } = await supabase
      .from('contacts')
      .update({ observacao: novaNota })
      .eq('id', selectedContact.id);

    if (error) {
      showToast('Erro ao salvar observacao: ' + error.message, 'error');
      setSavingNota(false);
      return;
    }

    const updated = { ...selectedContact, observacao: novaNota };
    setSelectedContact(updated);
    setContacts((prev) =>
      prev.map((c) => (c.id === selectedContact.id ? updated : c))
    );
    showToast('Observacao salva', 'success');
    setSavingNota(false);
    setShowNotaModal(false);
  };

  const handleOpenAgendarMensagem = () => {
    setAgendarMensagemForm({
      conteudo: '',
      data: new Date().toISOString().split('T')[0],
      hora: '09:00',
    });
    setShowAgendarMensagemModal(true);
  };

  const handleSalvarMensagemAgendada = async () => {
    if (!selectedContact) return;

    if (!agendarMensagemForm.conteudo.trim()) {
      showToast('Escreva o conteudo da mensagem', 'error');
      return;
    }
    if (!agendarMensagemForm.data || !agendarMensagemForm.hora) {
      showToast('Informe a data e o horario do envio', 'error');
      return;
    }

    const enviarEm = new Date(`${agendarMensagemForm.data}T${agendarMensagemForm.hora}:00`);
    if (Number.isNaN(enviarEm.getTime())) {
      showToast('Data/horario invalidos', 'error');
      return;
    }
    if (enviarEm.getTime() <= Date.now()) {
      showToast('Escolha uma data/horario no futuro', 'error');
      return;
    }

    setSavingMensagemAgendada(true);

    const { error } = await supabase.from('mensagens_agendadas').insert({
      contact_id: selectedContact.id,
      conteudo: agendarMensagemForm.conteudo.trim(),
      enviar_em: enviarEm.toISOString(),
    });

    setSavingMensagemAgendada(false);

    if (error) {
      showToast('Erro ao agendar mensagem: ' + error.message, 'error');
      return;
    }

    showToast('Mensagem programada com sucesso!', 'success');
    setShowAgendarMensagemModal(false);
  };

  const formatCurrency = (value?: number | null): string | null => {
    if (value === null || value === undefined) return null;
    return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  };

  const formatPhoneDisplay = (phone: string): string => {
    if (!phone) return '';
    let digits = phone.replace(/\D/g, '');
    if (digits.startsWith('55') && digits.length > 11) digits = digits.slice(2);
    if (digits.length === 11) {
      return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    }
    if (digits.length === 10) {
      return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
    }
    return phone;
  };

  const getInitials = (name: string | null | undefined) => {
    const safeName = name || '?';
    return safeName
      .split(' ')
      .slice(0, 2)
      .map((n) => n[0] || '')
      .join('')
      .toUpperCase();
  };

  const getAssignmentBadge = (assignedTo: string) => {
    switch (assignedTo) {
      case 'ia':
        return { bg: 'rgba(139, 92, 246, 0.15)', color: '#8B5CF6', label: 'IA' };
      case 'manual':
        return { bg: 'rgba(59, 130, 246, 0.15)', color: '#3B82F6', label: 'Manual' };
      default:
        return { bg: 'rgba(245, 158, 11, 0.15)', color: '#F59E0B', label: 'Aguarda' };
    }
  };

const formatTime = (dateStr: string) => {
  const date = new Date(dateStr);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();

  const time = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  if (isToday) {
    return time;
  }

  const day = date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  return `${day} · ${time}`;
};

  const formatDateLabel = (dateStr: string): string => {
    const date = new Date(dateStr);
    const now = new Date();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);

    if (date.toDateString() === now.toDateString()) return 'Hoje';
    if (date.toDateString() === yesterday.toDateString()) return 'Ontem';
    return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  };

  type ChatItem =
    | { type: 'divider'; key: string; label: string }
    | { type: 'message'; key: string; msg: Message };

  const chatItems = useMemo<ChatItem[]>(() => {
    const items: ChatItem[] = [];
    let lastDateKey = '';
    for (const msg of messages) {
      const dateKey = new Date(msg.created_at).toDateString();
      if (dateKey !== lastDateKey) {
        items.push({ type: 'divider', key: `divider-${dateKey}`, label: formatDateLabel(msg.created_at) });
        lastDateKey = dateKey;
      }
      items.push({ type: 'message', key: msg.id, msg });
    }
    return items;
  }, [messages]);

  if (isInitialLoading) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-200px)]">
        <div className="text-center">
          <Loader2 size={40} className="animate-spin mx-auto mb-4" style={{ color: 'var(--accent-primary)' }} />
          <p style={{ color: 'var(--text-muted)' }}>Carregando contatos...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <WhatsAppConnection />

      <div className="h-[600px]">
        <div
          className="flex h-full rounded-xl overflow-hidden"
          style={{ border: '1px solid var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}
        >
          {/* Column 1: Contacts */}
          <div
            className="flex flex-col"
            style={{ width: '260px', backgroundColor: 'var(--bg-surface)', borderRight: '1px solid var(--border-subtle)' }}
          >
            <div className="p-3 space-y-2">
              <div className="flex gap-1 items-center">
                {(['todos', 'ia', 'manual', 'aguarda', 'vendas', 'agendados', 'notas'] as ContactFilter[]).map((f) => (
                  <button
                    key={f}
                    onClick={() => setContactFilter(f)}
                    title={f === 'agendados' ? 'Agendados' : undefined}
                    className="flex-1 py-1.5 text-[11px] font-medium rounded-md transition-colors"
                    style={{
                      backgroundColor: contactFilter === f ? 'var(--bg-surface-raised)' : 'transparent',
                      color: contactFilter === f ? 'var(--text-primary)' : 'var(--text-muted)',
                    }}
                  >
                    {FILTER_LABELS[f]}
                  </button>
                ))}
                <button
                  onClick={() => setShowNewContactModal(true)}
                  title="Novo contato"
                  className="btn-icon flex-shrink-0"
                  style={{ padding: '6px', color: 'var(--accent-primary)' }}
                >
                  <UserPlus size={14} />
                </button>
              </div>
              <div className="relative">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2"
                  style={{ color: 'var(--text-muted)' }}
                />
                <input
                  type="text"
                  placeholder="Buscar contato..."
                  value={contactSearch}
                  onChange={(e) => setContactSearch(e.target.value)}
                  className="input-dark w-full pl-9"
                  style={{ fontSize: '12px', padding: '8px 10px 8px 34px' }}
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto">
              {filteredContacts.length === 0 ? (
                <div className="p-4 text-center">
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Nenhum contato encontrado
                  </p>
                </div>
              ) : (
                filteredContacts.slice(0, limiteLista).map((contact) => {
                  const badge = getAssignmentBadge(contact.assigned_to);
                  const hasUnread = (contact.unread_count || 0) > 0;
                  const isSold = contact.vendaProdutoConcluida === true;
                  return (
                    <div
                      key={contact.id}
                      onClick={() => setSelectedContact(contact)}
                      className="group w-full p-3 text-left transition-colors cursor-pointer hover:bg-[var(--bg-surface-raised)]"
                      style={{
                        backgroundColor:
                          selectedContact?.id === contact.id ? 'var(--bg-surface-raised)' : 'transparent',
                        borderBottom: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex items-center gap-3">
                        <div className="relative">
                          <div
                            className="w-10 h-10 rounded-full flex items-center justify-center text-xs font-semibold flex-shrink-0"
                            style={{
                              backgroundColor: `hsl(${((contact.name || '?').charCodeAt(0) % 36) * 10}, 60%, 50%)`,
                              color: 'white',
                            }}
                          >
                            {getInitials(contact.name)}
                          </div>
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="text-sm truncate"
                              style={{
                                color: 'var(--text-primary)',
                                fontWeight: hasUnread ? 600 : 500,
                              }}
                            >
                              {contact.name || 'Sem nome'}
                            </span>
                            <div className="flex items-center gap-2">
                              {numero2Ativo && (
                                <span
                                  className="flex-shrink-0 px-1.5 rounded text-[10px] font-semibold"
                                  title={`Conversa pelo WhatsApp Numero ${numeroDaConversa(contact.phone)}`}
                                  style={numeroDaConversa(contact.phone) === 2
                                    ? { color: '#25D366', backgroundColor: 'rgba(37, 211, 102, 0.15)' }
                                    : { color: 'var(--text-muted)', backgroundColor: 'rgba(100, 116, 139, 0.15)' }}
                                >
                                  Nº {numeroDaConversa(contact.phone)}
                                </span>
                              )}
                              {hasUnread && (
                                <span
                                  className="flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[10px] font-semibold"
                                  style={{
                                    backgroundColor: '#25D366',
                                    color: 'white',
                                  }}
                                >
                                  {contact.unread_count}
                                </span>
                              )}
                              {contact.lastAppointment && (
                                <span
                                  className="badge flex-shrink-0"
                                  title={(() => {
                                    const parts = contact.lastAppointment!.date.split('-');
                                    const dataFmt = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : contact.lastAppointment!.date;
                                    return `Agendado: ${dataFmt}${contact.lastAppointment!.shift ? ' · ' + contact.lastAppointment!.shift : ''}`;
                                  })()}
                                  style={{
                                    backgroundColor: COR_AG,
                                    color: 'white',
                                    fontSize: '9px',
                                    fontWeight: 700,
                                    padding: '2px 6px',
                                  }}
                                >
                                  AG
                                </span>
                              )}
                              {isSold && (
                                <span
                                  className="badge flex-shrink-0"
                                  title="Vendido"
                                  style={{
                                    backgroundColor: COR_VD,
                                    color: 'white',
                                    fontSize: '9px',
                                    fontWeight: 700,
                                    padding: '2px 6px',
                                  }}
                                >
                                  VD
                                </span>
                              )}
                              {!!contact.observacao && (
                                <span title={contact.observacao} className="flex-shrink-0 inline-flex">
                                  <StickyNote size={13} style={{ color: '#F59E0B' }} />
                                </span>
                              )}
                              <span
                                className="badge flex-shrink-0"
                                style={{
                                  backgroundColor: badge.bg,
                                  color: badge.color,
                                  fontSize: '9px',
                                  padding: '2px 6px',
                                }}
                              >
                                {badge.label}
                              </span>
                              <button
                                onClick={(e) => { e.stopPropagation(); handleDeleteContact(contact.id); }}
                                className="opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0"
                                style={{ padding: '2px' }}
                              >
                                <Trash2 size={14} style={{ color: '#EF4444' }} />
                              </button>
                            </div>
                          </div>
                          <p
                            className="text-xs truncate mt-0.5"
                            style={{
                              color: hasUnread ? 'var(--text-primary)' : 'var(--text-muted)',
                              fontWeight: hasUnread ? 500 : 400,
                            }}
                          >
                            {contact.lastMessage?.content || 'Nenhuma mensagem'}
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
              {filteredContacts.length > limiteLista && (
                <button
                  type="button"
                  onClick={() => setLimiteLista((l) => l + LOTE_LISTA * 2)}
                  className="w-full p-3 text-xs"
                  style={{ color: 'var(--info)' }}
                >
                  Mostrar mais contatos ({filteredContacts.length - limiteLista} restantes)
                </button>
              )}
            </div>
          </div>

          {/* Column 2: Chat */}
          <div
            className="flex-1 flex flex-col"
            style={{ backgroundColor: 'var(--bg-primary)', minWidth: 0 }}
          >
            {selectedContact ? (
              <>
                <div
                  className="p-4 flex items-center justify-between"
                  style={{
                    borderBottom: '1px solid var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface)',
                  }}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className="w-10 h-10 rounded-full flex items-center justify-center text-xs font-semibold"
                      style={{
                        backgroundColor: `hsl(${((selectedContact.name || '?').charCodeAt(0) % 36) * 10}, 60%, 50%)`,
                        color: 'white',
                      }}
                    >
                      {getInitials(selectedContact.name)}
                    </div>
                    <div>
                      <h3 className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                        {selectedContact.name || 'Sem nome'}
                      </h3>
                        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        <span>{formatPhoneDisplay(selectedContact.phone)}</span>
                        {numero2Ativo && (
                          <span style={{ color: numeroDaConversa(selectedContact.phone) === 2 ? '#25D366' : undefined }}>
                            {' '}· pelo WhatsApp Nº {numeroDaConversa(selectedContact.phone)}
                          </span>
                        )}
                      </div>
                      {(selectedContact.contract_number || selectedContact.course) && (
                        <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {selectedContact.contract_number && (
                            <span>Contrato: {selectedContact.contract_number}</span>
                          )}
                          {selectedContact.contract_number && selectedContact.course && <span>-</span>}
                          {selectedContact.course && (
                            <span>{selectedContact.course}</span>
                          )}
                        </div>
                      )}
                      {selectedContact.lastAppointment && (
                        <div className="flex items-center gap-1.5 text-[11px]" style={{ color: COR_AG }}>
                          <span className="badge" style={{ backgroundColor: COR_AG, color: 'white', fontSize: '9px', fontWeight: 700, padding: '1px 5px' }}>AG</span>
                          <span>
                            Agendado
                            {(() => {
                              const parts = selectedContact.lastAppointment!.date.split('-');
                              const dataFmt = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : selectedContact.lastAppointment!.date;
                              return ` · ${dataFmt}${selectedContact.lastAppointment!.shift ? ' · ' + selectedContact.lastAppointment!.shift : ''}`;
                            })()}
                          </span>
                        </div>
                      )}
                      {selectedContact.vendaProdutoConcluida && (
                        <div className="flex items-center gap-1.5 text-[11px]" style={{ color: COR_VD }}>
                          <CheckCircle2 size={11} />
                          <span>
                            Vendido
                            {!selectedContact.vendaRegistrada && (
                              <span style={{ color: '#F59E0B' }}> · valor não registrado</span>
                            )}
                            {selectedContact.vendaRegistrada ? (
                              <>
                                {' · '}{formatCurrency(selectedContact.vendaRegistrada.valor)}
                                {selectedContact.vendaRegistrada.forma && <> · {selectedContact.vendaRegistrada.forma}</>}
                                {' · '}{selectedContact.vendaRegistrada.data.split('-').reverse().join('/')}
                              </>
                            ) : (
                              <>
                                {(formatCurrency(selectedContact.valorOferecido) || formatCurrency(selectedContact.valorTabela)) && (
                                  <> · {formatCurrency(selectedContact.valorOferecido) || formatCurrency(selectedContact.valorTabela)}</>
                                )}
                                {(selectedContact.formaPagamentoEscolhida || selectedContact.formasPagamento) && (
                                  <> · {selectedContact.formaPagamentoEscolhida || selectedContact.formasPagamento}</>
                                )}
                              </>
                            )}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleAssignTo('manual')}
                      className="btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '11px' }}
                    >
                      <User size={12} />
                      Assumir
                    </button>
                    <button
                      onClick={() => handleAssignTo('ia')}
                      className="btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '11px' }}
                    >
                      <Bot size={12} />
                      Para IA
                    </button>
                    {!selectedContact.vendaProdutoConcluida ? (
                      <button
                        onClick={handleMarkAsSold}
                        className="btn-secondary"
                        style={{ padding: '6px 10px', fontSize: '11px', backgroundColor: COR_VD, color: 'white' }}
                        title="Registrar a venda deste contato (entra no Funil de Vendas)"
                      >
                        <CheckCircle2 size={12} />
                        Vendido
                      </button>
                    ) : (
                      <>
                      {!selectedContact.vendaRegistrada && (
                        <button
                          onClick={handleMarkAsSold}
                          className="btn-secondary"
                          style={{ padding: '6px 10px', fontSize: '11px', backgroundColor: '#F59E0B', color: 'white' }}
                          title="Este contato está como vendido, mas sem o valor da venda. Registre para somar no Funil."
                        >
                          <CheckCircle2 size={12} />
                          Registrar valor
                        </button>
                      )}
                      <button
                        onClick={handleDesfazerVenda}
                        className="btn-secondary"
                        style={{ padding: '6px 10px', fontSize: '11px' }}
                        title="Desfazer a marcação de vendido"
                      >
                        <X size={12} />
                        Desfazer VD
                      </button>
                      </>
                    )}
                    <button
                      onClick={handleOpenNota}
                      className="btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '11px', backgroundColor: selectedContact.observacao ? 'rgba(245, 158, 11, 0.15)' : undefined }}
                      title={selectedContact.observacao || 'Adicionar observacao'}
                    >
                      <StickyNote size={12} style={{ color: selectedContact.observacao ? '#F59E0B' : undefined }} />
                      Observacao
                    </button>
                    <button
                      onClick={handleOpenAgendarMensagem}
                      className="btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '11px' }}
                    >
                      <Clock size={12} />
                      Programar Mensagem
                    </button>
                    <button
                      onClick={() => setShowScheduleModal(true)}
                      className="btn-primary"
                      style={{ padding: '6px 10px', fontSize: '11px' }}
                    >
                      <Calendar size={12} />
                      Agendar
                    </button>
                  </div>
                </div>

                <div
  ref={messagesContainerRef}
  onScroll={() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    shouldAutoScrollRef.current = distanceFromBottom < 100;
  }}
  className="flex-1 overflow-y-auto p-4 space-y-3"
>
                  {isLoadingMessages ? (
                    <div className="text-center py-8">
                      <Loader2 size={20} className="animate-spin mx-auto" style={{ color: 'var(--text-muted)' }} />
                    </div>
                  ) : messages.length === 0 ? (
                    <div className="text-center py-8">
                      <MessageSquare size={32} className="mx-auto mb-2" style={{ color: 'var(--text-muted)' }} />
                      <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                        Nenhuma mensagem ainda
                      </p>
                    </div>
                  ) : (
                    chatItems.map((item) => {
                      if (item.type === 'divider') {
                        return (
                          <div key={item.key} className="flex justify-center my-3">
                            <span
                              className="px-3 py-1 rounded-full text-xs font-medium"
                              style={{
                                backgroundColor: 'var(--bg-surface-raised)',
                                color: 'var(--text-muted)',
                                border: '1px solid var(--border-subtle)',
                              }}
                            >
                              {item.label}
                            </span>
                          </div>
                        );
                      }

                      const { msg } = item;
                      const isReceived = msg.direction === 'in';
                      const isAI = msg.sent_by === 'ia';
                      const msgStatus = msg.status || 'sent';

                      // Render checkmarks based on status
                      const renderCheckmarks = () => {
                        if (isReceived) return null;

                        if (msgStatus === 'read') {
                          return <CheckCheck size={14} style={{ color: '#34B7F1' }} />;
                        } else if (msgStatus === 'delivered') {
                          return <CheckCheck size={14} style={{ color: 'var(--text-muted)' }} />;
                        } else {
                          return <Check size={14} style={{ color: 'var(--text-muted)' }} />;
                        }
                      };

                      return (
                        <div
                          key={item.key}
                          className={`group flex items-center gap-2 ${isReceived ? 'justify-start' : 'justify-end'}`}
                        >
                          {isReceived && (
                            <button
                              onClick={() => handleDeleteMessage(msg.id)}
                              className="opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0"
                              style={{ padding: '2px' }}
                            >
                              <Trash2 size={12} style={{ color: 'var(--text-muted)' }} />
                            </button>
                          )}
                          <div
                            className="max-w-[70%] p-3 rounded-lg text-sm"
                            style={{
                              backgroundColor: isReceived
                                ? 'var(--bg-surface)'
                                : isAI
                                  ? 'rgba(139, 92, 246, 0.2)'
                                  : 'rgba(59, 130, 246, 0.2)',
                              border: isReceived ? '1px solid var(--border-subtle)' : 'none',
                            }}
                          >
                            {!isReceived && (
                              <div className="flex items-center gap-1 mb-1">
                                <span
                                  className="text-[10px] font-medium"
                                  style={{ color: isAI ? '#8B5CF6' : '#3B82F6' }}
                                >
                                  {isAI ? 'IA' : 'Voce'}
                                </span>
                              </div>
                            )}
                            {(msg.message_type === 'audio' || msg.message_type === 'ptt') && msg.media_url && (
                              <audio controls preload="none" src={msg.media_url} className="mb-1" style={{ maxWidth: '240px', height: '36px' }} />
                            )}
                            {msg.message_type === 'image' && msg.media_url && (
                              <a href={msg.media_url} target="_blank" rel="noopener noreferrer">
                                <img
                                  src={msg.media_url}
                                  alt="Imagem enviada"
                                  className="rounded mb-1"
                                  style={{ maxWidth: '220px', maxHeight: '220px', display: 'block' }}
                                />
                              </a>
                            )}
                            {msg.message_type === 'sticker' && msg.media_url && (
                              <img src={msg.media_url} alt="Figurinha" className="mb-1" style={{ maxWidth: '120px', maxHeight: '120px', display: 'block' }} />
                            )}
                            {msg.message_type === 'video' && msg.media_url && (
                              <video controls preload="none" src={msg.media_url} className="rounded mb-1" style={{ maxWidth: '240px', maxHeight: '240px', display: 'block' }} />
                            )}
                            {msg.message_type === 'document' && msg.media_url && (
                              <a
                                href={msg.media_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex items-center gap-2 p-2 rounded mb-1"
                                style={{ backgroundColor: 'var(--bg-surface-raised)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
                              >
                                <Paperclip size={14} />
                                <span className="text-xs font-medium">Abrir documento</span>
                              </a>
                            )}
                            {!(msg.media_url && msg.message_type && msg.message_type !== 'text' && /^\[.*\]$/.test(msg.content || '')) && (
                              <p style={{ color: 'var(--text-primary)' }}>{msg.content}</p>
                            )}
                            <div className="flex items-center justify-end gap-1 mt-1">
                              <span style={{ color: 'var(--text-muted)', fontSize: '10px' }}>
                                {formatTime(msg.created_at)}
                              </span>
                              {renderCheckmarks()}
                            </div>
                          </div>
                          {!isReceived && (
                            <button
                              onClick={() => handleDeleteMessage(msg.id)}
                              className="opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0"
                              style={{ padding: '2px' }}
                            >
                              <Trash2 size={12} style={{ color: 'var(--text-muted)' }} />
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                <div
                  className="p-3"
                  style={{ borderTop: '1px solid var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}
                >
                  <div className="flex items-center gap-2 mb-2">
                    <button
                      onClick={() => setIsManualMode(false)}
                      className="badge"
                      style={{
                        backgroundColor: !isManualMode ? 'rgba(139, 92, 246, 0.15)' : 'var(--bg-surface-raised)',
                        color: !isManualMode ? '#8B5CF6' : 'var(--text-muted)',
                        cursor: 'pointer',
                      }}
                    >
                      <Bot size={12} />
                      IA
                    </button>
                    <button
                      onClick={() => setIsManualMode(true)}
                      className="badge"
                      style={{
                        backgroundColor: isManualMode ? 'rgba(59, 130, 246, 0.15)' : 'var(--bg-surface-raised)',
                        color: isManualMode ? '#3B82F6' : 'var(--text-muted)',
                        cursor: 'pointer',
                      }}
                    >
                      <User size={12} />
                      Manual
                    </button>
                  </div>
                  <div className="flex items-end gap-2">
                    <input
                      ref={imageInputRef}
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={handleImageFileChosen}
                    />
                    <button
                      onClick={handleSelectImage}
                      disabled={sendingImage}
                      className="btn-primary"
                      title="Enviar imagem"
                      style={{
                        padding: '10px 12px',
                        backgroundColor: 'var(--bg-surface-raised)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {sendingImage ? <Loader2 size={16} className="animate-spin" /> : <Paperclip size={16} />}
                    </button>
                    <textarea
                      value={messageInput}
                      onChange={(e) => setMessageInput(e.target.value)}
                      placeholder={
                        isManualMode ? 'Digite sua mensagem...' : 'Mensagem que a IA vai enviar...'
                      }
                      className="input-dark flex-1 resize-none"
                      rows={2}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          handleSendMessage();
                        }
                      }}
                    />
                    <button
                      onClick={handleSendMessage}
                      disabled={!messageInput.trim()}
                      className="btn-primary"
                      style={{
                        padding: '10px 16px',
                        backgroundColor: isManualMode ? 'var(--accent-primary)' : '#8B5CF6',
                      }}
                    >
                      <Send size={16} />
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center">
                <div className="text-center">
                  <MessageSquare size={48} className="mx-auto mb-3" style={{ color: 'var(--text-muted)' }} />
                  <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    Selecione um contato para iniciar
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Modal Novo Contato */}
      {showNewContactModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={(e) => { if (e.target === e.currentTarget) setShowNewContactModal(false); }}
        >
          <div
            className="w-full max-w-sm rounded-xl p-6 space-y-5"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-subtle)' }}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center"
                  style={{ backgroundColor: 'rgba(59, 130, 246, 0.15)' }}
                >
                  <UserPlus size={16} style={{ color: 'var(--accent-primary)' }} />
                </div>
                <h3 className="text-base font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Novo contato
                </h3>
              </div>
              <button
                onClick={() => setShowNewContactModal(false)}
                className="btn-icon"
                style={{ padding: '4px' }}
              >
                <X size={16} style={{ color: 'var(--text-muted)' }} />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                  Nome completo
                </label>
                <input
                  type="text"
                  placeholder="Ex: Joao Silva"
                  value={newContactForm.name}
                  onChange={(e) => setNewContactForm({ ...newContactForm, name: e.target.value })}
                  className="input-dark w-full"
                  autoFocus
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                  Telefone (com DDD)
                </label>
                <div className="flex gap-2">
                  <span
                    className="flex items-center px-3 rounded-lg text-sm font-medium flex-shrink-0"
                    style={{
                      backgroundColor: 'var(--bg-surface-raised)',
                      color: 'var(--text-muted)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    BR +55
                  </span>
                  <input
                    type="tel"
                    placeholder="(47) 99999-9999"
                    value={newContactForm.phone}
                    onChange={(e) => setNewContactForm({ ...newContactForm, phone: e.target.value })}
                    className="input-dark flex-1"
                    onKeyDown={(e) => { if (e.key === 'Enter') handleCreateContact(); }}
                  />
                </div>
                <p className="text-[11px] mt-1" style={{ color: 'var(--text-muted)' }}>
                  O codigo do pais 55 sera adicionado automaticamente
                </p>
              </div>
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => setShowNewContactModal(false)}
                className="btn-secondary flex-1"
              >
                Cancelar
              </button>
              <button
                onClick={handleCreateContact}
                disabled={savingContact || !newContactForm.name.trim() || !newContactForm.phone.trim()}
                className="btn-primary flex-1"
              >
                {savingContact ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />}
                {savingContact ? 'Salvando...' : 'Criar contato'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Registrar Venda */}
      {showVendaModal && selectedContact && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={() => setShowVendaModal(false)}
        >
          <div
            className="rounded-lg p-5 w-full max-w-lg space-y-4"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Registrar venda
                </h3>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  {selectedContact.campanhaContatoId ? 'Formando da campanha' : 'Cliente fora da base'} · {formatPhoneDisplay(selectedContact.phone)}
                </p>
              </div>
              <button onClick={() => setShowVendaModal(false)} className="btn-icon">
                <X size={16} />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Nome do formando *</label>
                <input
                  value={vendaForm.formando}
                  onChange={(e) => setVendaForm({ ...vendaForm, formando: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Nome completo"
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Valor total (R$) *</label>
                <input
                  value={vendaForm.valor}
                  onChange={(e) => setVendaForm({ ...vendaForm, valor: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Ex: 800"
                  inputMode="decimal"
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Forma de pagamento</label>
                <select
                  value={vendaForm.forma}
                  onChange={(e) => setVendaForm({ ...vendaForm, forma: e.target.value })}
                  className="input-dark w-full"
                >
                  {FORMAS_PAGAMENTO.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Data da venda</label>
                <input
                  type="date"
                  value={vendaForm.data}
                  onChange={(e) => setVendaForm({ ...vendaForm, data: e.target.value })}
                  className="input-dark w-full"
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Projeto (contrato da turma)</label>
                <input
                  value={vendaForm.projeto}
                  onChange={(e) => setVendaForm({ ...vendaForm, projeto: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Ex: 8022/2023"
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Instituição</label>
                <input
                  value={vendaForm.instituicao}
                  onChange={(e) => setVendaForm({ ...vendaForm, instituicao: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Ex: Ulbra"
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Curso</label>
                <input
                  value={vendaForm.curso}
                  onChange={(e) => setVendaForm({ ...vendaForm, curso: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Ex: Direito"
                />
              </div>
              <div className="col-span-2">
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>Contrato CTT (opcional)</label>
                <input
                  value={vendaForm.contratoCtt}
                  onChange={(e) => setVendaForm({ ...vendaForm, contratoCtt: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Ex: NCZS25041716 (evita contar a venda duas vezes na planilha)"
                />
              </div>
            </div>

            <div className="flex gap-2">
              <button onClick={() => setShowVendaModal(false)} className="btn-secondary flex-1">
                Cancelar
              </button>
              <button onClick={handleSalvarVenda} disabled={salvandoVenda} className="btn-primary flex-1">
                {salvandoVenda ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                {salvandoVenda ? 'Registrando...' : 'Registrar venda'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Observacao */}
      {showNotaModal && selectedContact && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={() => setShowNotaModal(false)}
        >
          <div
            className="rounded-lg p-5 w-full max-w-md space-y-4"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                Observacao - {selectedContact.name}
              </h3>
              <button onClick={() => setShowNotaModal(false)} className="btn-icon">
                <X size={16} />
              </button>
            </div>
            <textarea
              value={notaInput}
              onChange={(e) => setNotaInput(e.target.value)}
              placeholder="Ex: Vai pagar dia 30/09"
              className="input-dark w-full"
              rows={4}
              style={{ resize: 'vertical' }}
            />
            <div className="flex gap-2">
              <button
                onClick={() => setShowNotaModal(false)}
                className="btn-secondary flex-1"
              >
                Cancelar
              </button>
              <button
                onClick={handleSaveNota}
                disabled={savingNota}
                className="btn-primary flex-1"
              >
                {savingNota ? <Loader2 size={14} className="animate-spin" /> : <StickyNote size={14} />}
                {savingNota ? 'Salvando...' : 'Salvar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Programar Mensagem */}
      {showAgendarMensagemModal && selectedContact && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={() => setShowAgendarMensagemModal(false)}
        >
          <div
            className="rounded-lg p-5 w-full max-w-md space-y-4"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                Programar mensagem - {selectedContact.name}
              </h3>
              <button onClick={() => setShowAgendarMensagemModal(false)} className="btn-icon">
                <X size={16} />
              </button>
            </div>
            <textarea
              value={agendarMensagemForm.conteudo}
              onChange={(e) => setAgendarMensagemForm({ ...agendarMensagemForm, conteudo: e.target.value })}
              placeholder="Mensagem que sera enviada automaticamente"
              className="input-dark w-full"
              rows={4}
              style={{ resize: 'vertical' }}
            />
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="text-xs" style={{ color: 'var(--text-muted)' }}>Data</label>
                <input
                  type="date"
                  value={agendarMensagemForm.data}
                  onChange={(e) => setAgendarMensagemForm({ ...agendarMensagemForm, data: e.target.value })}
                  className="input-dark w-full"
                />
              </div>
              <div className="flex-1">
                <label className="text-xs" style={{ color: 'var(--text-muted)' }}>Horario</label>
                <input
                  type="time"
                  value={agendarMensagemForm.hora}
                  onChange={(e) => setAgendarMensagemForm({ ...agendarMensagemForm, hora: e.target.value })}
                  className="input-dark w-full"
                />
              </div>
            </div>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              A mensagem e enviada automaticamente pelo sistema no horario escolhido (pode levar
              ate alguns minutos apos o horario, dependendo da frequencia de verificacao).
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => setShowAgendarMensagemModal(false)}
                className="btn-secondary flex-1"
              >
                Cancelar
              </button>
              <button
                onClick={handleSalvarMensagemAgendada}
                disabled={savingMensagemAgendada}
                className="btn-primary flex-1"
              >
                {savingMensagemAgendada ? <Loader2 size={14} className="animate-spin" /> : <Clock size={14} />}
                {savingMensagemAgendada ? 'Salvando...' : 'Programar envio'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Agendamento Manual */}
      {showScheduleModal && selectedContact && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={(e) => { if (e.target === e.currentTarget) setShowScheduleModal(false); }}
        >
          <div
            className="w-full max-w-md rounded-xl p-6 space-y-5"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-subtle)' }}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center"
                  style={{ backgroundColor: 'rgba(34, 197, 94, 0.15)' }}
                >
                  <Calendar size={16} style={{ color: '#22C55E' }} />
                </div>
                <div>
                  <h3 className="text-base font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Novo Agendamento
                  </h3>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {selectedContact.name || 'Sem nome'} - {formatPhoneDisplay(selectedContact.phone)}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowScheduleModal(false)}
                className="btn-icon"
                style={{ padding: '4px' }}
              >
                <X size={16} style={{ color: 'var(--text-muted)' }} />
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!scheduleForm.date) {
                  showToast('Informe a data', 'error');
                  return;
                }
                setSavingSchedule(true);
                const { error: aptError } = await supabase.from('appointments').insert({
                  contact_id: selectedContact.id,
                  graduand_name: selectedContact.name || 'Sem nome',
                  contract_number: selectedContact.contract_number || null,
                  course: selectedContact.course || null,
                  date: scheduleForm.date,
                  shift: scheduleForm.shift,
                  location: scheduleForm.location || null,
                  status: scheduleForm.status,
                  notes: scheduleForm.notes || null,
                  seller_name: 'Manual',
                });
                setSavingSchedule(false);
                if (aptError) {
                  showToast('Erro ao criar agendamento: ' + aptError.message, 'error');
                } else {
                  showToast('Agendamento criado com sucesso!', 'success');
                  setShowScheduleModal(false);
                  setScheduleForm({
                    date: new Date().toISOString().split('T')[0],
                    shift: 'Manha',
                    location: '',
                    status: 'scheduled',
                    notes: '',
                  });
                  fetchContacts(true, true);
                }
              }}
              className="space-y-3"
            >
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                    Data *
                  </label>
                  <input
                    type="date"
                    value={scheduleForm.date}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, date: e.target.value })}
                    className="input-dark w-full"
                    required
                  />
                </div>
                <div>
                  <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                    Turno / Horario
                  </label>
                  <select
                    value={scheduleForm.shift}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, shift: e.target.value })}
                    className="input-dark w-full"
                  >
                    <option value="Manha">Manha</option>
                    <option value="Tarde">Tarde</option>
                    <option value="Noite">Noite</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                  Local
                </label>
                <input
                  type="text"
                  value={scheduleForm.location}
                  onChange={(e) => setScheduleForm({ ...scheduleForm, location: e.target.value })}
                  className="input-dark w-full"
                  placeholder="Ex: Sao Paulo, Rio de Janeiro..."
                />
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                  Status
                </label>
                <select
                  value={scheduleForm.status}
                  onChange={(e) => setScheduleForm({ ...scheduleForm, status: e.target.value })}
                  className="input-dark w-full"
                >
                  <option value="scheduled">Agendado</option>
                  <option value="confirmed">Confirmado</option>
                  <option value="completed">Concluido</option>
                  <option value="cancelled">Cancelado</option>
                  <option value="Em negociacao">Em Negociacao</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-muted)' }}>
                  Observacoes
                </label>
                <textarea
                  value={scheduleForm.notes}
                  onChange={(e) => setScheduleForm({ ...scheduleForm, notes: e.target.value })}
                  className="input-dark w-full resize-none"
                  rows={2}
                  placeholder="Opcional..."
                />
              </div>
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowScheduleModal(false)}
                  className="btn-secondary flex-1"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingSchedule}
                  className="btn-primary flex-1"
                >
                  {savingSchedule ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                  {savingSchedule ? 'Salvando...' : 'Agendar'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ToastContainer toasts={toasts} removeToast={removeToast} />
    </div>
  );
}
