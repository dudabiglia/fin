// fin — página Queries: executa SQL no banco e mostra o resultado numa tabela

let d; // dependências vindas do app.js

const HISTORY_KEY = 'fin-sql-history';
const DRAFT_KEY = 'fin-sql-draft';

const EXAMPLES = [
  ['Gastos por categoria neste mês', `select coalesce(category, 'Sem categoria') as categoria,
       count(*) as lancamentos,
       sum(amount) / 100.0 as total_reais
from transactions
where type = 'out' and transfer = 0
  and date >= date('now', 'start of month')
group by 1
order by total_reais desc`],
  ['Maiores despesas dos últimos 90 dias', `select t.date as data, t.description as descricao, a.name as conta,
       t.amount / 100.0 as valor
from transactions t join accounts a on a.id = t.account_id
where t.type = 'out' and t.transfer = 0 and t.date >= date('now', '-90 days')
order by t.amount desc
limit 20`],
  ['Entradas e saídas por mês', `select substr(date, 1, 7) as mes,
       sum(case when type = 'in' then amount else 0 end) / 100.0 as entradas,
       sum(case when type = 'out' then amount else 0 end) / 100.0 as saidas
from transactions
where transfer = 0
group by mes
order by mes desc`],
  ['Lançamentos em moeda estrangeira', `select date as data, description as descricao, currency as moeda,
       foreign_amount / 100.0 as valor_moeda, fx_rate as taxa, amount / 100.0 as valor_reais
from transactions
where currency in ('EUR', 'USD')
order by date desc`],
];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

function history() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { return []; }
}
function remember(sql) {
  const list = [sql, ...history().filter((q) => q !== sql)].slice(0, 30);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch { /* sem armazenamento */ }
}
const oneLine = (sql, n = 70) => { const s = sql.replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

function cellHtml(v) {
  if (v === null || v === undefined) return '<td class="null">NULL</td>';
  if (typeof v === 'number') return `<td class="num">${v.toLocaleString('pt-BR', { maximumFractionDigits: 10 })}</td>`;
  const s = String(v);
  return `<td title="${s.length > 60 ? esc(s) : ''}">${esc(s.length > 200 ? `${s.slice(0, 200)}…` : s)}</td>`;
}

function toCSV(res) {
  const q = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v);
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [res.columns.map(q).join(';'), ...res.rows.map((r) => r.map(q).join(';'))].join('\r\n');
}

// tabela separada por tabulação: cola direto no Excel / Numbers / Google Sheets
function toTSV(res) {
  const q = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v);
    return /[\t"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [res.columns.map(q).join('\t'), ...res.rows.map((r) => r.map(q).join('\t'))].join('\n');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // alternativa para navegadores sem acesso à área de transferência
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('Não foi possível copiar');
  }
}

function download(name, text) {
  const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

export function initQueries(deps) { d = deps; }

export async function renderQueries(view) {
  let draft = '';
  try { draft = localStorage.getItem(DRAFT_KEY) || ''; } catch { /* ok */ }
  if (!draft) draft = 'select * from transactions order by date desc limit 50';

  view.innerHTML = `
    <div class="q-layout">
      <section class="q-main">
        <div class="card q-editor">
          <textarea id="q-sql" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" aria-label="Instrução SQL">${esc(draft)}</textarea>
          <div class="q-bar">
            <button class="btn small" id="q-run">${d.icon('play')} Executar</button>
            <select id="q-examples" aria-label="Exemplos"><option value="">Exemplos…</option>${EXAMPLES.map(([t], i) => `<option value="${i}">${esc(t)}</option>`).join('')}</select>
            <select id="q-history" aria-label="Histórico"></select>
            <span class="spacer"></span>
            <span class="hint q-kbd">Ctrl/⌘ + Enter</span>
          </div>
        </div>
        <div id="q-result"></div>
      </section>
      <details class="card q-schema" open>
        <summary>Tabelas</summary>
        <div id="q-tables"><div class="hint">Carregando…</div></div>
      </details>
    </div>`;

  const ta = view.querySelector('#q-sql');
  const out = view.querySelector('#q-result');
  const histSel = view.querySelector('#q-history');
  const fillHistory = () => {
    const h = history();
    histSel.innerHTML = `<option value="">Histórico (${h.length})</option>${h.map((q, i) => `<option value="${i}">${esc(oneLine(q))}</option>`).join('')}`;
  };
  fillHistory();

  const saveDraft = () => { try { localStorage.setItem(DRAFT_KEY, ta.value); } catch { /* ok */ } };
  ta.addEventListener('input', saveDraft);
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
    else if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
      saveDraft();
    }
  });
  const setSql = (sql, go = false) => { ta.value = sql; saveDraft(); ta.focus(); if (go) run(); };

  view.querySelector('#q-examples').onchange = (e) => {
    if (e.target.value !== '') setSql(EXAMPLES[Number(e.target.value)][1], true);
    e.target.value = '';
  };
  histSel.onchange = (e) => {
    if (e.target.value !== '') setSql(history()[Number(e.target.value)]);
    e.target.value = '';
  };

  let running = false;
  async function run(allowWrite = false) {
    if (running) return;
    // se houver texto selecionado, executa só a seleção
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd).trim();
    const sql = sel || ta.value.trim();
    if (!sql) return;
    running = true;
    const btn = view.querySelector('#q-run');
    btn.disabled = true;
    out.innerHTML = '<div class="card q-msg muted">Executando…</div>';
    try {
      const res = await d.api('/api/sql', { method: 'POST', body: { sql, allow_write: allowWrite } });
      if (res.needs_confirmation) {
        running = false;
        btn.disabled = false;
        out.innerHTML = '';
        const ok = await d.ask(`Esta instrução (${res.keyword}) altera o banco de dados e não pode ser desfeita.\n\nSe tiver dúvida, baixe um backup antes pelo menu.\n\nExecutar mesmo assim?`, 'Executar');
        if (ok) return run(true);
        return;
      }
      remember(sql);
      fillHistory();
      showResult(res);
      if (!res.read) d.invalidate();
    } catch (e) {
      out.innerHTML = `<div class="card q-msg q-error">${d.icon('warning-circle')} ${esc(e.message)}</div>`;
    } finally {
      running = false;
      btn.disabled = false;
    }
  }
  view.querySelector('#q-run').onclick = () => run();

  function showResult(res) {
    const info = [];
    if (!res.read) info.push(`<b>${res.changes}</b> linha${res.changes === 1 ? '' : 's'} alterada${res.changes === 1 ? '' : 's'}`);
    if (res.columns.length) info.push(`<b>${res.row_count}</b> linha${res.row_count === 1 ? '' : 's'}${res.truncated ? ` (mostrando ${res.rows.length})` : ''}`);
    info.push(`${res.duration_ms} ms`);
    out.innerHTML = `
      <div class="q-info">
        <span>${info.join(' · ')}</span>
        ${res.columns.length ? `<span class="q-actions">
          <button class="link" id="q-copy" title="Copiar a tabela (cola direto em planilhas)">${d.icon('copy')} Copiar</button>
          <button class="link" id="q-csv">${d.icon('download-simple')} Exportar CSV</button>
        </span>` : ''}
      </div>
      ${res.columns.length ? `<div class="card q-table-wrap"><table class="q-table">
        <thead><tr><th class="rn">#</th>${res.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
        <tbody>${res.rows.length ? res.rows.map((r, i) => `<tr><td class="rn">${i + 1}</td>${r.map(cellHtml).join('')}</tr>`).join('')
          : `<tr><td class="rn"></td><td colspan="${res.columns.length}" class="muted">Nenhuma linha</td></tr>`}</tbody>
      </table></div>` : `<div class="card q-msg">${d.icon('check-circle')} Instrução executada.</div>`}`;
    const copy = out.querySelector('#q-copy');
    if (copy) copy.onclick = async () => {
      try {
        await copyText(toTSV(res));
        d.toast(`${res.rows.length} linha${res.rows.length === 1 ? '' : 's'} copiada${res.rows.length === 1 ? '' : 's'}`);
      } catch (e) { d.toast(e.message, true); }
    };
    const csv = out.querySelector('#q-csv');
    if (csv) csv.onclick = () => download(`consulta-fin-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`, toCSV(res));
  }

  // painel de tabelas
  try {
    const schema = await d.api('/api/sql/schema');
    const box = view.querySelector('#q-tables');
    if (!box) return;
    box.innerHTML = schema.map((t) => `
      <details class="q-tbl">
        <summary><span class="q-tname">${esc(t.name)}</span><span class="q-count">${t.rows ?? ''}</span>
          <button class="q-peek" data-peek="${esc(t.name)}" title="Ver as primeiras 100 linhas" aria-label="Ver ${esc(t.name)}">${d.icon('table')}</button></summary>
        <ul>${t.columns.map((c) => `<li><button class="q-col" data-col="${esc(c.name)}" title="Inserir no editor">${esc(c.name)}</button>
          <span class="q-type">${esc(c.type || '')}${c.pk ? ' · PK' : ''}</span></li>`).join('')}</ul>
      </details>`).join('') || '<div class="hint">Nenhuma tabela</div>';
    box.querySelectorAll('[data-peek]').forEach((b) => {
      b.onclick = (e) => { e.preventDefault(); setSql(`select * from ${b.dataset.peek} limit 100`, true); };
    });
    box.querySelectorAll('[data-col]').forEach((b) => {
      b.onclick = () => { ta.focus(); ta.setRangeText(b.dataset.col, ta.selectionStart, ta.selectionEnd, 'end'); saveDraft(); };
    });
  } catch (e) {
    const box = view.querySelector('#q-tables');
    if (box) box.innerHTML = `<div class="hint out">${esc(e.message)}</div>`;
  }
  // no celular, o painel começa fechado
  if (matchMedia('(max-width: 899px)').matches) view.querySelector('.q-schema').open = false;
}
