const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

process.env.SMTP_HOST = 'smtp.exemplo.com';
process.env.SMTP_FROM = 'financeiro@exemplo.com';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nfse-alerta-'));
fs.mkdirSync(path.join(TMP, 'debug'));

const scenario = { settings: null, invoice: null, events: [], sent: [], sendResult: null };

const fakeDb = {
  getSettings: () => scenario.settings,
  getInvoice: () => scenario.invoice,
  updateInvoice: (id, patch) => Object.assign(scenario.invoice, patch),
  addInvoiceEvent: (id, type, message, details) => scenario.events.push({ type, message, details, at: scenario.now || new Date().toISOString() }),
  // Mesma forma do banco: mais recente primeiro, detalhes em JSON.
  listInvoiceEvents: () => [...scenario.events].reverse().map((e) => ({
    type: e.type, message: e.message, details_json: e.details ? JSON.stringify(e.details) : null, created_at: e.at
  })),
  DATA_DIR: TMP
};
const fakeMailer = {
  mailProvider: () => 'smtp',
  senderAddress: () => process.env.SMTP_FROM,
  verifyMailer: async () => ({ ok: true, provider: 'smtp' }),
  sendMail: async (message) => {
    scenario.sent.push(message);
    return scenario.sendResult(message, scenario.sent.length - 1);
  }
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === './mailer') return fakeMailer;
  if (request === './db') return fakeDb;
  return originalLoad.call(this, request, ...rest);
};
const { sendInvoiceEmail, sendFailureAlert } = require('../src/email');
Module._load = originalLoad;

function setup(emailSettings = {}) {
  scenario.settings = {
    scheduler: { timezone: 'America/Sao_Paulo' },
    email: {
      enabled: true, requirePdf: false, attachXml: true,
      subject: 'NFS-e {MES}/{ANO}', body: 'Segue a nota.',
      notifyOnSent: true, notifyMode: 'separate', notifyTo: 'chefe@empresa.com', notifyAttach: false,
      notifySubject: 'NFS-e {NUMERO} enviada para {CLIENTE}',
      notifyBody: 'Enviada para {CLIENTE} ({EMAIL}) em {DATA}.',
      ...emailSettings
    }
  };
  scenario.invoice = {
    id: 1, competence: '2026-08', status: 'ISSUED', email_enabled: 1, email_attempts: 0,
    client_name: 'ACME', client_document: '00000000000191', client_email: 'cliente@acme.com',
    nfse_number: '123', access_key: 'CHAVE', value_cents: 50000, pdf_path: null, xml_path: null
  };
  scenario.events = [];
  scenario.sent = [];
  scenario.now = undefined;
  scenario.sendResult = () => ({ messageId: 'ok', rejected: [] });
}

test('aviso separado sai depois do e-mail do cliente', async () => {
  setup();
  const result = await sendInvoiceEmail(1);
  assert.equal(scenario.sent.length, 2);
  assert.equal(scenario.sent[0].to, 'cliente@acme.com');
  assert.equal(scenario.sent[0].bcc, undefined);
  assert.equal(scenario.sent[1].to, 'chefe@empresa.com');
  assert.equal(scenario.sent[1].subject, 'NFS-e 123 enviada para ACME');
  assert.match(scenario.sent[1].text, /Enviada para ACME \(cliente@acme\.com\) em \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}\./);
  assert.equal(scenario.invoice.status, 'SENT');
  assert.equal(result.notice.ok, true);
  assert.deepEqual(scenario.events.map((e) => e.type), ['EMAIL_SENT', 'NOTIFY_SENT']);
});

test('modo cópia oculta manda um único e-mail com BCC', async () => {
  setup({ notifyMode: 'bcc', notifyTo: 'chefe@empresa.com, socio@empresa.com' });
  await sendInvoiceEmail(1);
  assert.equal(scenario.sent.length, 1);
  assert.equal(scenario.sent[0].bcc, 'chefe@empresa.com, socio@empresa.com');
  assert.equal(scenario.invoice.status, 'SENT');
  assert.deepEqual(scenario.events.map((e) => e.type), ['EMAIL_SENT', 'NOTIFY_SENT']);
});

test('sem destinatário configurado o aviso usa SMTP_FROM', async () => {
  setup({ notifyTo: '' });
  await sendInvoiceEmail(1);
  assert.equal(scenario.sent[1].to, 'financeiro@exemplo.com');
});

test('falha no aviso não desfaz o envio ao cliente', async () => {
  setup();
  scenario.sendResult = (message, index) => {
    if (index === 1) throw new Error('caixa do aviso indisponível');
    return { messageId: 'ok', rejected: [] };
  };
  const result = await sendInvoiceEmail(1);
  assert.equal(result.ok, true);
  assert.equal(result.notice.ok, false);
  assert.equal(scenario.invoice.status, 'SENT');
  assert.match(scenario.invoice.last_error, /aviso não saiu/);
  assert.deepEqual(scenario.events.map((e) => e.type), ['EMAIL_SENT', 'NOTIFY_ERROR']);
});

test('destinatário rejeitado pelo SMTP vira erro de e-mail', async () => {
  setup();
  scenario.sendResult = () => ({ messageId: 'ok', rejected: ['cliente@acme.com'] });
  await assert.rejects(() => sendInvoiceEmail(1), /rejeitou o destinatário/);
  assert.notEqual(scenario.invoice.status, 'SENT');
  assert.equal(scenario.events.length, 0);
});

test('aviso desligado não gera e-mail extra', async () => {
  setup({ notifyOnSent: false });
  await sendInvoiceEmail(1);
  assert.equal(scenario.sent.length, 1);
  assert.deepEqual(scenario.events.map((e) => e.type), ['EMAIL_SENT']);
});

test('falha de emissão avisa uma vez e não repete o mesmo erro no mesmo dia', async () => {
  setup();
  scenario.invoice.automation_name = 'ACME mensal';
  const erro = 'Etapa Pessoas: Campo obrigatório (o que estava na tela: /api/debug/erro-automacao-1-1.png)';
  const primeiro = await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: erro });
  assert.equal(primeiro.ok, true);
  assert.equal(scenario.sent.length, 1);
  assert.equal(scenario.sent[0].to, 'chefe@empresa.com');
  assert.equal(scenario.sent[0].subject, '[NFS-e] ACME 08/2026: não foi emitida');
  assert.match(scenario.sent[0].text, /ANTES do clique final/);
  assert.match(scenario.sent[0].text, /Campo obrigatório/);
  // Print inexistente não vira anexo quebrado.
  assert.deepEqual(scenario.sent[0].attachments, []);

  // O worker tenta de novo no ciclo seguinte: mesmo erro, sem novo e-mail.
  const repetido = await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: erro });
  assert.equal(repetido.skipped, 'repeated');
  assert.equal(scenario.sent.length, 1);

  // Erro diferente avisa na hora.
  await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: 'Etapa Serviço: Campo obrigatório' });
  assert.equal(scenario.sent.length, 2);
});

test('mesmo erro volta a avisar depois de 24 horas', async () => {
  setup();
  scenario.now = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: 'x' });
  scenario.now = undefined;
  await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: 'x' });
  assert.equal(scenario.sent.length, 2);
});

test('resultado incerto avisa para conferir no portal', async () => {
  setup();
  await sendFailureAlert(1, { status: 'REVIEW_REQUIRED', message: 'O portal permaneceu na tela final' });
  assert.match(scenario.sent[0].subject, /pode ter sido emitida/);
  assert.match(scenario.sent[0].text, /reemissão automática foi bloqueada/);
});

test('alerta desligado não manda nada, e falha do alerta não lança', async () => {
  setup({ alertOnError: false });
  assert.equal((await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: 'x' })).skipped, 'disabled');
  assert.equal(scenario.sent.length, 0);

  setup();
  scenario.sendResult = () => { throw new Error('Brevo fora do ar'); };
  const r = await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: 'x' });
  assert.equal(r.ok, false);
  assert.equal(scenario.events.at(-1).type, 'ALERT_ERROR');
});

test('com print e endereço do painel, o alerta mostra a imagem no corpo e anexa o original', async () => {
  setup();
  scenario.settings.panel = { publicUrl: 'https://painel.exemplo.com' };
  fs.writeFileSync(path.join(TMP, 'debug', 'erro-automacao-1-99.png'), 'png');
  const erro = 'Etapa Pessoas: preencher o CPF/CNPJ do tomador (#Tomador_Inscricao) — o campo estava desabilitado (o que estava na tela: /api/debug/erro-automacao-1-99.png)';
  await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: erro });
  const msg = scenario.sent[0];
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].filename, 'erro-automacao-1-99.png');
  const src = msg.html.match(/<img src="([^"]+)"/)?.[1].replace(/&amp;/g, '&');
  assert.match(src, /^https:\/\/painel\.exemplo\.com\/alerta\/erro-automacao-1-99\.png\?e=\d+&s=/);
  // O caminho interno do painel some do texto; o resumo do erro fica.
  assert.doesNotMatch(msg.html, /\/api\/debug\//);
  assert.match(msg.html, /o campo estava desabilitado/);
  assert.match(msg.text, /Onde o robô parou:\npreencher|Etapa Pessoas: preencher/);

  const session = require('../src/session');
  const url = new URL(src);
  assert.equal(session.verifyResource('erro-automacao-1-99.png', url.searchParams.get('e'), url.searchParams.get('s')), true);
  assert.equal(session.verifyResource('erro-automacao-1-98.png', url.searchParams.get('e'), url.searchParams.get('s')), false);
});

test('sem endereço do painel, o alerta segue só com o anexo', async () => {
  setup();
  fs.writeFileSync(path.join(TMP, 'debug', 'erro-automacao-1-100.png'), 'png');
  await sendFailureAlert(1, { status: 'ERROR_BEFORE_SUBMIT', message: 'x (o que estava na tela: /api/debug/erro-automacao-1-100.png)' });
  assert.doesNotMatch(scenario.sent[0].html, /<img/);
  assert.equal(scenario.sent[0].attachments.length, 1);
});
