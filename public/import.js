// fin — importação de lançamentos a partir de CSV
// Formato fixo: colunas date, description, category, amount e account_id. Com cabeçalho, em
// qualquer ordem; sem cabeçalho, nessa ordem. Cada uma vai para o campo correspondente de transactions.
// O arquivo é lido e validado no navegador; o servidor valida de novo e grava.

let d; // dependências vindas do app.js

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
// data local de hoje (aaaa-mm-dd)
export function todayISO(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function parseDate(s) {
  s = String(s ?? '').trim();
  if (/^(today|hoje)$/i.test(s)) return todayISO();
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

// ───────── formato do arquivo ─────────
// coluna do CSV → campo da tabela transactions
export const COLUMNS = [
  ['date', 'date', 'data: aaaa-mm-dd, dd/mm/aaaa ou today'],
  ['description', 'description', 'descrição (obrigatória)'],
  ['category', 'category', 'categoria (pode ficar vazia)'],
  ['amount', 'amount', 'valor em reais; negativo = saída, positivo = entrada'],
  ['account_id', 'account_id', 'id da conta ou cartão'],
];
const NAMES = COLUMNS.map(([c]) => c);

// O cabeçalho é opcional. Se a primeira linha não tem nenhum nome de coluna conhecido,
// o CSV é lido sem cabeçalho, com as colunas na ordem de COLUMNS.
// Se tem cabeçalho, ele precisa ter exatamente essas colunas, sem faltar nem sobrar.
export function validateHeader(header) {
  const cols = header.map((h) => String(h ?? '').trim().toLowerCase());
  if (!cols.some((c) => NAMES.includes(c))) {
    return { ok: true, headerless: true, problems: [], index: Object.fromEntries(NAMES.map((c, i) => [c, i])) };
  }
  const missing = NAMES.filter((c) => !cols.includes(c));
  const extra = cols.filter((c) => !NAMES.includes(c));
  const repeated = [...new Set(cols.filter((c, i) => cols.indexOf(c) !== i))];
  const problems = [];
  if (missing.length) problems.push(`faltando: ${missing.join(', ')}`);
  if (extra.length) problems.push(`não permitidas: ${extra.map((c) => c || '(sem nome)').join(', ')}`);
  if (repeated.length) problems.push(`repetidas: ${repeated.join(', ')}`);
  return { ok: !problems.length, problems, index: Object.fromEntries(NAMES.map((c) => [c, cols.indexOf(c)])) };
}

export function buildRows(data, index, accounts, signMode = 'neg-out', headerless = false) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const width = headerless ? NAMES.length : data[0].length;
  const rows = [];
  const errors = [];
  data.slice(headerless ? 0 : 1).forEach((cells, i) => {
    const line = i + (headerless ? 1 : 2);
    const get = (c) => String(cells[index[c]] ?? '').trim();
    try {
      if (cells.length !== width) throw new Error(`${cells.length} colunas (esperado ${width}). Se o valor usa vírgula decimal, use ; como separador ou coloque o valor entre aspas`);
      const date = parseDate(get('date'));
      if (!date) throw new Error(`date inválida "${get('date')}"`);
      const description = get('description');
      if (!description) throw new Error('description vazia');
      const cents = parseAmount(get('amount'));
      if (Number.isNaN(cents)) throw new Error(`amount inválido "${get('amount')}"`);
      if (cents === 0) throw new Error('amount zero');
      const idText = get('account_id');
      if (!/^\d+$/.test(idText)) throw new Error(`account_id inválido "${idText}"`);
      const account = byId.get(Number(idText));
      if (!account) throw new Error(`não existe conta com account_id ${idText}`);
      const type = (cents > 0) !== (signMode === 'pos-out') ? 'in' : 'out';
      rows.push({
        line, account_id: account.id, account_name: account.name, type, amount: Math.abs(cents),
        description: description.slice(0, 120), category: get('category').slice(0, 40) || null, date,
      });
    } catch (e) {
      errors.push({ line, error: e.message });
    }
  });
  return { rows, errors };
}

// ───────── tela ─────────
function template(accounts) {
  const bank = accounts.find((a) => a.kind === 'bank' && !a.archived) || accounts[0];
  const id = bank ? bank.id : 1;
  return [
    NAMES.join(','),
    `2026-12-05,Salário,Salário,5000.00,${id}`,
    `2026-12-06,Mercado,Mercado,-230.45,${id}`,
    `2026-12-07,Padaria,Alimentação,-18.90,${id}`,
  ].join('\r\n');
}

function downloadTemplate(accounts) {
  const blob = new Blob(['﻿' + template(accounts)], { type: 'text/csv;charset=utf-8' });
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
  if (!accounts.length) return d.toast('Cadastre uma conta ou cartão primeiro', true);

  const state = { data: null, check: null, signMode: 'neg-out', skipDup: true };

  d.openModal(`
    <form id="imf" class="import-form">
      <h3>Importar CSV</h3>
      <p class="hint" style="margin-top:0">O CSV deve ter <b>exatamente</b> estas colunas, nesta ordem se não houver cabeçalho:
        <button type="button" class="link" id="im-tpl">Baixar modelo</button></p>
      <table class="im-cols"><tbody>${COLUMNS.map(([c, f, desc]) => `
        <tr><td><code>${c}</code></td><td>→ <code>${f}</code></td><td class="muted">${d.esc(desc)}</td></tr>`).join('')}
      </tbody></table>
      <details class="im-ids"><summary>account_id das suas contas</summary>
        <div>${accounts.map((a) => `<span><code>${a.id}</code> ${d.esc(a.name)}${a.archived ? ' (arquivada)' : ''}</span>`).join('')}</div>
      </details>
      <label for="im-file">Arquivo</label>
      <div class="im-file-row">
        <input type="file" id="im-file" accept=".csv,text/csv,.txt,text/plain">
        <button type="button" class="link" id="im-file-clear" hidden>Remover arquivo</button>
      </div>
      <label for="im-text">Ou cole o CSV aqui</label>
      <textarea id="im-text" class="im-text" rows="5" spellcheck="false" placeholder="${NAMES.join(',')}&#10;2026-12-01,Mercado,Alimentação,-123.45,1"></textarea>
      <p class="hint" id="im-text-note" hidden>Há um arquivo selecionado: ele tem prioridade sobre o texto colado.</p>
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
    $('#im-tpl').onclick = () => downloadTemplate(accounts);
    let built = { rows: [], errors: [] };

    const paint = () => {
      const box = $('#im-body');
      const go = $('#im-go');
      go.disabled = true;
      go.textContent = 'Importar';
      if (!state.data) { box.innerHTML = ''; return; }
      if (!state.check.ok) {
        built = { rows: [], errors: [] };
        box.innerHTML = `<div class="im-errors im-header-error">
          <b>As colunas do CSV não estão no formato esperado.</b>
          ${state.check.problems.map((p) => `<div>Colunas ${d.esc(p)}</div>`).join('')}
          <div>Encontradas: <code>${d.esc(state.data[0].join(', ') || '(nenhuma)')}</code></div>
          <div>Esperadas: <code>${NAMES.join(', ')}</code></div>
        </div>`;
        return;
      }
      built = buildRows(state.data, state.check.index, accounts, state.signMode, state.check.headerless);
      const { rows, errors } = built;
      const inc = rows.filter((r) => r.type === 'in').reduce((s, r) => s + r.amount, 0);
      const out = rows.filter((r) => r.type === 'out').reduce((s, r) => s + r.amount, 0);
      box.innerHTML = `
        <div class="grid2" style="margin-top:10px">
          <div><label>Sinal de amount</label>
            <select id="im-sign">
              <option value="neg-out" ${state.signMode === 'neg-out' ? 'selected' : ''}>Negativo = saída (extrato)</option>
              <option value="pos-out" ${state.signMode === 'pos-out' ? 'selected' : ''}>Positivo = saída (fatura)</option>
            </select></div>
        </div>
        <label class="check" style="margin-top:10px"><input type="checkbox" id="im-dup" ${state.skipDup ? 'checked' : ''}> Pular lançamentos que já existem (mesma conta, data, valor e descrição)</label>
        ${state.check.headerless ? `<p class="hint" style="margin:8px 0 0">Sem cabeçalho: colunas lidas na ordem <code>${NAMES.join(', ')}</code>.</p>` : ''}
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
            <td class="r ${r.type}">${r.type === 'in' ? '+' : '−'} ${d.money(r.amount)}</td></tr>`).join('')}
          </tbody></table>${rows.length > 8 ? `<div class="hint" style="text-align:center">… e mais ${rows.length - 8}</div>` : ''}</div>` : ''}`;
      $('#im-sign').onchange = (e) => { state.signMode = e.target.value; paint(); };
      $('#im-dup').onchange = (e) => { state.skipDup = e.target.checked; };
      go.disabled = !rows.length;
      go.textContent = rows.length ? `Importar ${rows.length}` : 'Importar';
      go.title = errors.length ? `As ${errors.length} linhas com erro serão ignoradas` : '';
    };

    // Fonte do CSV: o arquivo tem prioridade; sem arquivo, usa o texto colado.
    let loadSeq = 0;
    const load = async () => {
      const seq = ++loadSeq;
      const file = $('#im-file').files[0];
      const pasted = $('#im-text').value;
      $('#im-file-clear').hidden = !file;
      $('#im-text-note').hidden = !(file && pasted.trim());
      const source = file ? 'arquivo' : 'texto';
      try {
        const text = file ? await readText(file) : pasted;
        if (seq !== loadSeq) return;
        if (!text.trim()) { state.data = null; paint(); return; }
        const delim = detectDelimiter(text);
        let data = parseCSV(text, delim);
        if (!data.length) throw new Error(`${source} vazio`);
        if (delim === ',') data = mergeSplitDecimals(data);
        state.data = data;
        state.check = validateHeader(data[0]);
        if (state.check.ok && !state.check.headerless && data.length < 2) throw new Error(`o ${source} só tem o cabeçalho`);
        paint();
      } catch (err) {
        if (seq !== loadSeq) return;
        state.data = null;
        paint();
        if (file) d.toast(`Não consegui ler o arquivo: ${err.message}`, true);
        else $('#im-body').innerHTML = `<div class="im-errors">Não consegui ler o texto: ${d.esc(err.message)}</div>`;
      }
    };
    let typing;
    $('#im-file').onchange = load;
    $('#im-text').oninput = () => { clearTimeout(typing); typing = setTimeout(load, 250); };
    $('#im-file-clear').onclick = () => { $('#im-file').value = ''; load(); };

    $('#imf').onsubmit = async (e) => {
      e.preventDefault();
      if (!built.rows.length) return;
      const go = $('#im-go');
      go.disabled = true;
      go.textContent = 'Importando…';
      try {
        const res = await d.api('/api/import', {
          method: 'POST',
          body: { rows: built.rows.map(({ account_name, ...r }) => r), skip_duplicates: state.skipDup },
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
