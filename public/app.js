// fin — frontend (JavaScript puro, sem build)

import { initNotes, loadNotes, clearNotes, newNote } from './notes.js';
import { initImport, openImport } from './import.js';

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const modal = $('#modal');

const state = { accounts: null, categories: null, ctx: {}, filters: null, renderId: 0, sel: new Map(), selMode: false };

const DEFAULT_CATEGORIES = [
  'Alimentação', 'Mercado', 'Transporte', 'Moradia', 'Contas', 'Saúde', 'Educação', 'Lazer',
  'Compras', 'Assinaturas', 'Viagem', 'Pets', 'Presentes', 'Impostos', 'Salário', 'Investimentos', 'Outros',
];
const COLORS = ['#0f9d58', '#1a73e8', '#8430ce', '#e8710a', '#d93025', '#12b5cb', '#e52592', '#5f6368'];

// ───────────── formatação ─────────────
const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = (c) => BRL.format((c || 0) / 100);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const thisMonth = () => today().slice(0, 7);
const daysInMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
function addMonths(ym, k) {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + k;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
}
function invoiceFor(date, closingDay) {
  // fatura = mês em que fecha; a partir do dia de fechamento vai para a do mês seguinte
  const ym = date.slice(0, 7);
  return addMonths(ym, Number(date.slice(8, 10)) >= Math.min(closingDay, daysInMonth(ym)) ? 1 : 0);
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const monthLabel = (ym) => { const [y, m] = ym.split('-').map(Number); return `${MONTHS[m - 1]} de ${y}`; };
const shortMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return `${MONTHS[m - 1].slice(0, 3)}/${String(y).slice(2)}`; };
const shortDate = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const dayLabel = (d) => {
  const label = new Date(`${d}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', timeZone: 'UTC' });
  return d === today() ? `Hoje · ${label}` : cap(label);
};
function parseMoney(s) {
  s = String(s || '').replace(/[R$\s]/g, '');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}
const moneyInput = (c) => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));
const initial = (name) => esc(((name || '').match(/\p{L}|\p{N}/u) || ['?'])[0].toUpperCase());
const accColor = (a) => a?.color || (a?.kind === 'card' ? '#8430ce' : '#0f9d58');

// ───────────── API ─────────────
async function api(path, { method = 'GET', body } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = method === 'GET' ? `${path}${sep}today=${today()}` : path;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new Error('Sem conexão ou sessão expirada. Recarregue a página.');
  }
  const type = res.headers.get('content-type') || '';
  if (!type.includes('application/json')) throw new Error('Resposta inesperada do servidor. Recarregue a página.');
  const data = await res.json();
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    showAuth(true);
    throw new Error('Sessão expirada. Entre de novo.');
  }
  if (!res.ok) { const err = new Error(data.error || `Erro ${res.status}`); err.data = data; throw err; }
  return data;
}

async function ensureAccounts(force = false) {
  if (force || !state.accounts) state.accounts = await api('/api/accounts');
  return state.accounts;
}
async function ensureCategories(force = false) {
  if (force || !state.categories) {
    const used = (await api('/api/categories')).map((c) => c.name);
    state.categories = [...new Set([...used, ...DEFAULT_CATEGORIES])];
  }
  return state.categories;
}

// ───────────── UI util ─────────────
let toastTimer;
function toast(msg, err = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `show${err ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, err ? 4000 : 2200);
}

const icon = (name, cls = '') => `<i class="ph-light ph-${name}${cls ? ` ${cls}` : ''}" aria-hidden="true"></i>`;

function setHeader(title, { icon: ic = null, actions = [], selectable = false } = {}) {
  $('#title').innerHTML = `${ic ? icon(ic, 'title-ic') : ''}<span class="title-tx">${esc(title)}</span>`;
  document.title = title === 'Início' ? 'fin' : `${title} · fin`;
  const box = $('#top-actions');
  box.innerHTML = '';
  for (const [label, fn] of actions) {
    const b = document.createElement('button');
    b.className = 'top-link';
    b.textContent = label;
    b.onclick = fn;
    box.append(b);
  }
  if (selectable) {
    const b = document.createElement('button');
    b.className = 'sel-toggle';
    b.id = 'sel-toggle';
    b.innerHTML = icon('check-square-offset');
    b.setAttribute('aria-label', 'Selecionar lançamentos');
    b.title = 'Selecionar lançamentos (ou segure um lançamento / Ctrl+clique)';
    b.classList.toggle('on', state.selMode);
    b.onclick = () => setSelMode(!state.selMode);
    box.append(b);
  }
}

function groupByDate(items, rowFn) {
  if (!items.length) return '<div class="empty">Nenhum lançamento</div>';
  let html = '', last = null;
  for (const t of items) {
    if (t.date !== last) {
      if (last !== null) html += '</div>';
      html += `<div class="day-h">${esc(dayLabel(t.date))}</div><div class="card list">`;
      last = t.date;
    }
    html += rowFn(t);
  }
  return `${html}</div>`;
}

function txRow(t, { showAccount = false, showBalance = false, showInvoice = false } = {}) {
  const sub = [esc(t.category || 'Sem categoria')];
  if (showAccount && t.account_name) sub.push(esc(t.account_name));
  if (showInvoice && t.invoice) sub.push(`fatura ${shortMonth(t.invoice)}`);
  if (t.note) sub.push(esc(t.note));
  const parc = t.installments ? ` <span class="muted">(${t.installment}/${t.installments})</span>` : '';
  const sign = t.type === 'in' ? '+' : '−';
  return `<div class="row click tx${state.sel.has(String(t.id)) ? ' selected' : ''}" data-tx="${t.id}" data-type="${t.type}" data-amount="${t.amount}">
    <div class="main"><div class="t">${esc(t.description)}${parc}</div><div class="s">${sub.join(' · ')}</div></div>
    <div class="v ${t.type}">${sign} ${money(t.amount)}${showBalance ? `<small>saldo ${money(t.running_balance)}</small>` : ''}</div>
  </div>`;
}

function accountOptions(accounts, selected, { includeCards = true, extraId = null } = {}) {
  const list = accounts.filter((a) => (!a.archived || a.id === extraId || a.id === Number(selected)) && (includeCards || a.kind === 'bank'));
  const opt = (a) => `<option value="${a.id}" ${a.id === Number(selected) ? 'selected' : ''}>${esc(a.name)}</option>`;
  const banks = list.filter((a) => a.kind === 'bank').map(opt).join('');
  const cards = list.filter((a) => a.kind === 'card').map(opt).join('');
  return `${banks ? `<optgroup label="Contas">${banks}</optgroup>` : ''}${cards ? `<optgroup label="Cartões">${cards}</optgroup>` : ''}`;
}

function invoiceOptions(center, selected) {
  const months = new Set();
  for (let k = -3; k <= 8; k++) months.add(addMonths(center, k));
  if (selected) months.add(selected);
  return [...months].sort().map((ym) =>
    `<option value="${ym}" ${ym === selected ? 'selected' : ''}>Fatura de ${monthLabel(ym)}</option>`).join('');
}

function openModal(html, onReady) {
  modal.innerHTML = html;
  modal.showModal();
  onReady?.(modal);
  const first = modal.querySelector('[autofocus]');
  if (first && matchMedia('(hover: hover)').matches) first.focus();
}
modal.addEventListener('click', (e) => { if (e.target === modal) modal.close(); });

// Confirmação dentro do app (o confirm() nativo é bloqueado em alguns navegadores/PWAs)
const confirmDlg = document.createElement('dialog');
confirmDlg.className = 'confirm';
document.body.append(confirmDlg);
function ask(message, okLabel = 'Excluir') {
  return new Promise((resolve) => {
    confirmDlg.innerHTML = `
      <form method="dialog">
        <p class="confirm-msg">${esc(message).replace(/\n/g, '<br>')}</p>
        <div class="actions">
          <span class="spacer"></span>
          <button type="button" class="btn ghost" value="no">Cancelar</button>
          <button type="button" class="btn btn-danger" value="yes">${esc(okLabel)}</button>
        </div>
      </form>`;
    const done = (v) => { if (confirmDlg.open) confirmDlg.close(); resolve(v); };
    confirmDlg.querySelectorAll('button').forEach((b) => { b.onclick = () => done(b.value === 'yes'); });
    confirmDlg.oncancel = (e) => { e.preventDefault(); done(false); };
    confirmDlg.onclick = (e) => { if (e.target === confirmDlg) done(false); };
    confirmDlg.showModal();
  });
}

async function afterChange(msg) {
  modal.close();
  setSelMode(false);
  toast(msg);
  state.accounts = null;
  state.categories = null;
  await render();
}

// ───────────── seleção múltipla ─────────────
const selbar = document.createElement('div');
selbar.id = 'selbar';
selbar.setAttribute('role', 'status');
document.body.append(selbar);

function setSelMode(on) {
  state.selMode = on;
  if (!on) state.sel.clear();
  document.body.classList.toggle('sel-mode', on);
  $('#sel-toggle')?.classList.toggle('on', on);
  view.querySelectorAll('.row.tx.selected').forEach((r) => r.classList.toggle('selected', on && state.sel.has(r.dataset.tx)));
  paintSelbar();
}

function toggleRow(row) {
  if (!state.selMode) setSelMode(true);
  const id = row.dataset.tx;
  if (state.sel.has(id)) state.sel.delete(id);
  else state.sel.set(id, { type: row.dataset.type, amount: Number(row.dataset.amount) });
  row.classList.toggle('selected', state.sel.has(id));
  paintSelbar();
}

function paintSelbar() {
  const items = [...state.sel.values()];
  if (!state.selMode) { selbar.classList.remove('show'); return; }
  const inc = items.filter((i) => i.type === 'in').reduce((s, i) => s + i.amount, 0);
  const out = items.filter((i) => i.type === 'out').reduce((s, i) => s + i.amount, 0);
  const total = inc - out;
  const n = items.length;
  selbar.innerHTML = `
    <div class="sb-info">
      <div class="sb-count">${n ? `${n} selecionado${n === 1 ? '' : 's'}` : 'Toque nos lançamentos para selecionar'}</div>
      ${n ? `<div class="sb-total ${total < 0 ? 'out' : total > 0 ? 'in' : ''}">${total < 0 ? '−' : total > 0 ? '+' : ''} ${money(Math.abs(total))}</div>` : ''}
      ${inc && out ? `<div class="sb-split"><span class="in">+ ${money(inc)}</span> <span class="out">− ${money(out)}</span></div>` : ''}
    </div>
    <button class="sb-close" aria-label="Encerrar seleção">${icon('x')}</button>`;
  selbar.querySelector('.sb-close').onclick = () => setSelMode(false);
  selbar.classList.add('show');
}

// ───────────── rotas ─────────────
function parseHash() {
  const h = location.hash.replace(/^#/, '') || '/';
  const [path, qs] = h.split('?');
  return { path, q: new URLSearchParams(qs || '') };
}
const go = (hash) => { location.hash = hash; };

async function render() {
  const id = ++state.renderId;
  const { path, q } = parseHash();
  let m;
  state.ctx = {};
  try {
    if ((m = path.match(/^\/conta\/(\d+)$/))) await bankView(id, Number(m[1]), q);
    else if ((m = path.match(/^\/cartao\/(\d+)$/))) await cardView(id, Number(m[1]), q);
    else if (path === '/lancamentos') await searchView(id);
    else await homeView(id);
    if (!stale(id)) renderSidebar(path);
  } catch (e) {
    if (id === state.renderId) view.innerHTML = `<div class="empty">${esc(e.message)}<br><br><button class="btn small" onclick="location.reload()">Recarregar</button></div>`;
  }
}

const stale = (id) => id !== state.renderId;

// ───────────── barra lateral ─────────────
const sidebar = $('#sidebar');
const scrim = $('#scrim');
function toggleMenu(open) {
  sidebar.classList.toggle('open', open);
  scrim.classList.toggle('show', open);
}
async function renderSidebar(path = parseHash().path) {
  let accounts;
  try { accounts = await ensureAccounts(); } catch { return; }
  const active = accounts.filter((a) => !a.archived);
  const banks = active.filter((a) => a.kind === 'bank');
  const cards = active.filter((a) => a.kind === 'card');
  const link = (href, inner) => `<a class="sb-link${path === href.slice(1) ? ' active' : ''}" href="${href}">${inner}</a>`;
  sidebar.innerHTML = `
    <a class="sb-brand" href="#/"><img src="/icons/logo-64.png" alt="" width="30" height="30">fin</a>
    ${link('#/', '<i class="ph-light ph-house sb-ic" aria-hidden="true"></i><span class="nm">Início</span>')}
    ${link('#/lancamentos', '<i class="ph-light ph-list-bullets sb-ic" aria-hidden="true"></i><span class="nm">Lançamentos</span>')}
    <div class="sb-sec"><i class="ph-light ph-bank" aria-hidden="true"></i>Contas</div>
    ${banks.map((a) => link(`#/conta/${a.id}`, `<span class="sb-dot" style="background:${esc(accColor(a))}"></span><span class="nm">${esc(a.name)}</span><span class="amt${a.balance < 0 ? ' out' : ''}">${money(a.balance)}</span>`)).join('')}
    <a class="sb-link sb-add" href="javascript:void 0" data-sb-new="bank"><i class="ph-light ph-plus sb-ic" aria-hidden="true"></i>Nova conta</a>
    <div class="sb-sec"><i class="ph-light ph-credit-card" aria-hidden="true"></i>Cartões de crédito</div>
    ${cards.map((a) => link(`#/cartao/${a.id}`, `<span class="sb-dot" style="background:${esc(accColor(a))}"></span><span class="nm">${esc(a.name)}</span><span class="amt${a.current_invoice_total > 0 ? ' out' : ''}">${money(a.current_invoice_total)}</span>`)).join('')}
    <a class="sb-link sb-add" href="javascript:void 0" data-sb-new="card"><i class="ph-light ph-plus sb-ic" aria-hidden="true"></i>Novo cartão</a>
    <div class="sb-foot">
      <a class="sb-link" href="#" data-sb-note><i class="ph-light ph-note-pencil sb-ic" aria-hidden="true"></i>Novo post-it</a>
      <a class="sb-link" href="#" data-sb-import><i class="ph-light ph-upload-simple sb-ic" aria-hidden="true"></i>Importar CSV</a>
      <a class="sb-link" href="#" data-sb-transfer><i class="ph-light ph-arrows-left-right sb-ic" aria-hidden="true"></i>Transferência</a>
      <a class="sb-link" href="/api/export" download="financas-backup.json"><i class="ph-light ph-download-simple sb-ic" aria-hidden="true"></i>Baixar backup</a>
      <a class="sb-link" href="#" data-sb-pass><i class="ph-light ph-key sb-ic" aria-hidden="true"></i>Alterar senha</a>
      <a class="sb-link" href="#" data-sb-logout><i class="ph-light ph-sign-out sb-ic" aria-hidden="true"></i>Sair</a>
    </div>`;
  sidebar.querySelector('[data-sb-pass]').onclick = (e) => { e.preventDefault(); toggleMenu(false); passwordForm(); };
  sidebar.querySelector('[data-sb-logout]').onclick = async (e) => {
    e.preventDefault();
    toggleMenu(false);
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* sai mesmo assim */ }
    showAuth(true);
  };
  sidebar.querySelectorAll('[data-sb-new]').forEach((b) => {
    b.onclick = (e) => { e.preventDefault(); toggleMenu(false); accountForm(null, b.dataset.sbNew); };
  });
  sidebar.querySelector('[data-sb-note]').onclick = (e) => { e.preventDefault(); toggleMenu(false); newNote(); };
  sidebar.querySelector('[data-sb-import]').onclick = (e) => { e.preventDefault(); toggleMenu(false); openImport(); };
  sidebar.querySelector('[data-sb-transfer]').onclick = (e) => { e.preventDefault(); toggleMenu(false); transferForm(); };
}
$('#menu').onclick = () => toggleMenu(!sidebar.classList.contains('open'));
scrim.onclick = () => toggleMenu(false);
sidebar.addEventListener('click', (e) => { if (e.target.closest('a[href^="#/"]')) toggleMenu(false); });

// ───────────── Início ─────────────
async function homeView(id) {
  setHeader('Início', { icon: 'house' });
  if (!view.innerHTML) view.innerHTML = '<div class="loading">Carregando…</div>';
  const s = await api('/api/summary');
  if (stale(id)) return;
  state.accounts = s.accounts;
  const banks = s.accounts.filter((a) => a.kind === 'bank' && !a.archived);
  const cards = s.accounts.filter((a) => a.kind === 'card' && !a.archived);
  const archived = s.accounts.filter((a) => a.archived);
  const maxCat = Math.max(1, ...s.top_categories.map((c) => c.total));

  const bankRows = banks.map((a) => `
    <a class="row click" href="#/conta/${a.id}">
      <div class="dot" style="background:${esc(accColor(a))}">${initial(a.name)}</div>
      <div class="main"><div class="t">${esc(a.name)}</div>
        ${a.projected_balance !== a.balance ? `<div class="s">previsto ${money(a.projected_balance)}</div>` : ''}</div>
      <div class="v ${a.balance < 0 ? 'out' : ''}">${money(a.balance)}</div>
    </a>`).join('');

  const cardRows = cards.map((a) => `
    <a class="row click" href="#/cartao/${a.id}">
      <div class="dot" style="background:${esc(accColor(a))}">${initial(a.name)}</div>
      <div class="main"><div class="t">${esc(a.name)}</div>
        <div class="s">Fatura ${shortMonth(a.current_invoice)} · vence ${shortDate(a.due_date)}${a.available_limit != null ? ` · disponível ${money(a.available_limit)}` : ''}</div></div>
      <div class="v ${a.current_invoice_total > 0 ? 'out' : ''}">${money(a.current_invoice_total)}${a.outstanding !== a.current_invoice_total && a.outstanding > 0 ? `<small>total em aberto ${money(a.outstanding)}</small>` : ''}</div>
    </a>`).join('');

  view.innerHTML = `
    <div class="card hero">
      <div class="label">Saldo atual em contas</div>
      <div class="big ${s.total_balance < 0 ? 'out' : ''}">${money(s.total_balance)}</div>
      ${s.total_projected !== s.total_balance ? `<div class="sub">Previsto até o fim dos lançamentos: ${money(s.total_projected)}</div>` : ''}
    </div>

    <div class="card">
      <h2>Contas <button class="link" data-new="bank">+ Conta</button></h2>
      ${bankRows || '<div class="empty">Cadastre sua primeira conta bancária</div>'}
    </div>

    <div class="card">
      <h2>Cartões de crédito <button class="link" data-new="card">+ Cartão</button></h2>
      ${cardRows || '<div class="empty">Nenhum cartão cadastrado</div>'}
    </div>

    <div class="card">
      <h2>${esc(cap(monthLabel(s.month)))}</h2>
      <div class="stats">
        <div><div class="k">Receitas</div><div class="n in">${money(s.income)}</div></div>
        <div><div class="k">Despesas</div><div class="n out">${money(s.expense)}</div></div>
      </div>
      ${s.top_categories.length ? `<div style="margin-top:12px">${s.top_categories.map((c) => `
        <a class="row click" href="#/lancamentos" data-cat="${esc(c.name)}">
          <div class="main"><div class="t">${esc(c.name)}</div><div class="bar"><i style="width:${(c.total / maxCat) * 100}%"></i></div></div>
          <div class="v">${money(c.total)}</div>
        </a>`).join('')}</div>` : ''}
    </div>

    ${archived.length ? `<div class="card"><h2>Arquivadas</h2>${archived.map((a) => `
      <a class="row click" href="#/${a.kind === 'bank' ? 'conta' : 'cartao'}/${a.id}">
        <div class="dot" style="background:#9aa0a6">${initial(a.name)}</div>
        <div class="main"><div class="t">${esc(a.name)}</div></div>
        <div class="v muted">${a.kind === 'bank' ? money(a.balance) : ''}</div></a>`).join('')}</div>` : ''}

    <footer class="foot"><a href="/api/export" download="financas-backup.json">Baixar backup (JSON)</a></footer>
  `;

  view.querySelectorAll('[data-new]').forEach((b) => { b.onclick = () => accountForm(null, b.dataset.new); });
  view.querySelectorAll('[data-cat]').forEach((a) => {
    a.onclick = () => {
      const m = s.month;
      state.filters = { ...defaultFilters(), from: `${m}-01`, to: `${m}-${pad(daysInMonth(m))}`, category: a.dataset.cat === 'Sem categoria' ? '' : a.dataset.cat, type: 'out' };
    };
  });
}

// ───────────── Conta bancária (extrato mensal) ─────────────
async function bankView(id, accId, q) {
  const month = q.get('m') || thisMonth();
  state.ctx = { account_id: accId };
  const st = await api(`/api/accounts/${accId}/statement?month=${month}`);
  if (stale(id)) return;
  const acc = st.account;
  if (acc.kind === 'card') return go(`#/cartao/${accId}`);
  setHeader(acc.name, { icon: 'bank', selectable: true, actions: [['Editar', () => accountForm(acc)]] });

  view.innerHTML = `
    <div class="monthnav">
      <button data-m="${addMonths(month, -1)}" aria-label="Mês anterior">‹</button>
      <span>${esc(cap(monthLabel(month)))}</span>
      <button data-m="${addMonths(month, 1)}" aria-label="Próximo mês">›</button>
    </div>
    <div class="card">
      <div class="stats">
        <div><div class="k">Saldo inicial</div><div class="n">${money(st.opening_balance)}</div></div>
        <div><div class="k">Saldo final do mês</div><div class="n ${st.closing_balance < 0 ? 'out' : ''}">${money(st.closing_balance)}</div></div>
        <div><div class="k">Entradas</div><div class="n in">${money(st.income)}</div></div>
        <div><div class="k">Saídas</div><div class="n out">${money(st.expense)}</div></div>
      </div>
      <div class="btns" style="margin-top:12px">
        <button class="btn small" id="b-new">+ Lançamento</button>
        <button class="btn small ghost" id="b-tr">Transferir</button>
      </div>
    </div>
    ${groupByDate(st.items, (t) => txRow(t, { showBalance: true }))}
  `;
  view.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => go(`#/conta/${accId}?m=${b.dataset.m}`); });
  $('#b-new').onclick = () => txForm(null, { account_id: accId, date: month === thisMonth() ? today() : `${month}-01` });
  $('#b-tr').onclick = () => transferForm({ from_id: accId });
}

// ───────────── Cartão (fatura) ─────────────
async function cardView(id, accId, q) {
  const f = q.get('f');
  const inv = await api(`/api/accounts/${accId}/invoice${f ? `?invoice=${f}` : ''}`);
  if (stale(id)) return;
  const acc = inv.account;
  if (acc.kind !== 'card') return go(`#/conta/${accId}`);
  state.ctx = { account_id: accId, invoice: inv.invoice };
  setHeader(acc.name, { icon: 'credit-card', selectable: true, actions: [['Editar', () => accountForm(acc)]] });

  const t = today();
  let badge;
  if (inv.paid) badge = '<span class="badge">Paga</span>';
  else if (t >= inv.closing_date && inv.total > 0) badge = `<span class="badge warn">${t > inv.due_date ? 'Vencida' : 'Fechada'}</span>`;
  else if (t >= inv.closing_date) badge = '<span class="badge">Fechada</span>';
  else badge = '<span class="badge" style="color:var(--muted);background:var(--bg)">Aberta</span>';

  view.innerHTML = `
    <div class="monthnav">
      <button data-f="${addMonths(inv.invoice, -1)}" aria-label="Fatura anterior">‹</button>
      <span>Fatura de ${esc(monthLabel(inv.invoice))}</span>
      <button data-f="${addMonths(inv.invoice, 1)}" aria-label="Próxima fatura">›</button>
    </div>
    <div class="card hero">
      <div class="label">${inv.paid ? 'Valor da fatura' : 'Valor a pagar'} ${badge}</div>
      <div class="big ${inv.total > 0 ? 'out' : ''}">${money(inv.paid ? inv.amount_due : inv.total)}</div>
      <div class="sub">Fecha em ${shortDate(inv.closing_date)} · Vence em ${shortDate(inv.due_date)}</div>
      ${inv.payments ? `<div class="sub">Pagamentos: ${money(inv.payments)}${inv.credits ? ` · Estornos: ${money(inv.credits)}` : ''}</div>` : (inv.credits ? `<div class="sub">Estornos/créditos: ${money(inv.credits)}</div>` : '')}
      ${inv.available_limit != null ? `<div class="sub">Limite disponível: ${money(inv.available_limit)} de ${money(acc.credit_limit)}</div>` : ''}
      <div class="btns" style="justify-content:center;margin-top:12px">
        <button class="btn small" id="b-new">+ Lançamento</button>
        ${inv.total > 0 ? '<button class="btn small ghost" id="b-pay">Pagar fatura</button>' : ''}
      </div>
    </div>
    ${groupByDate(inv.items, (x) => txRow(x))}
  `;
  view.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => go(`#/cartao/${accId}?f=${b.dataset.f}`); });
  $('#b-new').onclick = () => txForm(null, { account_id: accId, type: 'out' });
  const pay = $('#b-pay');
  if (pay) pay.onclick = () => transferForm({ to_id: accId, invoice: inv.invoice, amount: inv.total, date: t });
}

// ───────────── Lançamentos (busca) ─────────────
function defaultFilters() {
  const m = thisMonth();
  return { q: '', account_id: '', type: '', category: '', from: `${m}-01`, to: `${m}-${pad(daysInMonth(m))}`, transfers: '0' };
}

async function searchView(id) {
  setHeader('Lançamentos', { icon: 'list-bullets', selectable: true });
  const [accounts, cats] = await Promise.all([ensureAccounts(), ensureCategories()]);
  if (stale(id)) return;
  const f = state.filters || (state.filters = defaultFilters());

  view.innerHTML = `
    <div class="card">
      <div class="filters">
        <input class="full" type="search" id="f-q" placeholder="Buscar descrição, categoria ou observação" value="${esc(f.q)}">
        <select id="f-acc" class="full"><option value="">Todas as contas e cartões</option>${accountOptions(accounts, f.account_id, { extraId: Number(f.account_id) })}</select>
        <select id="f-type">
          <option value="">Todos os tipos</option>
          <option value="out" ${f.type === 'out' ? 'selected' : ''}>Só saídas</option>
          <option value="in" ${f.type === 'in' ? 'selected' : ''}>Só entradas</option>
        </select>
        <select id="f-cat"><option value="">Categoria</option>${cats.map((c) => `<option ${c === f.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
        <div><label>De</label><input type="date" id="f-from" value="${esc(f.from)}"></div>
        <div><label>Até</label><input type="date" id="f-to" value="${esc(f.to)}"></div>
        <label class="check full"><input type="checkbox" id="f-tr" ${f.transfers === '0' ? '' : 'checked'}> Incluir transferências e pagamentos de fatura</label>
      </div>
      <div class="btns" style="margin-top:10px">
        <button class="btn small ghost" data-p="month">Este mês</button>
        <button class="btn small ghost" data-p="last">Mês passado</button>
        <button class="btn small ghost" data-p="year">Este ano</button>
        <button class="btn small ghost" data-p="all">Tudo</button>
      </div>
    </div>
    <div id="results"><div class="loading">Carregando…</div></div>
  `;

  const read = () => {
    Object.assign(f, {
      q: $('#f-q').value.trim(), account_id: $('#f-acc').value, type: $('#f-type').value,
      category: $('#f-cat').value, from: $('#f-from').value, to: $('#f-to').value,
      transfers: $('#f-tr').checked ? '' : '0',
    });
  };
  let timer;
  const run = async () => {
    read();
    const params = new URLSearchParams(Object.entries(f).filter(([, v]) => v !== ''));
    const box = $('#results');
    try {
      const r = await api(`/api/transactions?${params}`);
      if (stale(id) || !box.isConnected) return;
      box.innerHTML = `
        <div class="card"><div class="stats">
          <div><div class="k">Entradas</div><div class="n in">${money(r.total_in)}</div></div>
          <div><div class="k">Saídas</div><div class="n out">${money(r.total_out)}</div></div>
        </div><div class="hint" style="text-align:center;margin-top:8px">${r.count} lançamento${r.count === 1 ? '' : 's'} · resultado ${money(r.total_in - r.total_out)}${r.count > r.items.length ? ` · mostrando ${r.items.length}` : ''}</div></div>
        ${groupByDate(r.items, (t) => txRow(t, { showAccount: true, showInvoice: true }))}`;
    } catch (e) {
      box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  };
  $('#f-q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 300); });
  ['#f-acc', '#f-type', '#f-cat', '#f-from', '#f-to', '#f-tr'].forEach((s) => $(s).addEventListener('change', run));
  view.querySelectorAll('[data-p]').forEach((b) => {
    b.onclick = () => {
      const t = today(), m = thisMonth(), y = t.slice(0, 4);
      const lm = addMonths(m, -1);
      const ranges = {
        month: [`${m}-01`, `${m}-${pad(daysInMonth(m))}`],
        last: [`${lm}-01`, `${lm}-${pad(daysInMonth(lm))}`],
        year: [`${y}-01-01`, `${y}-12-31`],
        all: ['', ''],
      };
      [$('#f-from').value, $('#f-to').value] = ranges[b.dataset.p];
      run();
    };
  });
  run();
}

// ───────────── Formulário de lançamento ─────────────
async function openTx(id) {
  try {
    const tx = await api(`/api/transactions/${id}`);
    if (tx.transfer) return transferInfo(tx);
    txForm(tx);
  } catch (e) { toast(e.message, true); }
}

async function txForm(tx = null, preset = {}) {
  let accounts, cats;
  try { [accounts, cats] = await Promise.all([ensureAccounts(), ensureCategories()]); } catch (e) { return toast(e.message, true); }
  const active = accounts.filter((a) => !a.archived);
  if (!active.length) { toast('Cadastre uma conta ou cartão primeiro'); return accountForm(null, 'bank'); }

  const v = tx || {
    type: preset.type || 'out', amount: null, description: '', category: '', note: '',
    date: preset.date || today(), account_id: preset.account_id || active[0].id, invoice: preset.invoice || null,
  };
  let type = v.type;
  let invoiceTouched = !!(tx?.invoice || preset.invoice);
  const byId = (aid) => accounts.find((a) => a.id === Number(aid));

  openModal(`
    <form id="txf">
      <h3>${tx ? 'Editar lançamento' : 'Novo lançamento'}</h3>
      <div class="seg" style="margin-top:8px">
        <button type="button" data-v="out">Despesa</button>
        <button type="button" data-v="in">Receita</button>
      </div>
      <label>Valor${tx?.installments ? ' desta parcela' : ''}</label>
      <input class="amount-input" id="t-amount" inputmode="decimal" placeholder="0,00" value="${moneyInput(v.amount)}" autofocus required>
      <label>Descrição</label>
      <input id="t-desc" value="${esc(v.description)}" maxlength="120" required placeholder="Ex.: Mercado">
      <label>Categoria</label>
      <input id="t-cat" list="cat-list" value="${esc(v.category)}" maxlength="40" placeholder="Escolha ou digite">
      <datalist id="cat-list">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
      <div class="grid2">
        <div><label>Data</label><input type="date" id="t-date" value="${esc(v.date)}" required></div>
        <div><label>Conta / cartão</label><select id="t-acc">${accountOptions(accounts, v.account_id, { extraId: Number(v.account_id) })}</select></div>
      </div>
      <div id="t-card-box">
        <label>Fatura</label>
        <select id="t-inv"></select>
      </div>
      ${tx ? (tx.installments ? `<div class="note">Parcela ${tx.installment} de ${tx.installments}. Alterações valem só para esta parcela.</div>` : '') : `
        <label>Parcelas</label>
        <select id="t-inst">${Array.from({ length: 24 }, (_, i) => `<option value="${i + 1}">${i === 0 ? 'À vista' : `${i + 1}x`}</option>`).join('')}</select>
        <div class="hint" id="t-inst-hint"></div>`}
      <label>Observação</label>
      <input id="t-note" value="${esc(v.note)}" maxlength="500" placeholder="Opcional">
      <div class="actions">
        ${tx ? '<button type="button" class="btn danger" id="t-del">Excluir</button>' : ''}
        ${tx?.installments ? '<button type="button" class="btn danger" id="t-del-all">Excluir todas</button>' : ''}
        <span class="spacer"></span>
        <button type="button" class="btn ghost" id="t-cancel">Cancelar</button>
        <button class="btn" type="submit">Salvar</button>
      </div>
    </form>`, () => {
    const seg = modal.querySelectorAll('.seg button');
    const setType = (t) => { type = t; seg.forEach((b) => b.classList.toggle('on', b.dataset.v === t)); };
    seg.forEach((b) => { b.onclick = () => setType(b.dataset.v); });
    setType(type);

    const accSel = $('#t-acc'), dateIn = $('#t-date'), invSel = $('#t-inv'), cardBox = $('#t-card-box');
    const refreshInvoice = () => {
      const acc = byId(accSel.value);
      const isCard = acc?.kind === 'card';
      cardBox.hidden = !isCard;
      if (!isCard) return;
      const computed = invoiceFor(dateIn.value || today(), acc.closing_day, acc.due_day);
      const sel = invoiceTouched && invSel.value ? invSel.value : (invoiceTouched && v.invoice ? v.invoice : computed);
      invSel.innerHTML = invoiceOptions(computed, sel);
      if (!invSel.value) invSel.value = computed;
    };
    accSel.onchange = () => { invoiceTouched = false; refreshInvoice(); };
    dateIn.onchange = () => { invoiceTouched = false; refreshInvoice(); };
    invSel.onchange = () => { invoiceTouched = true; };
    refreshInvoice();

    const inst = $('#t-inst');
    if (inst) {
      const hint = () => {
        const n = Number(inst.value), c = parseMoney($('#t-amount').value);
        const acc = byId(accSel.value);
        $('#t-inst-hint').textContent = n > 1
          ? `Valor total dividido em ${n}x${c > 0 ? ` de ~${money(Math.floor(c / n))}` : ''}${acc?.kind === 'card' ? ', uma por fatura' : ', uma por mês'}.`
          : '';
      };
      inst.onchange = hint;
      $('#t-amount').addEventListener('input', hint);
    }

    $('#t-cancel').onclick = () => modal.close();
    if (tx) {
      $('#t-del').onclick = async () => {
        if (!await ask('Excluir este lançamento?')) return;
        try { await api(`/api/transactions/${tx.id}`, { method: 'DELETE' }); await afterChange('Lançamento excluído'); } catch (e) { toast(e.message, true); }
      };
      const delAll = $('#t-del-all');
      if (delAll) delAll.onclick = async () => {
        if (!await ask(`Excluir todas as ${tx.installments} parcelas?`)) return;
        try { await api(`/api/transactions/${tx.id}?all=1`, { method: 'DELETE' }); await afterChange('Parcelas excluídas'); } catch (e) { toast(e.message, true); }
      };
    }

    $('#txf').onsubmit = async (e) => {
      e.preventDefault();
      const amount = parseMoney($('#t-amount').value);
      if (!(amount > 0)) return toast('Informe um valor válido', true);
      const acc = byId(accSel.value);
      const body = {
        type, amount,
        description: $('#t-desc').value.trim(),
        category: $('#t-cat').value.trim(),
        date: dateIn.value,
        account_id: Number(accSel.value),
        invoice: acc?.kind === 'card' ? invSel.value : null,
        note: $('#t-note').value.trim(),
      };
      if (!tx && inst) body.installments = Number(inst.value);
      try {
        const saved = tx
          ? await api(`/api/transactions/${tx.id}`, { method: 'PUT', body })
          : await api('/api/transactions', { method: 'POST', body });
        let msg = tx ? 'Lançamento atualizado' : 'Lançamento salvo';
        if (saved.invoice) {
          msg += ` na fatura de ${monthLabel(saved.invoice)}`;
          // se estiver na tela de um cartão, vai para a fatura onde o lançamento entrou
          const { path, q } = parseHash();
          if (path.startsWith('/cartao/') && (path !== `/cartao/${saved.account_id}` || q.get('f') !== saved.invoice)) {
            history.replaceState(null, '', `#/cartao/${saved.account_id}?f=${saved.invoice}`);
          }
        }
        await afterChange(msg);
      } catch (err) { toast(err.message, true); }
    };
  });
}

function transferInfo(tx) {
  openModal(`
    <form>
      <h3>${tx.account_kind === 'card' || /fatura/i.test(tx.description) ? 'Pagamento / transferência' : 'Transferência'}</h3>
      <div class="note">
        <b>${esc(tx.description)}</b><br>
        ${money(tx.amount)} · ${esc(tx.date.split('-').reverse().join('/'))}<br>
        ${tx.type === 'out' ? 'Saída de' : 'Entrada em'} ${esc(tx.account_name)}
      </div>
      <p class="hint">Transferências não podem ser editadas. Para corrigir, exclua e crie de novo (os dois lados são removidos juntos).</p>
      <div class="actions">
        <button type="button" class="btn danger" id="tr-del">Excluir</button>
        <span class="spacer"></span>
        <button type="button" class="btn ghost" id="tr-close">Fechar</button>
      </div>
    </form>`, () => {
    $('#tr-close').onclick = () => modal.close();
    $('#tr-del').onclick = async () => {
      if (!await ask('Excluir esta transferência (os dois lados)?')) return;
      try { await api(`/api/transactions/${tx.id}`, { method: 'DELETE' }); await afterChange('Transferência excluída'); } catch (e) { toast(e.message, true); }
    };
  });
}

// ───────────── Transferência / pagamento de fatura ─────────────
async function transferForm(preset = {}) {
  let accounts;
  try { accounts = await ensureAccounts(); } catch (e) { return toast(e.message, true); }
  const active = accounts.filter((a) => !a.archived);
  const banks = active.filter((a) => a.kind === 'bank');
  if (!banks.length) return toast('Cadastre uma conta bancária primeiro', true);
  const fromId = preset.from_id || banks[0].id;
  const toId = preset.to_id || active.find((a) => a.id !== fromId)?.id;
  const isPay = !!preset.invoice;
  const byId = (aid) => accounts.find((a) => a.id === Number(aid));

  openModal(`
    <form id="trf">
      <h3>${isPay ? 'Pagar fatura' : 'Transferência'}</h3>
      <label>Valor</label>
      <input class="amount-input" id="r-amount" inputmode="decimal" placeholder="0,00" value="${moneyInput(preset.amount)}" autofocus required>
      <div class="grid2">
        <div><label>De</label><select id="r-from">${accountOptions(accounts, fromId, { includeCards: false })}</select></div>
        <div><label>Para</label><select id="r-to">${accountOptions(accounts, toId)}</select></div>
      </div>
      <div id="r-card-box"><label>Fatura</label><select id="r-inv"></select></div>
      <label>Data</label>
      <input type="date" id="r-date" value="${esc(preset.date || today())}" required>
      <label>Descrição</label>
      <input id="r-desc" maxlength="120" placeholder="Automática se vazio">
      <div class="actions">
        <span class="spacer"></span>
        <button type="button" class="btn ghost" id="r-cancel">Cancelar</button>
        <button class="btn" type="submit">${isPay ? 'Pagar' : 'Transferir'}</button>
      </div>
    </form>`, () => {
    const toSel = $('#r-to'), invSel = $('#r-inv'), box = $('#r-card-box');
    const refresh = (keep) => {
      const acc = byId(toSel.value);
      box.hidden = acc?.kind !== 'card';
      if (box.hidden) return;
      const center = keep || thisMonth();
      invSel.innerHTML = invoiceOptions(center, center);
    };
    toSel.onchange = () => refresh();
    refresh(preset.invoice);
    $('#r-cancel').onclick = () => modal.close();
    $('#trf').onsubmit = async (e) => {
      e.preventDefault();
      const amount = parseMoney($('#r-amount').value);
      if (!(amount > 0)) return toast('Informe um valor válido', true);
      const body = {
        from_id: Number($('#r-from').value), to_id: Number(toSel.value), amount,
        date: $('#r-date').value, description: $('#r-desc').value.trim(),
        invoice: box.hidden ? null : invSel.value,
      };
      try {
        await api('/api/transfers', { method: 'POST', body });
        await afterChange(isPay ? 'Fatura paga' : 'Transferência feita');
      } catch (err) { toast(err.message, true); }
    };
  });
}

// ───────────── Formulário de conta / cartão ─────────────
function accountForm(acc = null, kind = acc?.kind || 'bank') {
  const isCard = kind === 'card';
  const color = acc?.color || (isCard ? COLORS[2] : COLORS[0]);
  openModal(`
    <form id="af">
      <h3>${acc ? 'Editar' : 'Novo'} ${isCard ? 'cartão' : 'conta'}</h3>
      <label>Nome</label>
      <input id="a-name" value="${esc(acc?.name)}" maxlength="60" required placeholder="${isCard ? 'Ex.: Nubank Visa' : 'Ex.: Itaú'}" autofocus>
      ${isCard ? `
        <label>Limite (opcional)</label>
        <input id="a-limit" inputmode="decimal" placeholder="0,00" value="${moneyInput(acc?.credit_limit)}">
        <div class="grid2">
          <div><label>Dia de fechamento</label><input id="a-close" type="number" min="1" max="31" required value="${acc?.closing_day ?? ''}"></div>
          <div><label>Dia de vencimento</label><input id="a-due" type="number" min="1" max="31" required value="${acc?.due_day ?? ''}"></div>
        </div>
        <div class="hint">A fatura leva o nome do mês em que fecha. Compras a partir do dia de fechamento entram na fatura do mês seguinte.</div>
      ` : `
        <label>Saldo inicial</label>
        <input id="a-init" inputmode="decimal" placeholder="0,00" value="${moneyInput(acc?.initial_balance ?? null)}">
        <div class="hint">Saldo da conta antes do primeiro lançamento que você vai registrar. Use "-" para negativo.</div>
      `}
      <label>Cor</label>
      <input type="color" id="a-color" value="${esc(color)}">
      ${acc ? `<label class="check" style="margin-top:14px"><input type="checkbox" id="a-arch" ${acc.archived ? 'checked' : ''}> Arquivar (esconde da tela inicial)</label>` : ''}
      <div class="actions">
        ${acc ? '<button type="button" class="btn danger" id="a-del">Excluir</button>' : ''}
        <span class="spacer"></span>
        <button type="button" class="btn ghost" id="a-cancel">Cancelar</button>
        <button class="btn" type="submit">Salvar</button>
      </div>
    </form>`, () => {
    $('#a-cancel').onclick = () => modal.close();
    if (acc) {
      $('#a-del').onclick = async () => {
        if (!await ask(`Excluir "${acc.name}" e TODOS os seus lançamentos? Isso não pode ser desfeito.\n\nDica: se quiser só esconder, use "Arquivar".`)) return;
        try {
          await api(`/api/accounts/${acc.id}`, { method: 'DELETE' });
          modal.close();
          go('#/');
          await afterChange('Excluído');
        } catch (e) { toast(e.message, true); }
      };
    }
    $('#af').onsubmit = async (e) => {
      e.preventDefault();
      const body = { kind, name: $('#a-name').value.trim(), color: $('#a-color').value, archived: !!$('#a-arch')?.checked };
      if (isCard) {
        const lim = $('#a-limit').value.trim();
        body.credit_limit = lim ? parseMoney(lim) : null;
        if (lim && !(body.credit_limit >= 0)) return toast('Limite inválido', true);
        body.closing_day = Number($('#a-close').value);
        body.due_day = Number($('#a-due').value);
      } else {
        const ini = $('#a-init').value.trim();
        body.initial_balance = ini ? parseMoney(ini) : 0;
        if (Number.isNaN(body.initial_balance)) return toast('Saldo inicial inválido', true);
      }
      try {
        const saved = await api(acc ? `/api/accounts/${acc.id}` : '/api/accounts', { method: acc ? 'PUT' : 'POST', body });
        if (!acc) go(`#/${isCard ? 'cartao' : 'conta'}/${saved.id}`);
        await afterChange(acc ? 'Salvo' : `${isCard ? 'Cartão' : 'Conta'} criado`);
      } catch (err) { toast(err.message, true); }
    };
  });
}

// ───────────── eventos globais ─────────────
view.addEventListener('click', (e) => {
  const row = e.target.closest('[data-tx]');
  if (!row) return;
  if (suppressClick) { suppressClick = false; return; }
  if (state.selMode || e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    toggleRow(row);
  } else {
    openTx(row.dataset.tx);
  }
});

// segurar um lançamento (celular) começa a seleção
let pressTimer = null, pressStart = null, suppressClick = false;
view.addEventListener('pointerdown', (e) => {
  const row = e.target.closest('[data-tx]');
  suppressClick = false;
  if (!row || e.button > 0) return;
  pressStart = { x: e.clientX, y: e.clientY };
  pressTimer = setTimeout(() => {
    pressTimer = null;
    suppressClick = true;
    if (!state.selMode) setSelMode(true);
    toggleRow(row);
    navigator.vibrate?.(15);
  }, 450);
});
const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
view.addEventListener('pointerup', cancelPress);
view.addEventListener('pointercancel', cancelPress);
view.addEventListener('pointermove', (e) => {
  if (pressTimer && pressStart && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) > 10) cancelPress();
});
view.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-tx]')) e.preventDefault(); });
$('#fab').onclick = () => txForm(null, { ...state.ctx });
window.addEventListener('hashchange', () => { if (document.body.classList.contains('locked')) return; modal.open && modal.close(); toggleMenu(false); setSelMode(false); render(); });

// ───────────── tema claro/escuro ─────────────
const ICON_MOON = '<i class="ph-light ph-moon" aria-hidden="true"></i>';
const ICON_SUN = '<i class="ph-light ph-sun" aria-hidden="true"></i>';
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light')) === 'dark';
function paintThemeButton() {
  const dark = isDark();
  const btn = $('#theme');
  btn.innerHTML = dark ? ICON_SUN : ICON_MOON;
  btn.setAttribute('aria-label', dark ? 'Mudar para modo claro' : 'Mudar para modo escuro');
  btn.title = btn.getAttribute('aria-label');
  document.querySelector('meta[name="theme-color"]').content = dark ? '#0f1115' : '#f4f5f7';
}
$('#theme').onclick = () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('fin-theme', next); } catch { /* sem armazenamento: vale só nesta sessão */ }
  paintThemeButton();
};
systemDark.addEventListener('change', paintThemeButton);
paintThemeButton();

initNotes({ api, ask, icon, toast });
initImport({
  api, ask, toast, money, esc, openModal, afterChange, ensureAccounts, accountOptions,
  accounts: () => state.accounts || [],
  currentAccountId: () => state.ctx.account_id,
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// ───────────── login ─────────────
function showAuth(configured) {
  if (document.body.classList.contains('locked') && $('#authf')) return;
  modal.open && modal.close();
  toggleMenu(false);
  state.accounts = null;
  state.categories = null;
  state.filters = null;
  clearNotes();
  document.body.classList.add('locked');
  document.title = 'Entrar · fin';
  view.innerHTML = `
    <form class="card auth" id="authf">
      <img class="auth-logo" src="/icons/icon-192.png" alt="" width="72" height="72">
      <h2 class="auth-title">fin</h2>
      <p class="muted auth-sub">${configured ? 'Digite sua senha para entrar.' : 'Primeiro acesso: crie a senha que vai proteger o app.'}</p>
      <input type="text" name="username" autocomplete="username" value="financas" hidden>
      <label for="au-pass">${configured ? 'Senha' : 'Nova senha (mínimo 8 caracteres)'}</label>
      <input type="password" id="au-pass" required minlength="${configured ? 1 : 8}" autocomplete="${configured ? 'current-password' : 'new-password'}" autofocus>
      ${configured ? '' : `<label for="au-pass2">Repita a senha</label>
      <input type="password" id="au-pass2" required minlength="8" autocomplete="new-password">`}
      <div class="auth-err out" id="au-err" role="alert"></div>
      <button class="btn" type="submit" style="width:100%;margin-top:14px">${configured ? 'Entrar' : 'Criar senha e entrar'}</button>
    </form>`;
  $('#au-pass').focus();
  $('#authf').onsubmit = async (e) => {
    e.preventDefault();
    const pass = $('#au-pass').value;
    const err = $('#au-err');
    err.textContent = '';
    if (!configured && pass !== $('#au-pass2').value) { err.textContent = 'As senhas não são iguais'; return; }
    const btn = e.submitter || $('#authf button[type=submit]');
    btn.disabled = true;
    try {
      await api(configured ? '/api/auth/login' : '/api/auth/setup', { method: 'POST', body: { password: pass } });
      document.body.classList.remove('locked');
      view.innerHTML = '';
      render();
      loadNotes();
    } catch (ex) {
      err.textContent = ex.message;
      $('#au-pass').select();
    } finally {
      btn.disabled = false;
    }
  };
}

function passwordForm() {
  openModal(`
    <form id="pwf">
      <h3>Alterar senha</h3>
      <input type="text" autocomplete="username" value="financas" hidden>
      <label>Senha atual</label>
      <input type="password" id="pw-cur" required autocomplete="current-password" autofocus>
      <label>Nova senha (mínimo 8 caracteres)</label>
      <input type="password" id="pw-new" required minlength="8" autocomplete="new-password">
      <label>Repita a nova senha</label>
      <input type="password" id="pw-new2" required minlength="8" autocomplete="new-password">
      <p class="hint">Os outros aparelhos conectados vão precisar entrar de novo.</p>
      <div class="actions">
        <span class="spacer"></span>
        <button type="button" class="btn ghost" id="pw-cancel">Cancelar</button>
        <button class="btn" type="submit">Salvar</button>
      </div>
    </form>`, () => {
    $('#pw-cancel').onclick = () => modal.close();
    $('#pwf').onsubmit = async (e) => {
      e.preventDefault();
      if ($('#pw-new').value !== $('#pw-new2').value) return toast('As senhas novas não são iguais', true);
      try {
        await api('/api/auth/password', { method: 'POST', body: { current: $('#pw-cur').value, password: $('#pw-new').value } });
        modal.close();
        toast('Senha alterada');
      } catch (err) { toast(err.message, true); }
    };
  });
}

(async () => {
  try {
    const st = await api('/api/auth/status');
    if (!st.authenticated) return showAuth(st.configured);
  } catch (e) {
    view.innerHTML = `<div class="empty">${esc(e.message)}<br><br><button class="btn small" onclick="location.reload()">Recarregar</button></div>`;
    return;
  }
  render();
  loadNotes();
})();
