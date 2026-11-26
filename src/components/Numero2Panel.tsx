import { useEffect, useState } from 'react';
import { CheckCircle, AlertCircle, Loader2, Save, Smartphone, Copy } from 'lucide-react';
import { fetchNumero2, saveNumero2, getInstanceStatus, Numero2Settings } from '../lib/uazapi';
import { supabase } from '../lib/supabase';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from './Toast';

/**
 * Cadastro do segundo numero de WhatsApp (segunda instancia da UAZAPI).
 * O Numero 1 continua configurado no card acima, como sempre.
 */
export function Numero2Panel() {
  const [form, setForm] = useState<Numero2Settings>({ apelido: 'Numero 2', apiUrl: '', apiToken: '', ativo: false });
  const [carregando, setCarregando] = useState(true);
  const [salvando, setSalvando] = useState(false);
  const [verificando, setVerificando] = useState(false);
  const [conectado, setConectado] = useState<boolean | null>(null);
  const [tabelaExiste, setTabelaExiste] = useState(true);
  const { toasts, showToast, removeToast } = useToast();

  const urlWebhook = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/uazapi-webhook?numero=2`;

  useEffect(() => {
    (async () => {
      const n2 = await fetchNumero2();
      if (n2) setForm(n2);
      else setTabelaExiste(false);
      setCarregando(false);
      if (n2?.apiToken) {
        const st = await getInstanceStatus(2);
        setConectado(st.connected);
      }
    })();
  }, []);

  const salvar = async () => {
    if (form.ativo && !form.apiToken.trim()) {
      showToast('Informe o token da instancia do Numero 2 antes de ativar', 'error');
      return;
    }
    setSalvando(true);
    try {
      await saveNumero2(form);
      // Primeira ativacao: o aquecimento (limite diario) do Numero 2 comeca hoje
      if (form.ativo) {
        const hoje = new Date().toISOString().slice(0, 10);
        await supabase.from('envio_config').update({ aquecimento_inicio_n2: hoje }).eq('id', 1).is('aquecimento_inicio_n2', null);
      }
      showToast('Numero 2 salvo', 'success');
      setTabelaExiste(true);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Erro ao salvar', 'error');
    }
    setSalvando(false);
  };

  const verificar = async () => {
    setVerificando(true);
    try {
      await saveNumero2(form);
      const st = await getInstanceStatus(2);
      setConectado(st.connected);
      showToast(st.connected ? 'Numero 2 conectado' : `Numero 2 desconectado (${st.status})`, st.connected ? 'success' : 'error');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Erro ao verificar', 'error');
    }
    setVerificando(false);
  };

  const copiarWebhook = async () => {
    try {
      await navigator.clipboard.writeText(urlWebhook);
      showToast('URL do webhook copiada', 'success');
    } catch {
      showToast('Nao foi possivel copiar', 'error');
    }
  };

  const campo = {
    backgroundColor: 'var(--bg-primary)',
    border: '1px solid var(--border)',
    color: 'var(--text-primary)',
  };

  return (
    <div className="p-6 rounded-xl border" style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border)' }}>
      <ToastContainer toasts={toasts} removeToast={removeToast} />
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-lg flex items-center justify-center" style={{ backgroundColor: 'rgba(37, 211, 102, 0.15)' }}>
          <Smartphone size={20} style={{ color: '#25D366' }} />
        </div>
        <div>
          <h3 className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            WhatsApp - Numero 2
          </h3>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            Segundo numero para revezar os atendimentos. Cada formando conversa sempre pelo mesmo numero.
          </p>
        </div>
      </div>

      {carregando ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="animate-spin" size={24} style={{ color: 'var(--accent-primary)' }} />
        </div>
      ) : !tabelaExiste ? (
        <p className="text-sm p-4 rounded-lg" style={{ color: 'var(--warning)', border: '1px solid var(--warning)' }}>
          A estrutura do Numero 2 ainda nao existe no banco. Rode o script SQL "dois_numeros_whatsapp" no Supabase e recarregue a pagina.
        </p>
      ) : (
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--text-secondary)' }}>
              Apelido (aparece nas conversas e campanhas)
            </label>
            <input
              type="text"
              value={form.apelido}
              onChange={(e) => setForm({ ...form, apelido: e.target.value })}
              className="w-full px-4 py-3 rounded-lg text-sm"
              style={campo}
              placeholder="Numero 2"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--text-secondary)' }}>
              Token da instancia do Numero 2
            </label>
            <input
              type="password"
              value={form.apiToken}
              onChange={(e) => setForm({ ...form, apiToken: e.target.value })}
              className="w-full px-4 py-3 rounded-lg text-sm"
              style={campo}
              placeholder="Token da segunda instancia na UAZAPI"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--text-secondary)' }}>
              URL da API (deixe vazio se for o mesmo servidor do Numero 1)
            </label>
            <input
              type="url"
              value={form.apiUrl}
              onChange={(e) => setForm({ ...form, apiUrl: e.target.value })}
              className="w-full px-4 py-3 rounded-lg text-sm"
              style={campo}
              placeholder="Mesmo servidor do Numero 1"
            />
          </div>

          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.ativo}
              onChange={(e) => setForm({ ...form, ativo: e.target.checked })}
              className="w-4 h-4"
            />
            <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              Numero 2 ativo (desligado = tudo sai pelo Numero 1)
            </span>
          </label>

          <div className="p-4 rounded-lg" style={{ backgroundColor: 'var(--bg-primary)', border: '1px solid var(--border)' }}>
            <p className="text-sm font-medium mb-2" style={{ color: 'var(--text-primary)' }}>
              Webhook desta instancia (configure na UAZAPI)
            </p>
            <div className="flex items-center gap-2">
              <code className="text-xs break-all flex-1 p-2 rounded" style={{ backgroundColor: 'var(--bg-secondary)', color: 'var(--text-muted)' }}>
                {urlWebhook}
              </code>
              <button onClick={copiarWebhook} className="btn-secondary flex items-center gap-1" style={{ padding: '6px 10px', fontSize: '12px' }}>
                <Copy size={14} /> Copiar
              </button>
            </div>
          </div>

          {conectado !== null && (
            <div
              className="flex items-center gap-3 p-4 rounded-lg"
              style={{
                backgroundColor: conectado ? 'rgba(34, 197, 94, 0.1)' : 'rgba(239, 68, 68, 0.08)',
                border: `1px solid ${conectado ? 'rgba(34, 197, 94, 0.25)' : 'rgba(239, 68, 68, 0.2)'}`,
              }}
            >
              {conectado ? (
                <CheckCircle size={20} style={{ color: 'var(--success)' }} />
              ) : (
                <AlertCircle size={20} style={{ color: 'var(--error)' }} />
              )}
              <span className="text-sm font-medium" style={{ color: conectado ? 'var(--success)' : 'var(--error)' }}>
                Numero 2 {conectado ? 'conectado' : 'desconectado'}
              </span>
            </div>
          )}

          <div className="flex gap-3">
            <button onClick={salvar} disabled={salvando} className="btn-secondary flex items-center gap-2">
              {salvando ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
              Salvar
            </button>
            <button onClick={verificar} disabled={verificando || !form.apiToken.trim()} className="btn-primary flex items-center gap-2">
              {verificando ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle size={16} />}
              Verificar Conexao
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
