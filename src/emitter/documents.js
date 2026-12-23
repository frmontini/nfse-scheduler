const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('../db');
const { baseUrl } = require('./auth');
const { safeFilename, competenceParts, MONTHS_PT, nfseNumberFromKey } = require('../utils');
const { dadosDanfse, camposFaltando } = require('../danfse-parse');
const { renderDanfseHtml } = require('../danfse');

function extractAccessKey(text) {
  const clean = String(text || '').replace(/[.\s-]/g, ' ');
  return clean.match(/\b\d{7}[0-9A-Z]{43}\b/)?.[0] || null;
}

// A chave tem sempre 50 posições e, desde o portal v1.8, letras no final
// (…700009J1C9). Aceitar um pedaço dela grava uma chave que não abre nota.
function accessKeyFromHref(href) {
  return String(href || '').match(/Visualizar\/Index\/(\d{7}[0-9A-Z]{43})(?![0-9A-Z])/i)?.[1] || null;
}

function extractNfseNumber(text) {
  const source = String(text || '');
  const patterns = [
    /NFS-?e\s*(?:n[º°o.]?|n[uú]mero)?\s*[:#-]?\s*(\d{1,20})/i,
    /N[uú]mero\s+da\s+NFS-?e\s*[:#-]?\s*(\d{1,20})/i
  ];
  for (const p of patterns) {
    const m = source.match(p);
    if (m) return m[1];
  }
  return null;
}

async function discoverMetadata(page) {
  const body = await page.locator('body').innerText().catch(() => '');
  const hrefs = await page.locator('a[href]').evaluateAll((els) => els.map((e) => e.href)).catch(() => []);
  const fromHref = hrefs.map(accessKeyFromHref).find(Boolean);
  const accessKey = fromHref || extractAccessKey(body);
  return {
    accessKey,
    // O texto da tela nem sempre traz o número; a chave sempre traz.
    nfseNumber: nfseNumberFromKey(accessKey) || extractNfseNumber(body),
    issueUrl: page.url(),
    bodyText: body
  };
}

// Notas gravadas com a chave cortada: acha a chave inteira na lista de emitidas
// (últimos 30 dias). Só aceita se exatamente uma nota começar com o pedaço salvo.
async function completeAccessKey(page, accessKey) {
  const salva = String(accessKey || '');
  if (salva.length >= 50) return salva;
  if (salva.length < 40) throw new Error('A chave gravada está incompleta; confira a nota no portal.');
  await page.goto(`${baseUrl()}/EmissorNacional/Notas/Emitidas`, { waitUntil: 'networkidle', timeout: 30000 });
  const hrefs = await page.locator('a[href*="Visualizar/Index/"]').evaluateAll((els) => els.map((e) => e.href));
  const achadas = matchingKeys(hrefs, salva);
  if (achadas.length !== 1) throw new Error('A chave gravada está incompleta e a nota não foi localizada na lista de emitidas do portal.');
  return achadas[0];
}

function matchingKeys(hrefs, prefixo) {
  return [...new Set(hrefs.map(accessKeyFromHref).filter((k) => k && k.startsWith(prefixo)))];
}

async function requestAndSave(context, url, filePath, expected = null) {
  const response = await context.request.get(url, { timeout: 30000, failOnStatusCode: false });
  if (!response.ok()) return false;
  const body = await response.body();
  const type = (response.headers()['content-type'] || '').toLowerCase();
  if (expected === 'xml' && !(type.includes('xml') || body.toString('utf8', 0, Math.min(body.length, 200)).includes('<?xml'))) return false;
  fs.writeFileSync(filePath, body);
  return true;
}

async function archiveDocuments({ page, context, invoice, accessKey }) {
  const dir = path.join(DATA_DIR, 'files', invoice.competence, `invoice-${invoice.id}`);
  fs.mkdirSync(dir, { recursive: true });
  const result = { xmlPath: null, pdfPath: null, warnings: [], notes: [] };

  if (!accessKey) {
    result.warnings.push('Chave da NFS-e não identificada na tela pós-emissão; documentos não foram arquivados automaticamente.');
    return result;
  }

  const viewUrl = `${baseUrl()}/EmissorNacional/Notas/Visualizar/Index/${accessKey}`;
  await page.goto(viewUrl, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});

  const links = await page.locator('a[href]').evaluateAll((els) => els.map((e) => ({
    href: e.href,
    text: (e.textContent || '').trim()
  }))).catch(() => []);

  const xmlLink = links.find((x) => /Download\/NFSe/i.test(x.href) || /xml/i.test(`${x.text} ${x.href}`));
  const xmlPath = path.join(dir, `${safeFilename(accessKey)}.xml`);
  if (xmlLink) {
    if (await requestAndSave(context, xmlLink.href, xmlPath, 'xml').catch(() => false)) result.xmlPath = xmlPath;
    else result.notes.push('O XML oficial exige CAPTCHA no portal; use o botão "Portal" no histórico para baixá-lo quando precisar.');
  } else {
    result.notes.push('O portal não exibiu link de XML na visualização autenticada.');
  }

  // O DANFSe oficial fica atrás de hCaptcha no portal. Desde a NT 008/2026 quem
  // emite gera o documento auxiliar por conta própria: montamos com os dados da
  // própria visualização, que abre normalmente pela sessão autenticada.
  const pdfPath = path.join(dir, `${safeFilename(accessKey)}-danfse.pdf`);
  try {
    const dados = dadosDanfse(await page.content());
    // Portal fora do ar, chave errada ou tela nova: sem os campos da nota o
    // documento sairia em branco, com R$ 0,00, e iria para o cliente assim.
    const faltando = camposFaltando(dados);
    if (faltando.length) {
      throw new Error(`a página da nota no portal não trouxe ${faltando.join(', ')}; nenhum PDF foi gerado.`);
    }
    dados.numero = invoice.nfse_number || nfseNumberFromKey(accessKey) || dados.numero || '';
    dados.competencia = competenciaExtenso(invoice.competence);
    // Os valores vêm da nota no portal, não do que registramos aqui: se o
    // portal arredondou ou ajustou algo, o documento tem que refletir a nota.
    const servico = numeroBr(dados.issqn?.valorServico);
    if (dados.valorLiquido) {
      // Portal v1.8 já informa o líquido da nota.
    } else if (servico !== null) {
      const abatimentos = numeroBr(dados.issqn?.descontoIncondicionado) + numeroBr(dados.issqn?.deducoes);
      dados.valorLiquido = paraMoedaBr(servico - abatimentos);
    } else {
      dados.valorLiquido = moeda(liquido(invoice));
    }
    dados.descontoCondicionado = moeda(invoice.discount_cond_cents);
    if (!dados.chave) dados.chave = accessKey;

    const html = await renderDanfseHtml(dados);
    await page.setContent(html, { waitUntil: 'load' });
    await page.pdf({ path: pdfPath, format: 'A4', printBackground: true, preferCSSPageSize: true });
    result.pdfPath = pdfPath;
    result.danfseGerado = true;
  } catch (err) {
    result.warnings.push(`Falha ao gerar o DANFSe local: ${err.message}`);
  }

  return result;
}

// "1.234,56" -> 1234.56
function numeroBr(texto) {
  const limpo = String(texto ?? '').replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.');
  const n = Number(limpo);
  return Number.isFinite(n) ? n : (texto === undefined || texto === null || texto === '' ? 0 : null);
}

function paraMoedaBr(valor) {
  return Number(valor || 0).toFixed(2).replace('.', ',');
}

function moeda(cents) {
  return (Number(cents || 0) / 100).toFixed(2).replace('.', ',');
}

function liquido(invoice) {
  return Number(invoice.value_cents || 0) - Number(invoice.discount_incond_cents || 0) - Number(invoice.discount_cond_cents || 0);
}

function competenciaExtenso(competence) {
  try {
    const { year, month } = competenceParts(competence);
    return `${MONTHS_PT[month - 1]}/${year}`;
  } catch {
    return String(competence || '');
  }
}

module.exports = { extractAccessKey, accessKeyFromHref, matchingKeys, completeAccessKey, extractNfseNumber, discoverMetadata, archiveDocuments };
