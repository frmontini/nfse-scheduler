const MONTHS_PT = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'
];

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function moneyFromCents(cents) {
  return Number(cents || 0) / 100;
}

function formatPortalMoney(value) {
  return Number(value || 0).toFixed(2).replace('.', ',');
}

function formatBrlFromCents(cents) {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(moneyFromCents(cents));
}

// Fuso do container: vem do TZ no .env, sem cópia no banco.
function defaultTimezone() {
  return String(process.env.TZ || '').trim() || 'America/Sao_Paulo';
}

function zonedParts(date = new Date(), timeZone = defaultTimezone()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const out = {};
  for (const p of parts) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

function daysInMonth(year, month1to12) {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

function scheduledDay(year, month, configuredDay) {
  return Math.min(Number(configuredDay), daysInMonth(year, month));
}

// Mês de referência da nota: sempre o mês em que ela é gerada.
function competenceFor({ year, month }) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function competenceParts(competence) {
  const [year, month] = String(competence).split('-').map(Number);
  if (!year || !month || month < 1 || month > 12) throw new Error(`Competência inválida: ${competence}`);
  return { year, month };
}

// A Data de Competência do portal é sempre a data em que a nota é gerada.
function todayPtBr(timeZone = defaultTimezone(), date = new Date()) {
  const { year, month, day } = zonedParts(date, timeZone);
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
}

// Mesma data, em ISO (AAAA-MM-DD), para comparar com datas de vigência.
function todayIso(timeZone = defaultTimezone(), date = new Date()) {
  const { year, month, day } = zonedParts(date, timeZone);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// IBS/CBS na NFS-e é obrigatório para o Simples Nacional a partir de
// 01/01/2027. Antes disso a automação responde Não ao portal; dali em diante,
// preenche. simulate serve à prévia: testa o fluxo de 2027 sem esperar a data.
const IBS_CBS_INICIO = '2027-01-01';

function ibsCbsActive({ today, simulate = false }) {
  return Boolean(simulate) || String(today) >= IBS_CBS_INICIO;
}

// Erro do Playwright vem com "Call log" de dezenas de linhas e códigos de cor
// do terminal. Para o alerta, interessa: qual ação, em qual campo, e por quê.
const MOTIVO_PLAYWRIGHT = [
  [/element is not enabled/i, 'o campo estava desabilitado'],
  [/element is not visible|to be visible/i, 'o campo não estava visível'],
  [/element is not editable|to be .*editable/i, 'o campo não aceitava edição'],
  [/element is outside of the viewport/i, 'o campo estava fora da tela'],
  [/intercepts pointer events/i, 'outro elemento (ex.: um aviso ou modal) estava por cima'],
  [/resolved to 0 elements|waiting for (?:locator|getBy)/i, 'o campo não apareceu na página']
];

function summarizeAutomationError(message) {
  const clean = String(message || '').replace(/\u001b\[[0-9;]*m/g, '').replace(/\[[0-9;]*m/g, '');
  const [first, ...rest] = clean.split('\n');
  const log = rest.join('\n');
  if (!/Call log:/i.test(log)) return clean.trim();
  const acao = first.match(/^(\w+\.\w+):/)?.[1];
  const alvo = log.match(/waiting for ((?:locator|getBy\w+)\(.+?\))(?:\.first\(\))?\s*$/m)?.[1]
    ?.replace(/^locator\((['"])(.+)\1\)$/, '$2');
  // O motivo mais útil é o último que o Playwright registrou antes de desistir.
  const linhas = log.split('\n').reverse();
  let motivo = null;
  for (const linha of linhas) {
    const hit = MOTIVO_PLAYWRIGHT.find(([re]) => re.test(linha));
    if (hit) { motivo = hit[1]; break; }
  }
  const tempo = first.match(/Timeout (\d+)ms/)?.[1];
  const partes = [];
  const campo = alvo ? (CAMPO_PORTAL[alvo] ? `${CAMPO_PORTAL[alvo]} (${alvo})` : alvo) : '';
  partes.push(acao ? `${ACAO_PLAYWRIGHT[acao] || acao}${campo ? ` ${campo}` : ''}` : first.trim());
  if (motivo) partes.push(motivo);
  if (tempo) partes.push(`desistiu após ${Math.round(Number(tempo) / 1000)} s`);
  return partes.join(' — ');
}

// Nome que o portal mostra na tela para os campos que o robô preenche direto.
const CAMPO_PORTAL = {
  '#DataCompetencia': 'a Data de Competência',
  '#Tomador_Inscricao': 'o CPF/CNPJ do tomador',
  '#ServicoPrestado_Descricao': 'a Descrição do serviço',
  '#Valores_ValorServico': 'o Valor do serviço',
  '#btnProsseguir': 'o botão Emitir NFS-e'
};

const ACAO_PLAYWRIGHT = {
  'page.fill': 'preencher', 'locator.fill': 'preencher',
  'page.click': 'clicar em', 'locator.click': 'clicar em',
  'page.selectOption': 'escolher opção em', 'locator.selectOption': 'escolher opção em',
  'page.waitForSelector': 'esperar', 'locator.waitFor': 'esperar',
  'page.goto': 'abrir a página'
};

function formatDateTimePtBr(value = new Date(), timeZone = defaultTimezone()) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23'
  }).format(date).replace(',', '');
}

function parseEmailList(value) {
  return String(value || '')
    .split(/[,;\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.includes('@'));
}

function renderTemplate(text, data = {}) {
  const competence = data.competence ? competenceParts(data.competence) : null;
  const values = {
    CLIENTE: data.clientName || '',
    DOCUMENTO: data.clientDocument || '',
    NUMERO: data.nfseNumber || '',
    CHAVE: data.accessKey || '',
    VALOR: data.valueCents != null ? formatBrlFromCents(data.valueCents) : '',
    EMAIL: data.clientEmail || '',
    DATA: data.sentAtLabel || '',
    MES: competence ? MONTHS_PT[competence.month - 1] : '',
    MES_NUM: competence ? String(competence.month).padStart(2, '0') : '',
    ANO: competence ? String(competence.year) : ''
  };
  return String(text || '').replace(/\{([A-Z_]+)\}/g, (_, key) => values[key] ?? `{${key}}`);
}

// O select2 do portal busca via AJAX: é preciso digitar algo para o servidor
// devolver opções, e só então casar pelo nome exato. Quando o operador não
// informa um termo de busca, derivamos um do próprio nome: código de tributação
// entra pelo código ("01.01.01 - Análise..." -> "01.01.01") e município entra
// sem a UF ("Neves Paulista/SP" -> "Neves Paulista"), que é o que o portal indexa.
function searchTermFor(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const code = raw.match(/^(\d{2}(?:\.\d{2})+)/);
  if (code) return code[1];
  return raw.replace(/\s*[/-]\s*[A-Z]{2}$/, '').trim();
}

// Regra de formação da chave (TSIdNFSe, leiaute nacional):
// Cód.Mun.(7) + Amb.(1) + Tipo Insc.(1) + Inscrição(14) + Nº NFS-e(13) + AAMM(4) + Cód.Num.(9) + DV(1)
// O portal não mostra o número na visualização, mas ele está aqui.
function nfseNumberFromKey(chave) {
  // Desde o portal v1.8 (dez/2026) o código numérico e o DV podem ter letras.
  const d = String(chave || '').replace(/[^0-9a-z]/gi, '');
  if (d.length !== 50) return null;
  const numero = Number(d.slice(23, 36));
  return Number.isFinite(numero) && numero > 0 ? String(numero) : null;
}

function safeFilename(value) {
  return String(value || 'arquivo')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'arquivo';
}

module.exports = {
  MONTHS_PT,
  defaultTimezone,
  digits,
  moneyFromCents,
  formatPortalMoney,
  formatBrlFromCents,
  zonedParts,
  daysInMonth,
  scheduledDay,
  competenceFor,
  competenceParts,
  todayPtBr,
  todayIso,
  summarizeAutomationError,
  IBS_CBS_INICIO,
  ibsCbsActive,
  formatDateTimePtBr,
  parseEmailList,
  nfseNumberFromKey,
  renderTemplate,
  searchTermFor,
  safeFilename
};
