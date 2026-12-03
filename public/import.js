// fin — importação de lançamentos a partir de CSV
// O arquivo é lido e interpretado no navegador; o servidor recebe as linhas prontas.

let d; // dependências vindas do app.js

const FIELDS = [
  { key: 'date', label: 'Data', required: true, names: ['data', 'date', 'dt', 'data lancamento', 'data do lancamento', 'data da compra', 'data movimento', 'data mov'] },
  { key: 'description', label: 'Descrição', required: true, names: ['descricao', 'description', 'historico', 'lancamento', 'estabelecimento', 'titulo', 'title', 'memo', 'detalhes', 'nome'] },
  { key: 'amount', label: 'Valor', names: ['valor', 'amount', 'value', 'quantia', 'valor (r$)', 'valor r$', 'montante'] },
  { key: 'foreign', label: 'Valor na moeda (€ / US$)', names: ['valor na moeda', 'valor moeda', 'valor original', 'valor em euro', 'valor em euros', 'valor em dolar', 'valor em dolares', 'valor eur', 'valor usd', 'foreign amount', 'valor estrangeiro'] },
  { key: 'rate', label: 'Taxa de câmbio', names: ['taxa', 'cambio', 'taxa de cambio', 'taxa cambio', 'cotacao', 'fx', 'rate', 'fx rate'] },
  { key: 'credit', label: 'Valor de entrada', names: ['entrada', 'credito', 'credit', 'entradas', 'creditos'] },
  { key: 'debit', label: 'Valor de saída', names: ['saida', 'debito', 'debit', 'saidas', 'debitos'] },
  { key: 'type', label: 'Tipo (entrada/saída)', names: ['tipo', 'type', 'natureza', 'd/c', 'c/d', 'operacao'] },
  { key: 'currency', label: 'Moeda (R$ / € / US$)', names: ['moeda', 'currency', 'divisa', 'moeda original'] },
  { key: 'category', label: 'Categoria', names: ['categoria', 'category'] },
  { key: 'account', label: 'Conta / cartão', names: ['conta', 'account', 'cartao', 'card', 'banco'] },
  { key: 'invoice', label: 'Fatura (aaaa-mm)', names: ['fatura', 'invoice'] },
  { key: 'note', label: 'Observação', names: ['observacao', 'obs', 'nota', 'note', 'notes', 'observacoes'] },
];

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}/() $]/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

// ───────── leitura do arquivo ─────────
async function readText(file) {
  const buf = await file.arrayBuffer();
  let text = new TextDecoder('utf-8').decode(buf);
  // arquivos de banco brasileiros costumam vir em Latin-1 / Windows-1252
  if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
  return text.replace(/^﻿/, '');
}

function detectDelimiter(text) {
  const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const count = (ch) => {
    let n = 0, q = false;
    for (const c of first) { if (c === '"') q = !q; else if (c === ch && !q) n++; }
    return n;
  };
  return [';', ',', '\t', '|'].map((ch) => [ch, count(ch)]).sort((a, b) => b[1] - a[1])[0][0];
}

export function parseCSV(text, delim = detectDelimiter(text)) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

// CSV separado por vírgula com valores do tipo "-21,4" sem aspas: a vírgula decimal parte o valor
// em duas colunas. Quando a linha tem colunas a mais que o cabeçalho, junta "-21" + "4" de volta.
export function mergeSplitDecimals(rows) {
  if (rows.length < 2) return rows;
  const width = rows[0].length;
  const intPart = /^\s*[-+]?(R\$\s?)?\d{1,3}(\.\d{3})*\s*$|^\s*[-+]?(R\$\s?)?\d+\s*$/;
  const decPart = /^\d{1,2}-?\s*$/;
  return rows.map((r, i) => {
    if (i === 0 || r.length <= width) return r;
    const out = [...r];
    let extra = out.length - width;
    for (let k = 0; k < out.length - 1 && extra > 0; k++) {
      if (intPart.test(out[k]) && decPart.test(out[k + 1])) {
        out.splice(k, 2, `${out[k].trim()},${out[k + 1].trim()}`);
        extra--;
      }
    }
    return out;
  });
}

// ───────── interpretação dos valores ─────────
export function parseDate(s) {
  s = String(s ?? '').trim();
  let y, m, dd;
  let r;
  if ((r = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) [, y, m, dd] = r;
  else if ((r = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) {
    [, dd, m, y] = r;
    if (y.length === 2) y = `20${y}`;
  } else return null;
  y = Number(y); m = Number(m); dd = Number(dd);
  const dt = new Date(Date.UTC(y, m - 1, dd));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== dd) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

// devolve centavos com sinal, ou NaN
export function parseAmount(s) {
  let t = String(s ?? '').trim();
  if (!t) return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  t = t.replace(/R\$|\s| /gi, '');
  if (t.endsWith('-')) { neg = true; t = t.slice(0, -1); }
  if (t.startsWith('-')) { neg = !neg; t = t.slice(1); }
  else if (t.startsWith('+')) t = t.slice(1);
  if (!/^[\d.,]+$/.test(t)) return NaN;
  const lastDot = t.lastIndexOf('.'), lastComma = t.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    t = lastComma > lastDot ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  } else if (lastComma >= 0) {
    t = (t.match(/,/g).length > 1) ? t.replace(/,/g, '') : t.replace(',', '.');
  } else if (lastDot >= 0) {
    const dots = t.match(/\./g).length;
    if (dots > 1 || /^\d{1,3}\.\d{3}$/.test(t)) t = t.replace(/\./g, '');   // 1.234 = mil
  }
  const n = Number(t);
  if (!Number.isFinite(n)) return NaN;
  const c = Math.round(n * 100);
  return neg ? -c : c;
}

function parseRateStr(s) {
  let t = String(s ?? '').trim().replace(/R\$|\s/gi, '');
  if (!t) return null;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

function parseCurrency(s) {
  const raw = String(s ?? '').trim().toUpperCase().replace(/\s/g, '');
  if (!raw) return null;
  if (raw.includes('€')) return 'EUR';
  if (['US$', 'U$', '$', 'USD'].includes(raw)) return 'USD';
  if (['R$', 'BRL'].includes(raw)) return 'BRL';
  const t = norm(s).replace(/\s/g, '');
  if (!t) return undefined;
  if (['brl', 'r$', 'r', 'real', 'reais'].includes(t)) return 'BRL';
  if (['eur', '€', 'euro', 'euros'].includes(t) || s.includes('€')) return 'EUR';
  if (['usd', 'us$', '$', 'dolar', 'dolares', 'us', 'u$'].includes(t)) return 'USD';
  return undefined;
}

function parseType(s) {
  const t = norm(s);
  if (!t) return null;
  if (/^(in|entrada|receita|credito|credit|c|\+|deposito|recebimento)/.test(t)) return 'in';
  if (/^(out|saida|despesa|debito|debit|d|-|pagamento|compra)/.test(t)) return 'out';
  return undefined;
}

function guessMapping(header) {
  const h = header.map(norm);
  const map = {};
  for (const f of FIELDS) {
    const idx = h.findIndex((name, i) => !Object.values(map).includes(i) && f.names.includes(name));
    if (idx >= 0) map[f.key] = idx;
  }
  // segunda passada: começa com o nome (ex.: "valor da compra")
  for (const f of FIELDS) {
    if (map[f.key] != null) continue;
    const idx = h.findIndex((name, i) => !Object.values(map).includes(i) && f.names.some((n) => n.length > 3 && name.startsWith(n)));
    if (idx >= 0) map[f.key] = idx;
  }
  return map;
}

// ───────── montagem das linhas ─────────
function buildRows(state) {
  const { data, hasHeader, map, accountId, signMode, defaultCurrency = 'BRL' } = state;
  const accounts = d.accounts();
  const byName = new Map(accounts.map((a) => [norm(a.name), a]));
  const rows = [];
  const errors = [];
  const body = hasHeader ? data.slice(1) : data;
  body.forEach((cells, i) => {
    const line = i + (hasHeader ? 2 : 1);
    const get = (k) => (map[k] != null ? (cells[map[k]] ?? '').trim() : '');
    try {
      const date = parseDate(get('date'));
      if (!date) throw new Error(`data inválida "${get('date')}"`);
      const description = get('description');
      if (!description) throw new Error('sem descrição');

      let account = accounts.find((a) => a.id === Number(accountId));
      if (map.account != null && get('account')) {
        account = byName.get(norm(get('account')));
        if (!account) throw new Error(`conta "${get('account')}" não encontrada`);
      }
      if (!account) throw new Error('escolha a conta / cartão');

      let cents, type = null;
      // moeda da linha: coluna "moeda" ou a escolhida na tela (só em contas com várias moedas)
      let currency = 'BRL';
      if (d.isMulti(account)) {
        currency = defaultCurrency;
        if (map.currency != null && get('currency')) {
          const c = parseCurrency(get('currency'));
          if (!c) throw new Error(`moeda "${get('currency')}" não reconhecida (use R$, € ou US$)`);
          currency = c;
        }
      } else if (map.currency != null && get('currency') && parseCurrency(get('currency')) && parseCurrency(get('currency')) !== 'BRL') {
        throw new Error(`${account.name} é só em reais (ative "Múltiplas moedas" para lançar em ${get('currency')})`);
      }
      const fxAcc = currency !== 'BRL';
      const useForeignCol = fxAcc && map.foreign != null && get('foreign') !== '';

      // valor principal: em R$ (ou na moeda, numa conta estrangeira sem a coluna "valor na moeda")
      let main = null;
      if (map.amount != null && get('amount') !== '') {
        main = parseAmount(get('amount'));
        if (Number.isNaN(main)) throw new Error(`valor inválido "${get('amount')}"`);
      } else if (map.credit != null || map.debit != null) {
        const cr = get('credit') ? parseAmount(get('credit')) : 0;
        const db = get('debit') ? parseAmount(get('debit')) : 0;
        if (Number.isNaN(cr) || Number.isNaN(db)) throw new Error('valor inválido');
        if (cr && !db) { main = Math.abs(cr); type = 'in'; }
        else if (db && !cr) { main = Math.abs(db); type = 'out'; }
        else if (!useForeignCol) throw new Error('preencha entrada ou saída');
      } else if (map.amount == null && !useForeignCol) {
        throw new Error('escolha a coluna de valor');
      }

      let foreign = null, brl = null, rate = null;
      if (useForeignCol) {
        foreign = parseAmount(get('foreign'));
        if (Number.isNaN(foreign) || foreign === 0) throw new Error(`valor na moeda inválido "${get('foreign')}"`);
        brl = main != null ? Math.abs(main) : null;
        cents = foreign;                 // o sinal vem do valor na moeda
      } else {
        if (main == null) throw new Error('sem valor');
        cents = main;
        if (fxAcc) foreign = main;
      }
      if (cents === 0) throw new Error('valor zero');
      if (fxAcc) {
        if (map.rate != null && get('rate')) {
          rate = parseRateStr(get('rate'));
          if (Number.isNaN(rate)) throw new Error(`taxa inválida "${get('rate')}"`);
        }
        if (!(brl > 0) && !(rate > 0)) throw new Error(`informe a taxa de câmbio ou o valor em R$ (lançamento em ${currency})`);
      }

      if (map.type != null && get('type')) {
        const t = parseType(get('type'));
        if (t === undefined) throw new Error(`tipo "${get('type')}" não reconhecido`);
        if (t) type = t;
      }
      if (!type) {
        // sinal do valor
        const positiveIsOut = signMode === 'pos-out';
        type = (cents > 0) !== positiveIsOut ? 'in' : 'out';
      }
      let invoice = null;
      if (account.kind === 'card' && map.invoice != null && get('invoice')) {
        const iv = get('invoice').match(/^(\d{4})-(\d{1,2})$/) || get('invoice').match(/^(\d{1,2})\/(\d{4})$/);
        if (!iv) throw new Error(`fatura "${get('invoice')}" inválida (use aaaa-mm)`);
        invoice = iv[1].length === 4 ? `${iv[1]}-${iv[2].padStart(2, '0')}` : `${iv[2]}-${iv[1].padStart(2, '0')}`;
      }
      const fxFields = foreign != null ? {
        foreign_amount: Math.abs(foreign), fx_rate: rate, currency,
        amount: brl > 0 ? brl : null, preview_brl: brl > 0 ? brl : Math.round(Math.abs(foreign) * rate),
      } : { amount: Math.abs(cents), preview_brl: Math.abs(cents), currency: 'BRL' };
      rows.push({
        line, account_id: account.id, account_name: account.name, type, ...fxFields,
        description: description.slice(0, 120), category: get('category').slice(0, 40) || null,
        date, invoice, note: get('note').slice(0, 500) || null,
      });
    } catch (e) {
      errors.push({ line, error: e.message });
    }
  });
  return { rows, errors };
}

// ───────── tela ─────────
const TEMPLATE = [
  'data;descricao;valor;categoria;conta;observacao',
  '05/11/2026;Salário;5.000,00;Salário;Nubank;',
  '06/11/2026;Mercado;-230,45;Mercado;Nubank;compra do mês',
  '07/11/2026;Netflix;-55,90;Assinaturas;Nubank Visa;',
].join('\r\n');

function downloadTemplate() {
  const blob = new Blob(['﻿' + TEMPLATE], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'modelo-importacao-fin.csv';
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

export function initImport(deps) { d = deps; }

export async function openImport() {
  let accounts;
  try { accounts = await d.ensureAccounts(); } catch (e) { return d.toast(e.message, true); }
  const active = accounts.filter((a) => !a.archived);
  if (!active.length) return d.toast('Cadastre uma conta ou cartão primeiro', true);

  const state = { data: null, hasHeader: true, map: {}, accountId: d.currentAccountId() || active[0].id, signMode: null, fileName: '' };
  const acc = () => accounts.find((a) => a.id === Number(state.accountId));
  state.signMode = acc()?.kind === 'card' ? 'pos-out' : 'neg-out';

  d.openModal(`
    <form id="imf" class="import-form">
      <h3>Importar CSV</h3>
      <p class="hint" style="margin-top:0">Lançamentos com data, descrição e valor. Separador <b>;</b> ou <b>,</b>.
        <button type="button" class="link" id="im-tpl">Baixar modelo</button></p>
      <label for="im-file">Arquivo</label>
      <input type="file" id="im-file" accept=".csv,text/csv,.txt,text/plain">
      <div id="im-body"></div>
      <div class="actions">
        <span class="spacer"></span>
        <button type="button" class="btn ghost" id="im-cancel">Cancelar</button>
        <button class="btn" type="submit" id="im-go" disabled>Importar</button>
      </div>
    </form>`, (modal) => {
    modal.classList.add('wide');
    modal.addEventListener('close', () => modal.classList.remove('wide'), { once: true });
    const $ = (s) => modal.querySelector(s);
    $('#im-cancel').onclick = () => modal.close();
    $('#im-tpl').onclick = downloadTemplate;
    let built = { rows: [], errors: [] };

    const paint = () => {
      const box = $('#im-body');
      if (!state.data) { box.innerHTML = ''; return; }
      const header = state.data[0];
      const ncols = Math.max(...state.data.slice(0, 50).map((r) => r.length));
      const colOpts = (sel) => `<option value="">—</option>` + Array.from({ length: ncols }, (_, i) =>
        `<option value="${i}" ${sel === i ? 'selected' : ''}>${d.esc(state.hasHeader ? (header[i] || `Coluna ${i + 1}`) : `Coluna ${i + 1}`)}${state.hasHeader ? '' : ` (ex.: ${d.esc((state.data[0][i] || '').slice(0, 18))})`}</option>`).join('');
      built = buildRows(state);
      const { rows, errors } = built;
      const inc = rows.filter((r) => r.type === 'in').reduce((s, r) => s + r.preview_brl, 0);
      const out = rows.filter((r) => r.type === 'out').reduce((s, r) => s + r.preview_brl, 0);
      const multiAcc = d.isMulti(acc());
      const usesAccountCol = state.map.account != null;

      box.innerHTML = `
        <div class="grid2">
          <div><label>Conta / cartão ${usesAccountCol ? '(quando a coluna estiver vazia)' : ''}</label>
            <select id="im-acc">${d.accountOptions(accounts, state.accountId)}</select></div>
          <div><label>Sinal dos valores</label>
            <select id="im-sign">
              <option value="neg-out" ${state.signMode === 'neg-out' ? 'selected' : ''}>Negativo = saída (extrato)</option>
              <option value="pos-out" ${state.signMode === 'pos-out' ? 'selected' : ''}>Positivo = saída (fatura)</option>
            </select></div>
        </div>
        <details class="im-map" ${FIELDS.filter((f) => f.required).some((f) => state.map[f.key] == null) || (state.map.amount == null && state.map.credit == null && state.map.debit == null) ? 'open' : ''}>
          <summary>Colunas do arquivo</summary>
          <label class="check" style="margin-top:8px"><input type="checkbox" id="im-header" ${state.hasHeader ? 'checked' : ''}> A primeira linha é o cabeçalho</label>
          <div class="im-grid">${FIELDS.map((f) => `
            <label>${f.label}${f.required ? ' *' : ''}</label>
            <select data-field="${f.key}">${colOpts(state.map[f.key])}</select>`).join('')}
          </div>
        </details>
        ${multiAcc ? `<div class="grid2" style="margin-top:10px">
          <div><label>Moeda dos valores${state.map.currency != null ? ' (quando a coluna “Moeda” estiver vazia)' : ''}</label>
            <select id="im-cur">${['BRL', 'EUR', 'USD'].map((c) => `<option value="${c}" ${state.defaultCurrency === c ? 'selected' : ''}>${{ BRL: 'Real (R$)', EUR: 'Euro (€)', USD: 'Dólar (US$)' }[c]}</option>`).join('')}</select></div>
        </div>
        <div class="hint">Em € ou US$, a coluna <b>Valor</b> é o valor na moeda (ou use a coluna “Valor na moeda” e deixe “Valor” em R$). Cada linha nessas moedas precisa da <b>taxa</b> ou do valor em R$.</div>` : ''}
        <label class="check" style="margin-top:10px"><input type="checkbox" id="im-dup" ${state.skipDup !== false ? 'checked' : ''}> Pular lançamentos que já existem (mesma conta, data, valor e descrição)</label>
        <div class="im-sum">
          <div><b>${rows.length}</b> lançamento${rows.length === 1 ? '' : 's'} pronto${rows.length === 1 ? '' : 's'}${errors.length ? ` · <span class="out"><b>${errors.length}</b> com erro</span>` : ''}</div>
          <div><span class="in">+ ${d.money(inc)}</span> · <span class="out">− ${d.money(out)}</span></div>
        </div>
        ${errors.length ? `<div class="im-errors">${errors.slice(0, 8).map((e) => `<div>Linha ${e.line}: ${d.esc(e.error)}</div>`).join('')}${errors.length > 8 ? `<div>… e mais ${errors.length - 8}</div>` : ''}</div>` : ''}
        ${rows.length ? `<div class="im-preview"><table>
          <thead><tr><th>Data</th><th>Descrição</th><th>Conta</th><th class="r">Valor</th></tr></thead>
          <tbody>${rows.slice(0, 8).map((r) => `<tr>
            <td>${r.date.split('-').reverse().join('/')}</td>
            <td>${d.esc(r.description)}${r.category ? `<small>${d.esc(r.category)}</small>` : ''}</td>
            <td>${d.esc(r.account_name)}</td>
            <td class="r ${r.type}">${r.currency !== 'BRL' && r.foreign_amount != null
              ? `${r.type === 'in' ? '+' : '−'} ${d.moneyIn(r.foreign_amount, r.currency)}<small>${d.money(r.preview_brl)}</small>`
              : `${r.type === 'in' ? '+' : '−'} ${d.money(r.amount)}`}</td></tr>`).join('')}
          </tbody></table>${rows.length > 8 ? `<div class="hint" style="text-align:center">… e mais ${rows.length - 8}</div>` : ''}</div>` : ''}`;

      $('#im-acc').onchange = (e) => {
        const before = acc()?.kind;
        state.accountId = Number(e.target.value);
        if (acc()?.kind !== before) state.signMode = acc()?.kind === 'card' ? 'pos-out' : 'neg-out';
        paint();
      };
      $('#im-sign').onchange = (e) => { state.signMode = e.target.value; paint(); };
      const curSel = $('#im-cur');
      if (curSel) curSel.onchange = (e) => { state.defaultCurrency = e.target.value; paint(); };
      $('#im-header').onchange = (e) => {
        state.hasHeader = e.target.checked;
        state.map = state.hasHeader ? guessMapping(state.data[0]) : { date: 0, description: 1, amount: 2 };
        paint();
      };
      $('#im-dup').onchange = (e) => { state.skipDup = e.target.checked; };
      box.querySelectorAll('[data-field]').forEach((s) => {
        s.onchange = () => {
          const open = box.querySelector('.im-map').open;
          if (s.value === '') delete state.map[s.dataset.field]; else state.map[s.dataset.field] = Number(s.value);
          paint();
          box.querySelector('.im-map').open = open;
        };
      });
      const go = $('#im-go');
      go.disabled = !rows.length;
      go.textContent = rows.length ? `Importar ${rows.length}` : 'Importar';
      go.title = errors.length ? `As ${errors.length} linhas com erro serão ignoradas` : '';
    };

    $('#im-file').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const text = await readText(file);
        const delim = detectDelimiter(text);
        let data = parseCSV(text, delim);
        if (delim === ',') data = mergeSplitDecimals(data);
        if (!data.length) throw new Error('Arquivo vazio');
        state.data = data;
        state.fileName = file.name;
        // tem cabeçalho se a 1ª linha não parece um lançamento (sem data na 1ª linha)
        state.hasHeader = !data[0].some((c) => parseDate(c));
        state.map = state.hasHeader ? guessMapping(data[0]) : { date: 0, description: 1, amount: 2 };
        paint();
      } catch (err) {
        d.toast(`Não consegui ler o arquivo: ${err.message}`, true);
      }
    };

    $('#imf').onsubmit = async (e) => {
      e.preventDefault();
      if (!built.rows.length) return;
      const go = $('#im-go');
      go.disabled = true;
      go.textContent = 'Importando…';
      try {
        const res = await d.api('/api/import', {
          method: 'POST',
          body: { rows: built.rows.map(({ account_name, preview_brl, ...r }) => r), skip_duplicates: state.skipDup !== false },
        });
        showResult(modal, res);
      } catch (err) {
        const list = err.data?.errors;
        d.toast(list?.length ? `${err.message} Ex.: linha ${list[0].line}: ${list[0].error}` : err.message, true);
        go.disabled = false;
        go.textContent = `Importar ${built.rows.length}`;
      }
    };
  });
}

function showResult(modal, res) {
  const form = modal.querySelector('#imf');
  form.innerHTML = `
    <h3>Importação concluída</h3>
    <div class="im-done">
      <i class="ph-light ph-check-circle" aria-hidden="true"></i>
      <div><b>${res.inserted}</b> lançamento${res.inserted === 1 ? '' : 's'} importado${res.inserted === 1 ? '' : 's'}</div>
      ${res.skipped ? `<div class="muted">${res.skipped} já existia${res.skipped === 1 ? '' : 'm'} e ${res.skipped === 1 ? 'foi pulado' : 'foram pulados'}</div>` : ''}
    </div>
    <div class="actions">
      ${res.import_id ? '<button type="button" class="btn danger" id="im-undo">Desfazer importação</button>' : ''}
      <span class="spacer"></span>
      <button type="button" class="btn" id="im-close">Fechar</button>
    </div>`;
  form.onsubmit = (e) => e.preventDefault();
  const close = () => d.afterChange(res.inserted ? `${res.inserted} lançamentos importados` : 'Nada novo para importar');
  form.querySelector('#im-close').onclick = close;
  const undo = form.querySelector('#im-undo');
  if (undo) undo.onclick = async () => {
    if (!await d.ask(`Apagar os ${res.inserted} lançamentos desta importação?`, 'Desfazer')) return;
    try {
      const r = await d.api(`/api/imports/${res.import_id}`, { method: 'DELETE' });
      await d.afterChange(`Importação desfeita (${r.deleted} lançamentos apagados)`);
    } catch (err) { d.toast(err.message, true); }
  };
}
