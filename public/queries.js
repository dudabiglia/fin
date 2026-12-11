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
            <button class="btn small ghost" id="q-save" title="Salvar como favorita">${d.icon('star')} Salvar</button>
            <select id="q-examples" aria-label="Exemplos"><option value="">Exemplos…</option>${EXAMPLES.map(([t], i) => `<option value="${i}">${esc(t)}</option>`).join('')}</select>
            <select id="q-history" aria-label="Histórico"></select>
            <span class="spacer"></span>
            <span class="hint q-kbd">Ctrl/⌘ + Enter</span>
          </div>
          <div class="q-favs" id="q-favs"></div>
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
  ta.addEventListener('input', () => { saveDraft(); paintSaveBtn(); });

  // ───── favoritas (salvas no banco: iguais em todos os aparelhos) ─────
  let favs = [];
  let currentFav = null;   // id da favorita carregada no editor
  const fav = () => favs.find((f) => f.id === currentFav) || null;
  const modified = () => !!fav() && ta.value.trim() !== fav().sql;
  function paintSaveBtn() {
    const btn = view.querySelector('#q-save');
    if (!btn) return;
    const f = fav();
    btn.innerHTML = f && !modified() ? `${d.icon('star')} ${esc(f.name.length > 18 ? `${f.name.slice(0, 18)}…` : f.name)}`
      : f ? `${d.icon('star')} Salvar alterações` : `${d.icon('star')} Salvar`;
    btn.classList.toggle('q-fav-on', !!f);
    view.querySelectorAll('.q-fav').forEach((c) => c.classList.toggle('on', Number(c.dataset.fav) === currentFav));
  }
  function paintFavs() {
    const box = view.querySelector('#q-favs');
    if (!box) return;
    box.innerHTML = favs.length
      ? favs.map((f) => `<button class="q-fav" data-fav="${f.id}" title="${esc(oneLine(f.sql, 200))}${f.show_on_home ? ' · na tela Início' : ''}">${d.icon('star')} ${esc(f.name)}${f.show_on_home ? ` <span class="q-home-tag">${d.icon('house')}</span>` : ''}</button>`).join('')
      : '<span class="hint">Salve consultas com <b>Salvar</b> para acessá-las aqui, em qualquer aparelho.</span>';
    box.querySelectorAll('[data-fav]').forEach((b) => {
      b.onclick = () => {
        const f = favs.find((x) => x.id === Number(b.dataset.fav));
        if (!f) return;
        currentFav = f.id;
        setSql(f.sql, true);
        paintSaveBtn();
      };
    });
    paintSaveBtn();
  }
  async function loadFavs() {
    try { favs = await d.api('/api/saved-queries'); } catch (e) { favs = []; d.toast(e.message, true); }
    if (currentFav && !fav()) currentFav = null;
    paintFavs();
  }
  const wanted = Number(new URLSearchParams(location.hash.split('?')[1] || '').get('fav'));

  function openSaveDialog() {
    const sql = ta.value.trim();
    if (!sql) return d.toast('Escreva uma query antes de salvar', true);
    const f = fav();
    d.openModal(`
      <form id="qsf">
        <h3>${f ? 'Favorita' : 'Salvar como favorita'}</h3>
        <label for="qs-name">Nome</label>
        <input id="qs-name" maxlength="60" required value="${esc(f ? f.name : '')}" placeholder="Ex.: Gastos por categoria" autofocus>
        <label class="check" style="margin-top:12px"><input type="checkbox" id="qs-home" ${f?.show_on_home ? 'checked' : ''}> Mostrar na tela Início</label>
        <div class="hint">O resultado aparece como um card na tela Início (só para consultas; queries que alteram dados não rodam lá).</div>
        ${f ? `<p class="hint">${modified() ? 'A query no editor tem alterações em relação à favorita salva.' : 'A query no editor é igual à salva.'}</p>` : ''}
        <pre class="qs-preview">${esc(sql)}</pre>
        <div class="actions">
          ${f ? '<button type="button" class="btn danger" id="qs-del">Excluir</button>' : ''}
          <span class="spacer"></span>
          ${f ? '<button type="button" class="btn ghost" id="qs-new">Salvar como nova</button>' : '<button type="button" class="btn ghost" id="qs-cancel">Cancelar</button>'}
          <button class="btn" type="submit">${f ? 'Atualizar' : 'Salvar'}</button>
        </div>
      </form>`, (modal) => {
      const name = () => modal.querySelector('#qs-name').value.trim();
      const home = () => modal.querySelector('#qs-home').checked;
      const done = async (saved, msg) => {
        modal.close();
        if (saved) currentFav = saved.id;
        await loadFavs();
        d.toast(msg);
      };
      const create = async () => {
        if (!name()) return d.toast('Dê um nome para a favorita', true);
        try { await done(await d.api('/api/saved-queries', { method: 'POST', body: { name: name(), sql, show_on_home: home() } }), 'Favorita salva'); }
        catch (e) { d.toast(e.message, true); }
      };
      modal.querySelector('#qsf').onsubmit = async (e) => {
        e.preventDefault();
        if (!f) return create();
        if (!name()) return d.toast('Dê um nome para a favorita', true);
        try { await done(await d.api(`/api/saved-queries/${f.id}`, { method: 'PUT', body: { name: name(), sql, show_on_home: home() } }), 'Favorita atualizada'); }
        catch (err) { d.toast(err.message, true); }
      };
      modal.querySelector('#qs-cancel')?.addEventListener('click', () => modal.close());
      modal.querySelector('#qs-new')?.addEventListener('click', () => {
        if (f && name() === f.name) modal.querySelector('#qs-name').value = `${f.name} (cópia)`;
        create();
      });
      modal.querySelector('#qs-del')?.addEventListener('click', async () => {
        if (!await d.ask(`Excluir a favorita "${f.name}"?`)) return;
        try {
          await d.api(`/api/saved-queries/${f.id}`, { method: 'DELETE' });
          currentFav = null;
          modal.close();
          await loadFavs();
          d.toast('Favorita excluída');
        } catch (e) { d.toast(e.message, true); }
      });
    });
  }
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
    if (e.target.value !== '') { currentFav = null; setSql(EXAMPLES[Number(e.target.value)][1], true); paintSaveBtn(); }
    e.target.value = '';
  };
  histSel.onchange = (e) => {
    if (e.target.value !== '') { currentFav = null; setSql(history()[Number(e.target.value)]); paintSaveBtn(); }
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
  view.querySelector('#q-save').onclick = openSaveDialog;
  loadFavs().then(() => {
    const f = wanted && favs.find((x) => x.id === wanted);
    if (f) { currentFav = f.id; setSql(f.sql, true); paintSaveBtn(); }
  });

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
      b.onclick = (e) => { e.preventDefault(); currentFav = null; setSql(`select * from ${b.dataset.peek} limit 100`, true); paintSaveBtn(); };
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

// ───────── favoritas na tela Início ─────────
const HOME_ROWS = 10;
const fmtHome = (v) => {
  if (v === null || v === undefined) return '<span class="muted">—</span>';
  if (typeof v === 'number') {
    return Number.isInteger(v) ? v.toLocaleString('pt-BR')
      : v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  const s = String(v);
  return esc(s.length > 80 ? `${s.slice(0, 80)}…` : s);
};

function homeResultHtml(res, id) {
  if (!res.columns.length || !res.rows.length) return '<div class="hint">Nenhum resultado</div>';
  // uma linha só (até 4 colunas): cada coluna vira um número em destaque, com o nome embaixo
  if (res.rows.length === 1 && res.columns.length <= 4) {
    return `<div class="hq-stats">${res.columns.map((c, i) => `
      <div class="hq-stat"><div class="hq-big">${fmtHome(res.rows[0][i])}</div><div class="hint">${esc(c)}</div></div>`).join('')}
    </div>`;
  }
  const rows = res.rows.slice(0, HOME_ROWS);
  const more = res.row_count - rows.length;
  return `<div class="hq-table-wrap"><table class="hq-table">
      <thead><tr>${res.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${r.map((v) => `<td class="${typeof v === 'number' ? 'num' : ''}">${fmtHome(v)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>
    ${more > 0 ? `<div class="hint hq-more">Mostrando ${rows.length} de ${res.row_count} · <a href="#/queries?fav=${id}">ver tudo</a></div>` : ''}`;
}

// Mostra as favoritas marcadas com "Mostrar na tela Início"; cada uma roda ao abrir a tela.
export async function renderHomeQueries(box, isStale = () => false) {
  if (!box) return;
  let favs;
  try { favs = await d.api('/api/saved-queries'); } catch { return; }
  if (isStale() || !box.isConnected) return;
  const pinned = favs.filter((f) => f.show_on_home);
  box.innerHTML = pinned.map((f) => `
    <div class="card hq" data-hq="${f.id}">
      <h2><span class="hq-title">${d.icon('star')} ${esc(f.name)}</span>
        <a class="link" href="#/queries?fav=${f.id}" title="Abrir na página Queries">Abrir</a></h2>
      <div class="hq-body"><div class="hint">Carregando…</div></div>
    </div>`).join('');
  await Promise.all(pinned.map(async (f) => {
    const body = box.querySelector(`[data-hq="${f.id}"] .hq-body`);
    try {
      const res = await d.api('/api/sql', { method: 'POST', body: { sql: f.sql } });   // nunca com allow_write
      if (!body?.isConnected) return;
      body.innerHTML = res.needs_confirmation
        ? '<div class="hint">Esta query altera dados e por isso não é executada na tela Início.</div>'
        : homeResultHtml(res, f.id);
    } catch (e) {
      if (body?.isConnected) body.innerHTML = `<div class="hint out">${esc(e.message)}</div>`;
    }
  }));
}
