const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, getSettings, getInvoice, updateInvoice, addInvoiceEvent, listInvoiceEvents } = require('./db');
const { renderTemplate, parseEmailList, formatDateTimePtBr, formatBrlFromCents, competenceParts } = require('./utils');
const { sendMail, verifyMailer, senderAddress, mailProvider, sendTestEmail } = require('./mailer');

async function testMailer() {
  return verifyMailer();
}

function noticeMode(settings) {
  if (!settings.email.notifyOnSent) return 'off';
  const mode = String(settings.email.notifyMode || 'separate');
  return ['separate', 'bcc', 'both'].includes(mode) ? mode : 'separate';
}

function noticeRecipients(settings) {
  const configured = parseEmailList(settings.email.notifyTo);
  if (configured.length) return configured;
  try {
    return [senderAddress()];
  } catch {
    return [];
  }
}

async function sendSentNotice(settings, tplData, attachments) {
  const recipients = noticeRecipients(settings);
  if (!recipients.length) throw new Error('Nenhum destinatário de aviso configurado; preencha “Avisar quem” ou MAIL_FROM.');
  const info = await sendMail({
    from: senderAddress(),
    to: recipients.join(', '),
    subject: renderTemplate(settings.email.notifySubject, tplData),
    text: renderTemplate(settings.email.notifyBody, tplData),
    attachments: settings.email.notifyAttach ? attachments : []
  });
  return { recipients, messageId: info.messageId };
}

// Última conferência antes de o e-mail sair: nota zerada ou com a chave
// incompleta é erro, não documento.
function dadosInvalidos(invoice) {
  const faltando = [];
  if (!/^[0-9A-Z]{50}$/i.test(invoice.access_key || '')) faltando.push('chave de acesso completa');
  if (!(Number(invoice.nfse_number) > 0)) faltando.push('número da NFS-e');
  if (!(Number(invoice.value_cents) > 0)) faltando.push('valor maior que zero');
  return faltando;
}

function textoErrata(invoice, tplData) {
  return [
    'Olá,',
    renderTemplate('O e-mail anterior com a NFS-e referente a {MES}/{ANO} foi enviado com o PDF em branco, com valor R$ 0,00, por uma falha no nosso sistema.', tplData),
    `Segue em anexo o documento correto da NFS-e nº ${invoice.nfse_number}. Por favor, desconsidere o anexo anterior.`,
    'A nota fiscal é a mesma e está válida: não houve nova emissão nem cobrança adicional.',
    'Pedimos desculpas pelo transtorno.',
    'Atenciosamente.'
  ].join('\n\n');
}

async function sendInvoiceEmail(invoiceId, { errata = false } = {}) {
  const invoice = getInvoice(invoiceId);
  if (!invoice) throw new Error('Nota não encontrada.');
  const settings = getSettings();
  if (!settings.email.enabled || !invoice.email_enabled) return { skipped: true, reason: 'Envio de e-mail desabilitado.' };
  if (!invoice.client_email) throw new Error('Cliente não possui e-mail cadastrado.');
  if (settings.email.requirePdf && (!invoice.pdf_path || !fs.existsSync(invoice.pdf_path))) {
    throw new Error('PDF/DANFSe ainda não está disponível; e-mail não enviado.');
  }

  const faltando = dadosInvalidos(invoice);
  if (faltando.length) throw new Error(`E-mail não enviado: a nota está sem ${faltando.join(', ')}.`);
  if (errata && !(invoice.pdf_path && fs.existsSync(invoice.pdf_path))) {
    throw new Error('Errata não enviada: gere o DANFSe correto antes.');
  }

  const sentAt = new Date();
  const tplData = {
    competence: invoice.competence,
    clientName: invoice.client_name,
    clientDocument: invoice.client_document,
    clientEmail: invoice.client_email,
    nfseNumber: invoice.nfse_number,
    accessKey: invoice.access_key,
    valueCents: invoice.value_cents,
    sentAtLabel: formatDateTimePtBr(sentAt)
  };
  const attachments = [];
  if (invoice.pdf_path && fs.existsSync(invoice.pdf_path)) attachments.push({ filename: 'DANFSe.pdf', path: invoice.pdf_path });
  if (settings.email.attachXml && invoice.xml_path && fs.existsSync(invoice.xml_path)) attachments.push({ filename: 'NFS-e.xml', path: invoice.xml_path });

  const from = senderAddress();
  const mode = noticeMode(settings);
  const bcc = mode === 'bcc' || mode === 'both' ? noticeRecipients(settings) : [];

  updateInvoice(invoiceId, { email_attempts: Number(invoice.email_attempts || 0) + 1 });
  const info = await sendMail({
    from,
    to: invoice.client_email,
    bcc: bcc.length ? bcc.join(', ') : undefined,
    subject: `${errata ? 'Errata - ' : ''}${renderTemplate(settings.email.subject, tplData)}`,
    text: errata ? textoErrata(invoice, tplData) : renderTemplate(settings.email.body, tplData),
    attachments
  });

  const rejected = (info.rejected || []).map((entry) => String(entry?.address || entry).toLowerCase());
  if (rejected.includes(String(invoice.client_email).toLowerCase())) {
    throw new Error(`O servidor SMTP rejeitou o destinatário ${invoice.client_email}.`);
  }

  updateInvoice(invoiceId, { status: 'SENT', email_sent_at: sentAt.toISOString(), last_error: null });
  addInvoiceEvent(invoiceId, 'EMAIL_SENT', `${errata ? 'Errata da NFS-e' : 'NFS-e'} enviada para ${invoice.client_email}.`, { provider: mailProvider(), messageId: info.messageId, bcc, rejected });

  const notice = { mode, ok: false };
  if (mode === 'bcc' || mode === 'both') {
    if (!bcc.length) {
      noticeFailed(invoiceId, notice, 'Cópia oculta não enviada: nenhum destinatário de aviso configurado.');
    } else {
      const bccRejected = bcc.filter((address) => rejected.includes(address.toLowerCase()));
      if (bccRejected.length) {
        noticeFailed(invoiceId, notice, `Cópia oculta rejeitada pelo servidor SMTP para: ${bccRejected.join(', ')}.`);
      } else {
        addInvoiceEvent(invoiceId, 'NOTIFY_SENT', `Cópia oculta do e-mail do cliente enviada para ${bcc.join(', ')}.`);
        notice.ok = true;
        notice.bcc = bcc;
      }
    }
  }
  if (mode === 'separate' || mode === 'both') {
    try {
      const sent = await sendSentNotice(settings, tplData, attachments);
      addInvoiceEvent(invoiceId, 'NOTIFY_SENT', `Aviso de envio entregue a ${sent.recipients.join(', ')}.`, { messageId: sent.messageId });
      notice.ok = true;
      notice.recipients = sent.recipients;
    } catch (err) {
      noticeFailed(invoiceId, notice, `NFS-e enviada ao cliente, mas o aviso não saiu: ${err.message}`);
    }
  }

  return { ok: true, messageId: info.messageId, notice };
}

function noticeFailed(invoiceId, notice, message) {
  notice.error = message;
  addInvoiceEvent(invoiceId, 'NOTIFY_ERROR', message);
  updateInvoice(invoiceId, { last_error: message });
}

// ---------------------------------------------------------------------------
// Alerta de falha. Sem ele, uma mudança no portal só aparece quando alguém
// abre o painel — ou quando o cliente reclama que a nota não chegou.

const ALERT_REPEAT_MS = 24 * 60 * 60 * 1000;

const FAILURE_TEXT = {
  ERROR_BEFORE_SUBMIT: {
    title: 'não foi emitida',
    detail: 'O robô parou ANTES do clique final: nada foi enviado ao portal, então tentar de novo é seguro. Ele tenta sozinho no próximo ciclo. Se o mesmo erro se repetir, o mais provável é que o portal tenha mudado algum campo.'
  },
  REVIEW_REQUIRED: {
    title: 'pode ter sido emitida — confira no portal',
    detail: 'O clique de emissão foi dado, mas o resultado não foi confirmado. A nota PODE existir no portal. A reemissão automática foi bloqueada para não duplicar: confira em Notas emitidas antes de qualquer outra ação.'
  },
  DOCUMENT_ERROR: {
    title: 'foi emitida, mas o DANFSe/XML não foi baixado',
    detail: 'A NFS-e existe no portal, mas o PDF não foi arquivado e o cliente ainda não recebeu. O robô tenta baixar de novo nos próximos ciclos.'
  },
  EMAIL_ERROR: {
    title: 'foi emitida, mas o e-mail ao cliente falhou',
    detail: 'A NFS-e existe no portal e está arquivada, mas o envio ao cliente não saiu. O robô tenta reenviar nos próximos ciclos.'
  }
};

// O emissor cita o print do erro como "(o que estava na tela: /api/debug/x.png)".
function evidenceAttachment(message) {
  const name = String(message || '').match(/\/api\/debug\/([\w.-]+\.png)/)?.[1];
  if (!name) return [];
  try {
    const file = path.join(DATA_DIR, 'debug', name);
    return fs.existsSync(file) ? [{ filename: name, path: file }] : [];
  } catch {
    return [];
  }
}

function alertEnabled(settings) {
  return settings.email?.alertOnError !== false;
}

function recentlyAlerted(invoiceId, message, now = Date.now()) {
  const last = (listInvoiceEvents(invoiceId) || []).find((e) => e.type === 'ALERT_SENT');
  if (!last) return false;
  let details = {};
  try { details = JSON.parse(last.details_json || '{}'); } catch {}
  return details.message === message && now - Date.parse(last.created_at) < ALERT_REPEAT_MS;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Separa o "(o que estava na tela: /api/debug/x.png)" do texto do erro: no
// e-mail ele vira a imagem, não um caminho que só abre logado no painel.
function splitEvidence(error) {
  const text = String(error || '');
  return text.replace(/\s*\(o que estava na tela: \/api\/debug\/[\w.-]+\.png\)\s*$/, '').trim();
}

function failureMessage({ status, invoice, error, hasEvidence, test = false }) {
  const text = FAILURE_TEXT[status] || { title: 'teve um problema', detail: '' };
  let competencia = invoice.competence;
  try {
    const { year, month } = competenceParts(invoice.competence);
    competencia = `${String(month).padStart(2, '0')}/${year}`;
  } catch {}
  const cliente = invoice.client_name || 'cliente';
  const erro = splitEvidence(error);
  const dados = [
    ['Automação', invoice.automation_name || invoice.automation_id || '—'],
    ['Cliente', `${cliente}${invoice.client_document ? ` (${invoice.client_document})` : ''}`],
    ['Valor', invoice.value_cents != null ? formatBrlFromCents(invoice.value_cents) : '—'],
    ['Situação no painel', status],
    ['Quando', formatDateTimePtBr(new Date())]
  ];
  const aviso = test ? 'TESTE — este é um exemplo do alerta de falha; nenhuma nota teve problema. Pode ignorar.' : '';
  const rodape = 'Mensagem automática do NFS-e Auto Panel. O mesmo erro nesta nota só é avisado de novo depois de 24 horas.';
  const body = [
    aviso ? `${aviso}\n` : '',
    `A NFS-e de ${competencia} para ${cliente} ${text.title}.`,
    '',
    text.detail,
    '',
    ...dados.map(([k, v]) => `${k}: ${v}`),
    '',
    'Onde o robô parou:',
    erro,
    hasEvidence ? '\nO print da tela no momento do erro vai em anexo.' : '',
    '',
    rodape
  ].join('\n').replace(/^\n/, '');

  const html = `<!doctype html><html><body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;color:#1f2937;background:#f6f7f9">
<div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:20px">
${aviso ? `<p style="margin:0 0 12px;padding:8px 12px;background:#eef2ff;border-radius:6px;font-size:13px">${escapeHtml(aviso)}</p>` : ''}
<h2 style="margin:0 0 8px;font-size:18px;color:#b42318">A NFS-e de ${escapeHtml(competencia)} para ${escapeHtml(cliente)} ${escapeHtml(text.title)}.</h2>
<p style="margin:0 0 16px;font-size:14px;line-height:1.5">${escapeHtml(text.detail)}</p>
<table style="border-collapse:collapse;font-size:14px;margin-bottom:16px">${dados.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#6b7280">${escapeHtml(k)}</td><td style="padding:2px 0">${escapeHtml(v)}</td></tr>`).join('')}</table>
<p style="margin:0 0 4px;font-size:13px;color:#6b7280">Onde o robô parou</p>
<p style="margin:0 0 16px;padding:10px 12px;background:#fef3f2;border-left:3px solid #b42318;font-family:Consolas,Menlo,monospace;font-size:13px;white-space:pre-wrap">${escapeHtml(erro)}</p>
${hasEvidence ? '<p style="margin:0 0 16px;font-size:13px;color:#6b7280">O print da tela no momento do erro vai em anexo.</p>\n' : ''}<p style="margin:16px 0 0;font-size:12px;color:#9ca3af">${escapeHtml(rodape)}</p>
</div></body></html>`;

  return {
    subject: `${test ? '[TESTE] ' : ''}[NFS-e] ${cliente} ${competencia}: ${text.title}`,
    text: body,
    html
  };
}

// Botão "Testar alerta de falha": mesmo formato do alerta real, para os
// mesmos destinatários, sem depender de uma nota quebrar.
// O print mais recente de erro (ou, na falta, de prévia) serve de exemplo.
function latestDebugImage() {
  try {
    const dir = path.join(DATA_DIR, 'debug');
    const files = fs.readdirSync(dir).filter((f) => /^(erro|preview)-[\w.-]+\.png$/.test(f));
    files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
    const erro = files.find((f) => f.startsWith('erro-')) || files[0];
    return erro ? [{ filename: erro, path: path.join(dir, erro) }] : [];
  } catch {
    return [];
  }
}

async function sendTestAlert() {
  const settings = getSettings();
  const recipients = noticeRecipients(settings);
  if (!recipients.length) throw new Error('Nenhum destinatário de aviso configurado; preencha “Avisar quem” ou MAIL_FROM.');
  const now = new Date();
  const competence = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const invoice = { competence, client_name: 'Cliente Exemplo', automation_name: 'Automação de exemplo', value_cents: 29700 };
  const attachments = latestDebugImage();
  await sendMail({
    from: senderAddress(),
    to: recipients.join(', '),
    ...failureMessage({
      status: 'ERROR_BEFORE_SUBMIT',
      invoice,
      error: 'Etapa Pessoas: preencher o CPF/CNPJ do tomador (#Tomador_Inscricao) — o campo estava desabilitado — desistiu após 30 s',
      hasEvidence: attachments.length > 0,
      test: true
    }),
    attachments
  });
  return { ok: true, recipients, enabled: alertEnabled(settings), screenshot: attachments.length > 0 };
}

// Nunca lança: um alerta que falha não pode derrubar o ciclo que o chamou.
async function sendFailureAlert(invoiceId, { status, message }) {
  try {
    const settings = getSettings();
    if (!alertEnabled(settings)) return { skipped: 'disabled' };
    const invoice = getInvoice(invoiceId);
    if (!invoice) return { skipped: 'no_invoice' };
    const error = String(message || invoice.last_error || 'Erro sem mensagem.');
    if (recentlyAlerted(invoiceId, error)) return { skipped: 'repeated' };
    const recipients = noticeRecipients(settings);
    if (!recipients.length) throw new Error('Nenhum destinatário de aviso configurado; preencha “Avisar quem” ou MAIL_FROM.');

    const attachments = evidenceAttachment(error);
    const info = await sendMail({
      from: senderAddress(),
      to: recipients.join(', '),
      ...failureMessage({ status, invoice, error, hasEvidence: attachments.length > 0 }),
      attachments
    });
    addInvoiceEvent(invoiceId, 'ALERT_SENT', `Alerta de falha enviado para ${recipients.join(', ')}.`, { message: error, status, messageId: info.messageId });
    return { ok: true, recipients };
  } catch (err) {
    try { addInvoiceEvent(invoiceId, 'ALERT_ERROR', `Alerta de falha não enviado: ${err.message}`); } catch {}
    return { ok: false, error: err.message };
  }
}

// Falha fora de uma nota (ex.: o ciclo do agendador quebrou). Sem nota onde
// registrar, a repetição é controlada em memória.
const systemAlerts = new Map();
async function sendSystemAlert(message) {
  try {
    const settings = getSettings();
    if (!alertEnabled(settings)) return { skipped: 'disabled' };
    const error = String(message || 'Erro sem mensagem.');
    const last = systemAlerts.get(error);
    if (last && Date.now() - last < ALERT_REPEAT_MS) return { skipped: 'repeated' };
    const recipients = noticeRecipients(settings);
    if (!recipients.length) return { skipped: 'no_recipients' };
    await sendMail({
      from: senderAddress(),
      to: recipients.join(', '),
      subject: '[NFS-e] O agendador encontrou um erro',
      text: `O ciclo automático de emissão falhou em ${formatDateTimePtBr(new Date())}.\n\nErro:\n${error}\n\nAbra o painel para conferir as notas pendentes.\n\nMensagem automática do NFS-e Auto Panel. O mesmo erro só é avisado de novo depois de 24 horas.`,
      attachments: evidenceAttachment(error)
    });
    systemAlerts.set(error, Date.now());
    return { ok: true, recipients };
  } catch (err) {
    console.error('[alerta]', err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = { testMailer, sendInvoiceEmail, sendTestEmail, sendFailureAlert, sendSystemAlert, sendTestAlert };
