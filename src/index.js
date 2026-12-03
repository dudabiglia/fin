// Finanças — Cloudflare Worker (API + arquivos estáticos)
// Valores monetários são sempre inteiros em centavos.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    try {
      if (url.pathname.startsWith('/api/auth/')) return await authRoute(request, env, url);
      if (!(await currentSession(request, env))) throw new HttpError(401, 'Faça login para continuar');
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Erro interno no servidor' }, 500);
    }
  },
};

// ───────────────────────── utilidades ─────────────────────────

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

const pad = (n) => String(n).padStart(2, '0');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

export function addMonths(ym, k) {
  const [y, m] = ym.split('-').map(Number);
  const total = y * 12 + (m - 1) + k;
  return `${Math.floor(total / 12)}-${pad((total % 12) + 1)}`;
}

function daysInMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function addMonthsToDate(date, k) {
  const ym = addMonths(date.slice(0, 7), k);
  const d = Math.min(Number(date.slice(8, 10)), daysInMonth(ym));
  return `${ym}-${pad(d)}`;
}

function dayIn(ym, day) {
  return `${ym}-${pad(Math.min(day, daysInMonth(ym)))}`;
}

// Fatura = mês em que ela FECHA. Compras a partir do dia de fechamento vão para a fatura do mês seguinte.
// O vencimento cai no mesmo mês (se o dia de vencimento for depois do fechamento) ou no mês seguinte.
export function invoiceFor(date, closingDay, dueDay) {
  const ym = date.slice(0, 7);
  const d = Number(date.slice(8, 10));
  return addMonths(ym, d >= Math.min(closingDay, daysInMonth(ym)) ? 1 : 0);
}

function invoiceDates(invoice, closingDay, dueDay) {
  const dueMonth = dueDay > closingDay ? invoice : addMonths(invoice, 1);
  return { closing_date: dayIn(invoice, closingDay), due_date: dayIn(dueMonth, dueDay) };
}

function todayParam(url) {
  const t = url.searchParams.get('today');
  if (t && DATE_RE.test(t)) return t;
  // fallback: horário de Brasília
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'JSON inválido');
  }
}

function req(cond, msg) {
  if (!cond) throw new HttpError(400, msg);
}

function cents(v, field, { allowZero = false, allowNegative = false } = {}) {
  const n = Number(v);
  req(Number.isInteger(n), `${field}: valor inválido`);
  if (!allowNegative) req(allowZero ? n >= 0 : n > 0, `${field}: precisa ser maior que zero`);
  return n;
}

function str(v, field, { required = false, max = 200 } = {}) {
  if (v === undefined || v === null || String(v).trim() === '') {
    req(!required, `${field} é obrigatório`);
    return null;
  }
  const s = String(v).trim();
  req(s.length <= max, `${field} muito longo`);
  return s;
}

function day(v, field) {
  const n = Number(v);
  req(Number.isInteger(n) && n >= 1 && n <= 31, `${field} deve ser entre 1 e 31`);
  return n;
}

async function getAccount(env, id) {
  const acc = await env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(Number(id)).first();
  if (!acc) throw new HttpError(404, 'Conta não encontrada');
  return acc;
}

const SIGNED = "CASE t.type WHEN 'in' THEN t.amount ELSE -t.amount END";
const SIGNED_F = "CASE t.type WHEN 'in' THEN COALESCE(t.foreign_amount, 0) ELSE -COALESCE(t.foreign_amount, 0) END";

// ───────────────────────── moedas / câmbio ─────────────────────────
// Contas em EUR ou USD guardam em cada lançamento o valor na moeda (foreign_amount), a taxa
// (fx_rate = R$ por 1 unidade) e o valor em reais (amount). Os totais do app usam sempre reais.
const CURRENCIES = ['BRL', 'EUR', 'USD'];
const isForeign = (acc) => !!acc.currency && acc.currency !== 'BRL';
const roundRate = (r) => Math.round(r * 1e6) / 1e6;
const filled = (v) => v !== undefined && v !== null && v !== '';

function parseRate(v) {
  const n = Number(v);
  req(Number.isFinite(n) && n > 0 && n < 10000, 'Taxa de câmbio inválida');
  return n;
}

// A partir de dois dos três valores (na moeda, taxa, em R$), calcula o terceiro.
// Se vierem valor em R$ e taxa, o valor em R$ manda (é o que o banco cobrou de fato).
export function resolveFx(acc, b, cur = null) {
  if (!isForeign(acc)) return { amount: b.amount ?? cur?.amount, foreign_amount: null, fx_rate: null };
  const sameAcc = cur && cur.account_id === acc.id && cur.foreign_amount != null;
  const f = filled(b.foreign_amount) ? cents(b.foreign_amount, `Valor em ${acc.currency}`)
    : sameAcc ? cur.foreign_amount : null;
  req(f != null, `Informe o valor em ${acc.currency}`);
  let amount, rate;
  if (filled(b.amount)) {
    amount = cents(b.amount, 'Valor em R$');
    rate = filled(b.fx_rate) && Math.abs(Math.round(f * parseRate(b.fx_rate)) - amount) <= 1
      ? parseRate(b.fx_rate) : roundRate(amount / f);
  } else if (filled(b.fx_rate)) {
    rate = parseRate(b.fx_rate);
    amount = Math.round(f * rate);
  } else if (sameAcc && !filled(b.foreign_amount)) {
    rate = cur.fx_rate;          // nada de valor mudou: mantém exatamente o que estava
    amount = cur.amount;
  } else if (sameAcc && cur.fx_rate) {
    rate = cur.fx_rate;          // mudou só o valor na moeda: usa a mesma taxa
    amount = Math.round(f * rate);
  } else {
    throw new HttpError(400, 'Informe a taxa de câmbio ou o valor em R$');
  }
  req(amount > 0, 'Valor em R$ precisa ser maior que zero');
  return { amount, foreign_amount: f, fx_rate: rate };
}

// ───────────────────────── rotas ─────────────────────────

async function route(request, env, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = request.method;
  let r;

  if (p === '/api/summary' && m === 'GET') return json(await summary(env, url));
  if (p === '/api/accounts' && m === 'GET') return json(await listAccounts(env, todayParam(url)));
  if (p === '/api/accounts' && m === 'POST') return json(await saveAccount(env, null, await readBody(request)), 201);
  if ((r = p.match(/^\/api\/accounts\/(\d+)$/))) {
    if (m === 'PUT') return json(await saveAccount(env, r[1], await readBody(request)));
    if (m === 'DELETE') return json(await deleteAccount(env, r[1]));
  }
  if ((r = p.match(/^\/api\/accounts\/(\d+)\/statement$/)) && m === 'GET') return json(await statement(env, r[1], url));
  if ((r = p.match(/^\/api\/accounts\/(\d+)\/invoice$/)) && m === 'GET') return json(await invoice(env, r[1], url));

  if (p === '/api/transactions' && m === 'GET') return json(await searchTransactions(env, url));
  if (p === '/api/transactions' && m === 'POST') return json(await createTransaction(env, await readBody(request)), 201);
  if ((r = p.match(/^\/api\/transactions\/(\d+)$/))) {
    if (m === 'GET') return json(await getTransaction(env, r[1]));
    if (m === 'PUT') return json(await updateTransaction(env, r[1], await readBody(request)));
    if (m === 'DELETE') return json(await deleteTransaction(env, r[1], url.searchParams.get('all') === '1'));
  }
  if (p === '/api/transfers' && m === 'POST') return json(await createTransfer(env, await readBody(request)), 201);
  if (p === '/api/categories' && m === 'GET') return json(await categories(env));
  if (p === '/api/export' && m === 'GET') return json(await exportAll(env));
  if (p === '/api/import' && m === 'POST') return await importTransactions(env, await readBody(request));
  if ((r = p.match(/^\/api\/imports\/([0-9a-f-]{36})$/)) && m === 'DELETE') return json(await undoImport(env, r[1]));
  if (p === '/api/notes' && m === 'GET') return json(await listNotes(env));
  if (p === '/api/notes' && m === 'POST') return json(await saveNote(env, null, await readBody(request)), 201);
  if ((r = p.match(/^\/api\/notes\/(\d+)$/))) {
    if (m === 'PUT') return json(await saveNote(env, r[1], await readBody(request)));
    if (m === 'DELETE') return json(await deleteNote(env, r[1]));
  }

  throw new HttpError(404, 'Rota não encontrada');
}

// ───────────────────────── contas ─────────────────────────

async function listAccounts(env, today) {
  const { results: rows } = await env.DB.prepare(
    `SELECT a.*,
       COALESCE(SUM(CASE WHEN t.date <= ?1 THEN ${SIGNED} END), 0) AS sum_today,
       COALESCE(SUM(${SIGNED}), 0) AS sum_all,
       COALESCE(SUM(CASE WHEN t.date <= ?1 THEN ${SIGNED_F} END), 0) AS sum_today_f,
       COALESCE(SUM(${SIGNED_F}), 0) AS sum_all_f
     FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id
     GROUP BY a.id
     ORDER BY a.archived, a.kind, a.name COLLATE NOCASE`
  ).bind(today).all();

  const { results: inv } = await env.DB.prepare(
    `SELECT t.account_id, t.invoice, SUM(CASE t.type WHEN 'out' THEN t.amount ELSE -t.amount END) AS total,
       SUM(CASE t.type WHEN 'out' THEN COALESCE(t.foreign_amount, 0) ELSE -COALESCE(t.foreign_amount, 0) END) AS total_f
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE a.kind = 'card' AND t.invoice IS NOT NULL
     GROUP BY t.account_id, t.invoice`
  ).all();

  return rows.map((a) => {
    const fx = isForeign(a);
    const base = {
      id: a.id, name: a.name, kind: a.kind, color: a.color, archived: !!a.archived, currency: a.currency || 'BRL',
    };
    if (a.kind === 'bank') {
      return {
        ...base,
        initial_balance: a.initial_balance,
        balance: a.initial_balance + a.sum_today,
        projected_balance: a.initial_balance + a.sum_all,
        ...(fx ? {
          initial_balance_foreign: a.initial_balance_foreign,
          balance_foreign: a.initial_balance_foreign + a.sum_today_f,
          projected_balance_foreign: a.initial_balance_foreign + a.sum_all_f,
        } : {}),
      };
    }
    const current = today.slice(0, 7); // resumos mostram sempre a fatura do mês atual
    const curInv = inv.find((i) => i.account_id === a.id && i.invoice === current);
    const outstanding = -a.sum_all;
    const outstandingF = -a.sum_all_f;
    return {
      ...base,
      credit_limit: a.credit_limit,     // na moeda do cartão
      closing_day: a.closing_day,
      due_day: a.due_day,
      current_invoice: current,
      current_invoice_total: curInv?.total ?? 0,
      ...invoiceDates(current, a.closing_day, a.due_day),
      outstanding,
      available_limit: a.credit_limit != null ? a.credit_limit - (fx ? outstandingF : outstanding) : null,
      ...(fx ? { current_invoice_total_foreign: curInv?.total_f ?? 0, outstanding_foreign: outstandingF } : {}),
    };
  });
}

async function saveAccount(env, id, b) {
  const existing = id ? await getAccount(env, id) : null;
  const kind = existing ? existing.kind : b.kind;
  req(kind === 'bank' || kind === 'card', 'Tipo deve ser "bank" ou "card"');

  let currency = existing ? (existing.currency || 'BRL') : (b.currency || 'BRL');
  if (existing && filled(b.currency) && b.currency !== currency) {
    const used = await env.DB.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?').bind(existing.id).first();
    req(!used.n, 'Não dá para trocar a moeda de uma conta que já tem lançamentos');
    currency = b.currency;
  }
  req(CURRENCIES.includes(currency), 'Moeda deve ser BRL, EUR ou USD');
  const name = str(b.name, 'Nome', { required: true, max: 60 });
  const color = str(b.color, 'Cor', { max: 20 });
  const archived = b.archived ? 1 : 0;
  let initial = 0, initialF = 0, limit = null, closing = null, due = null;
  if (kind === 'bank') {
    initial = b.initial_balance == null || b.initial_balance === '' ? 0
      : cents(b.initial_balance, 'Saldo inicial', { allowNegative: true });
    if (currency !== 'BRL') {
      initialF = filled(b.initial_balance_foreign)
        ? cents(b.initial_balance_foreign, `Saldo inicial em ${currency}`, { allowNegative: true }) : 0;
      if (!filled(b.initial_balance) && filled(b.initial_fx_rate)) initial = Math.round(initialF * parseRate(b.initial_fx_rate));
    }
  } else {
    limit = b.credit_limit == null || b.credit_limit === '' ? null : cents(b.credit_limit, 'Limite', { allowZero: true });
    closing = day(b.closing_day, 'Dia de fechamento');
    due = day(b.due_day, 'Dia de vencimento');
  }

  if (existing) {
    await env.DB.prepare(
      `UPDATE accounts SET name=?, color=?, archived=?, initial_balance=?, credit_limit=?, closing_day=?, due_day=?,
         currency=?, initial_balance_foreign=? WHERE id=?`
    ).bind(name, color, archived, initial, limit, closing, due, currency, initialF, existing.id).run();
    return getAccount(env, existing.id);
  }
  const res = await env.DB.prepare(
    `INSERT INTO accounts (name, kind, color, archived, initial_balance, credit_limit, closing_day, due_day, currency, initial_balance_foreign)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(name, kind, color, archived, initial, limit, closing, due, currency, initialF).run();
  return getAccount(env, res.meta.last_row_id);
}

async function deleteAccount(env, id) {
  const acc = await getAccount(env, id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM transactions WHERE account_id = ?').bind(acc.id),
    env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(acc.id),
  ]);
  return { ok: true };
}

// Extrato mensal de uma conta bancária, com saldo corrente
async function statement(env, id, url) {
  const acc = await getAccount(env, id);
  const month = url.searchParams.get('month');
  req(month && MONTH_RE.test(month), 'Parâmetro month (YYYY-MM) obrigatório');
  const from = `${month}-01`;
  const to = `${month}-${pad(daysInMonth(month))}`;

  const before = await env.DB.prepare(
    `SELECT COALESCE(SUM(${SIGNED}), 0) AS s, COALESCE(SUM(${SIGNED_F}), 0) AS sf
     FROM transactions t WHERE t.account_id = ? AND t.date < ?`
  ).bind(acc.id, from).first();
  const { results } = await env.DB.prepare(
    `SELECT * FROM transactions WHERE account_id = ? AND date BETWEEN ? AND ? ORDER BY date, id`
  ).bind(acc.id, from, to).all();

  const opening = acc.kind === 'bank' ? acc.initial_balance + before.s : before.s;
  const openingF = acc.kind === 'bank' ? (acc.initial_balance_foreign || 0) + before.sf : before.sf;
  let running = opening, income = 0, expense = 0;
  let runningF = openingF, incomeF = 0, expenseF = 0;
  const items = results.map((t) => {
    const f = t.foreign_amount || 0;
    if (t.type === 'in') { running += t.amount; income += t.amount; runningF += f; incomeF += f; }
    else { running -= t.amount; expense += t.amount; runningF -= f; expenseF += f; }
    return { ...t, running_balance: running, ...(isForeign(acc) ? { running_balance_foreign: runningF } : {}) };
  });
  return {
    account: acc, month, opening_balance: opening, income, expense, closing_balance: running,
    ...(isForeign(acc) ? {
      opening_balance_foreign: openingF, income_foreign: incomeF, expense_foreign: expenseF, closing_balance_foreign: runningF,
    } : {}),
    items: items.reverse(),
  };
}

// Fatura de um cartão
async function invoice(env, id, url) {
  const acc = await getAccount(env, id);
  req(acc.kind === 'card', 'Esta conta não é um cartão');
  const inv = url.searchParams.get('invoice') || todayParam(url).slice(0, 7);
  req(MONTH_RE.test(inv), 'Fatura inválida (YYYY-MM)');
  const { results } = await env.DB.prepare(
    `SELECT * FROM transactions WHERE account_id = ? AND invoice = ? ORDER BY date DESC, id DESC`
  ).bind(acc.id, inv).all();

  let purchases = 0, credits = 0, payments = 0;
  let purchasesF = 0, creditsF = 0, paymentsF = 0;
  for (const t of results) {
    const f = t.foreign_amount || 0;
    if (t.type === 'out') { purchases += t.amount; purchasesF += f; }
    else if (t.transfer) { payments += t.amount; paymentsF += f; }
    else { credits += t.amount; creditsF += f; }
  }
  const total = purchases - credits - payments;
  const out = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE type WHEN 'out' THEN amount ELSE -amount END), 0) AS s,
            COALESCE(SUM(CASE type WHEN 'out' THEN COALESCE(foreign_amount, 0) ELSE -COALESCE(foreign_amount, 0) END), 0) AS sf
     FROM transactions WHERE account_id = ?`
  ).bind(acc.id).first();
  const fx = isForeign(acc);

  return {
    account: acc,
    invoice: inv,
    ...invoiceDates(inv, acc.closing_day, acc.due_day),
    purchases, credits, payments,
    amount_due: purchases - credits,
    total,
    paid: purchases - credits > 0 && total <= 0,
    outstanding: out.s,
    available_limit: acc.credit_limit != null ? acc.credit_limit - (fx ? out.sf : out.s) : null,
    ...(fx ? {
      purchases_foreign: purchasesF, credits_foreign: creditsF, payments_foreign: paymentsF,
      amount_due_foreign: purchasesF - creditsF, total_foreign: purchasesF - creditsF - paymentsF, outstanding_foreign: out.sf,
    } : {}),
    items: results,
  };
}

// ───────────────────────── lançamentos ─────────────────────────

async function getTransaction(env, id) {
  const t = await env.DB.prepare(
    `SELECT t.*, a.name AS account_name, a.kind AS account_kind, a.currency AS account_currency FROM transactions t
     JOIN accounts a ON a.id = t.account_id WHERE t.id = ?`
  ).bind(Number(id)).first();
  if (!t) throw new HttpError(404, 'Lançamento não encontrado');
  return t;
}

function validateTx(b) {
  req(b.type === 'in' || b.type === 'out', 'Tipo deve ser "in" ou "out"');
  req(DATE_RE.test(b.date || ''), 'Data inválida (YYYY-MM-DD)');
  if (b.invoice != null && b.invoice !== '') req(MONTH_RE.test(b.invoice), 'Fatura inválida (YYYY-MM)');
  return {
    type: b.type,
    amount: cents(b.amount, 'Valor'),
    description: str(b.description, 'Descrição', { required: true, max: 120 }),
    category: str(b.category, 'Categoria', { max: 40 }),
    date: b.date,
    note: str(b.note, 'Observação', { max: 500 }),
    invoice: b.invoice || null,
  };
}

async function createTransaction(env, b) {
  const acc = await getAccount(env, b.account_id);
  const fx = resolveFx(acc, b);
  const t = validateTx({ ...b, amount: fx.amount });
  const n = b.installments == null || b.installments === '' ? 1 : Number(b.installments);
  req(Number.isInteger(n) && n >= 1 && n <= 72, 'Parcelas deve ser entre 1 e 72');

  const isCard = acc.kind === 'card';
  const baseInvoice = isCard ? (t.invoice || invoiceFor(t.date, acc.closing_day, acc.due_day)) : null;
  const groupId = n > 1 ? crypto.randomUUID() : null;
  const per = Math.floor(t.amount / n);
  req(per > 0, 'Valor pequeno demais para o número de parcelas');
  const first = t.amount - per * (n - 1);
  const perF = fx.foreign_amount != null ? Math.floor(fx.foreign_amount / n) : null;
  const firstF = perF != null ? fx.foreign_amount - perF * (n - 1) : null;

  const stmts = [];
  for (let k = 0; k < n; k++) {
    stmts.push(env.DB.prepare(
      `INSERT INTO transactions (account_id, type, amount, description, category, date, invoice, group_id, installment, installments, note,
         foreign_amount, fx_rate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      acc.id, t.type, k === 0 ? first : per, t.description, t.category,
      isCard ? t.date : addMonthsToDate(t.date, k),
      isCard ? addMonths(baseInvoice, k) : null,
      groupId, n > 1 ? k + 1 : null, n > 1 ? n : null, t.note,
      perF != null ? (k === 0 ? firstF : perF) : null, fx.fx_rate
    ));
  }
  const res = await env.DB.batch(stmts);
  return getTransaction(env, res[0].meta.last_row_id);
}

async function updateTransaction(env, id, b) {
  const cur = await getTransaction(env, id);
  req(!cur.transfer, 'Transferências não podem ser editadas; exclua e crie de novo');
  const acc = await getAccount(env, b.account_id ?? cur.account_id);
  const fx = resolveFx(acc, isForeign(acc) ? b : { ...cur, ...b }, cur);
  const t = validateTx({ ...cur, ...b, amount: fx.amount });
  let inv = null;
  if (acc.kind === 'card') {
    const dateChanged = b.date && b.date !== cur.date;
    inv = b.invoice || (!dateChanged && cur.invoice && cur.account_id === acc.id ? cur.invoice : null)
      || invoiceFor(t.date, acc.closing_day, acc.due_day);
  }
  await env.DB.prepare(
    `UPDATE transactions SET account_id=?, type=?, amount=?, description=?, category=?, date=?, invoice=?, note=?,
       foreign_amount=?, fx_rate=? WHERE id=?`
  ).bind(acc.id, t.type, t.amount, t.description, t.category, t.date, inv, t.note, fx.foreign_amount, fx.fx_rate, cur.id).run();
  return getTransaction(env, cur.id);
}

async function deleteTransaction(env, id, all) {
  const cur = await getTransaction(env, id);
  if (cur.group_id && (all || cur.transfer)) {
    const r = await env.DB.prepare('DELETE FROM transactions WHERE group_id = ?').bind(cur.group_id).run();
    return { ok: true, deleted: r.meta.changes };
  }
  await env.DB.prepare('DELETE FROM transactions WHERE id = ?').bind(cur.id).run();
  return { ok: true, deleted: 1 };
}

// Transferência entre contas ou pagamento de fatura (conta → cartão)
async function createTransfer(env, b) {
  const from = await getAccount(env, b.from_id);
  const to = await getAccount(env, b.to_id);
  req(from.id !== to.id, 'Escolha contas diferentes');
  req(DATE_RE.test(b.date || ''), 'Data inválida (YYYY-MM-DD)');
  const amount = cents(b.amount, 'Valor');
  if (b.invoice) req(MONTH_RE.test(b.invoice), 'Fatura inválida (YYYY-MM)');
  const description = str(b.description, 'Descrição', { max: 120 })
    || (to.kind === 'card' ? `Pagamento fatura ${to.name}` : `Transferência ${from.name} → ${to.name}`);
  const invFor = (acc) => acc.kind === 'card'
    ? (b.invoice || invoiceFor(b.date, acc.closing_day, acc.due_day)) : null;
  // lado em moeda estrangeira: quanto saiu/chegou na moeda; a taxa sai do valor em R$
  const fxSide = (acc, key) => {
    if (!isForeign(acc)) return [null, null];
    req(filled(b[key]), `Informe o valor em ${acc.currency} ${key.startsWith('to') ? 'recebido' : 'enviado'}`);
    const f = cents(b[key], `Valor em ${acc.currency}`);
    return [f, roundRate(amount / f)];
  };
  const [fromF, fromRate] = fxSide(from, 'from_foreign_amount');
  const [toF, toRate] = fxSide(to, 'to_foreign_amount');
  const groupId = crypto.randomUUID();
  const sql = `INSERT INTO transactions (account_id, type, amount, description, category, date, invoice, group_id, transfer, foreign_amount, fx_rate)
               VALUES (?, ?, ?, ?, 'Transferência', ?, ?, ?, 1, ?, ?)`;
  await env.DB.batch([
    env.DB.prepare(sql).bind(from.id, 'out', amount, description, b.date, invFor(from), groupId, fromF, fromRate),
    env.DB.prepare(sql).bind(to.id, 'in', amount, description, b.date, invFor(to), groupId, toF, toRate),
  ]);
  return { ok: true, group_id: groupId };
}

// Busca/consulta com filtros
async function searchTransactions(env, url) {
  const q = url.searchParams;
  const where = [];
  const args = [];
  const add = (sql, ...v) => { where.push(sql); args.push(...v); };

  if (q.get('q')) {
    const like = `%${q.get('q').trim()}%`;
    add('(t.description LIKE ? OR t.category LIKE ? OR t.note LIKE ?)', like, like, like);
  }
  if (q.get('account_id')) add('t.account_id = ?', Number(q.get('account_id')));
  if (q.get('kind')) add('a.kind = ?', q.get('kind'));
  if (q.get('type') === 'in' || q.get('type') === 'out') add('t.type = ?', q.get('type'));
  if (q.get('category')) add('t.category = ?', q.get('category'));
  if (q.get('from') && DATE_RE.test(q.get('from'))) add('t.date >= ?', q.get('from'));
  if (q.get('to') && DATE_RE.test(q.get('to'))) add('t.date <= ?', q.get('to'));
  if (q.get('invoice') && MONTH_RE.test(q.get('invoice'))) add('t.invoice = ?', q.get('invoice'));
  if (q.get('transfers') === '0') add('t.transfer = 0');

  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Number(q.get('limit')) || 300, 1000);
  const offset = Math.max(Number(q.get('offset')) || 0, 0);

  const [list, totals] = await env.DB.batch([
    env.DB.prepare(
      `SELECT t.*, a.name AS account_name, a.kind AS account_kind, a.color AS account_color, a.currency AS account_currency
       FROM transactions t JOIN accounts a ON a.id = t.account_id ${w}
       ORDER BY t.date DESC, t.id DESC LIMIT ? OFFSET ?`
    ).bind(...args, limit, offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS count,
         COALESCE(SUM(CASE WHEN t.type = 'in' THEN t.amount END), 0) AS total_in,
         COALESCE(SUM(CASE WHEN t.type = 'out' THEN t.amount END), 0) AS total_out
       FROM transactions t JOIN accounts a ON a.id = t.account_id ${w}`
    ).bind(...args),
  ]);
  return { items: list.results, ...totals.results[0], limit, offset };
}

async function categories(env) {
  const { results } = await env.DB.prepare(
    `SELECT category AS name, COUNT(*) AS uses FROM transactions
     WHERE category IS NOT NULL AND transfer = 0 GROUP BY category ORDER BY uses DESC, name`
  ).all();
  return results;
}

// Painel inicial: contas, cartões e resumo do mês
async function summary(env, url) {
  const today = todayParam(url);
  const month = url.searchParams.get('month') && MONTH_RE.test(url.searchParams.get('month'))
    ? url.searchParams.get('month') : today.slice(0, 7);
  const from = `${month}-01`;
  const to = `${month}-${pad(daysInMonth(month))}`;
  const accounts = await listAccounts(env, today);

  const [tot, cats] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COALESCE(SUM(CASE WHEN type='in' THEN amount END),0) AS income,
              COALESCE(SUM(CASE WHEN type='out' THEN amount END),0) AS expense
       FROM transactions WHERE transfer = 0 AND date BETWEEN ? AND ?`
    ).bind(from, to),
    env.DB.prepare(
      `SELECT COALESCE(category, 'Sem categoria') AS name, SUM(amount) AS total
       FROM transactions WHERE transfer = 0 AND type = 'out' AND date BETWEEN ? AND ?
       GROUP BY 1 ORDER BY total DESC LIMIT 8`
    ).bind(from, to),
  ]);

  const banks = accounts.filter((a) => a.kind === 'bank' && !a.archived);
  return {
    today,
    month,
    accounts,
    total_balance: banks.reduce((s, a) => s + a.balance, 0),
    total_projected: banks.reduce((s, a) => s + a.projected_balance, 0),
    income: tot.results[0].income,
    expense: tot.results[0].expense,
    top_categories: cats.results,
  };
}

async function exportAll(env) {
  const [a, t, n] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM accounts ORDER BY id'),
    env.DB.prepare('SELECT * FROM transactions ORDER BY id'),
    env.DB.prepare('SELECT * FROM notes ORDER BY id'),
  ]);
  return { exported_at: new Date().toISOString(), accounts: a.results, transactions: t.results, notes: n.results };
}

// ───────────────────────── post-its ─────────────────────────

const NOTE_COLORS = ['yellow', 'pink', 'green', 'blue'];

async function listNotes(env) {
  const { results } = await env.DB.prepare('SELECT * FROM notes ORDER BY id').all();
  return results;
}

async function saveNote(env, id, b) {
  const cur = id ? await env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(Number(id)).first() : null;
  if (id && !cur) throw new HttpError(404, 'Post-it não encontrado');
  const content = b.content === undefined ? (cur?.content ?? '') : String(b.content ?? '');
  req(content.length <= 20000, 'Texto muito longo (máx. 20.000 caracteres)');
  const color = b.color === undefined ? (cur?.color ?? 'yellow') : b.color;
  req(NOTE_COLORS.includes(color), 'Cor inválida');
  if (cur) {
    await env.DB.prepare("UPDATE notes SET content = ?, color = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(content, color, cur.id).run();
    return env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(cur.id).first();
  }
  const res = await env.DB.prepare('INSERT INTO notes (content, color) VALUES (?, ?)').bind(content, color).run();
  return env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(res.meta.last_row_id).first();
}

async function deleteNote(env, id) {
  const r = await env.DB.prepare('DELETE FROM notes WHERE id = ?').bind(Number(id)).run();
  if (!r.meta.changes) throw new HttpError(404, 'Post-it não encontrado');
  return { ok: true };
}

// ───────────────────────── Login (senha única, guardada no D1) ─────────────────────────

const COOKIE = 'fin_session';
const SESSION_DAYS = 90;
const PBKDF2_ITERATIONS = 40000;   // limitado pelo tempo de CPU do plano gratuito
const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

const enc = new TextEncoder();
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hashPassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return toB64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}
const sha256 = async (s) => toB64(await crypto.subtle.digest('SHA-256', enc.encode(s)));

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function getCookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

const cookieHeader = (token, maxAge) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

async function currentSession(request, env) {
  const token = getCookie(request, COOKIE);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const h = await sha256(token);
  const row = await env.DB.prepare(
    "SELECT token_hash FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')"
  ).bind(h).first();
  return row ? h : null;
}

async function startSession(env, body = { ok: true }) {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')"),
    env.DB.prepare(`INSERT INTO sessions (token_hash, expires_at) VALUES (?, datetime('now', '+${SESSION_DAYS} days'))`)
      .bind(await sha256(token)),
  ]);
  return json(body, 200, { 'set-cookie': cookieHeader(token, SESSION_DAYS * 86400) });
}

function checkNewPassword(p) {
  req(typeof p === 'string' && p.length >= 8, 'A senha precisa ter pelo menos 8 caracteres');
  req(p.length <= 200, 'Senha muito longa');
}

async function verifyPassword(env, row, password) {
  if (row.locked_until && row.locked_until > new Date().toISOString()) {
    const min = Math.ceil((Date.parse(row.locked_until) - Date.now()) / 60000);
    throw new HttpError(429, `Muitas tentativas. Tente de novo em ${min} min.`);
  }
  const ok = typeof password === 'string'
    && safeEqual(await hashPassword(password, fromB64(row.salt), row.iterations), row.password_hash);
  if (ok) {
    if (row.failed_attempts) await env.DB.prepare('UPDATE auth SET failed_attempts = 0, locked_until = NULL WHERE id = 1').run();
    return;
  }
  const fails = row.failed_attempts + 1;
  if (fails >= MAX_ATTEMPTS) {
    const until = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
    await env.DB.prepare('UPDATE auth SET failed_attempts = 0, locked_until = ? WHERE id = 1').bind(until).run();
    throw new HttpError(429, `Muitas tentativas. Login bloqueado por ${LOCK_MINUTES} min.`);
  }
  await env.DB.prepare('UPDATE auth SET failed_attempts = ? WHERE id = 1').bind(fails).run();
  throw new HttpError(401, 'Senha incorreta');
}

async function authRoute(request, env, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = request.method;
  const row = await env.DB.prepare('SELECT * FROM auth WHERE id = 1').first();

  if (p === '/api/auth/status' && m === 'GET') {
    return json({ configured: !!row, authenticated: !!(await currentSession(request, env)) });
  }

  // Primeiro acesso: cria a senha (só funciona enquanto não existir nenhuma)
  if (p === '/api/auth/setup' && m === 'POST') {
    if (row) throw new HttpError(409, 'A senha já foi criada');
    const { password } = await readBody(request);
    checkNewPassword(password);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    try {
      await env.DB.prepare('INSERT INTO auth (id, password_hash, salt, iterations) VALUES (1, ?, ?, ?)')
        .bind(await hashPassword(password, salt, PBKDF2_ITERATIONS), toB64(salt), PBKDF2_ITERATIONS).run();
    } catch {
      throw new HttpError(409, 'A senha já foi criada');
    }
    return startSession(env);
  }

  if (p === '/api/auth/login' && m === 'POST') {
    if (!row) throw new HttpError(409, 'Crie uma senha primeiro');
    const { password } = await readBody(request);
    await verifyPassword(env, row, password);
    return startSession(env);
  }

  if (p === '/api/auth/logout' && m === 'POST') {
    const s = await currentSession(request, env);
    if (s) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s).run();
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader('', 0) });
  }

  // Trocar senha: encerra as outras sessões (outros aparelhos)
  if (p === '/api/auth/password' && m === 'POST') {
    const s = await currentSession(request, env);
    if (!s) throw new HttpError(401, 'Faça login para continuar');
    const { current, password } = await readBody(request);
    await verifyPassword(env, row, current);
    checkNewPassword(password);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    await env.DB.batch([
      env.DB.prepare('UPDATE auth SET password_hash = ?, salt = ?, iterations = ? WHERE id = 1')
        .bind(await hashPassword(password, salt, PBKDF2_ITERATIONS), toB64(salt), PBKDF2_ITERATIONS),
      env.DB.prepare('DELETE FROM sessions WHERE token_hash <> ?').bind(s),
    ]);
    return json({ ok: true });
  }

  throw new HttpError(404, 'Rota não encontrada');
}

// ───────────────────────── importação de CSV ─────────────────────────
// O app lê o CSV no navegador e envia as linhas já interpretadas. Aqui validamos tudo,
// pulamos o que já existe no banco (se pedido) e gravamos numa única importação.

const MAX_IMPORT_ROWS = 5000;
const IMPORT_CHUNK = 400;   // linhas por comando (o JSON vai como um único parâmetro)

const dupKey = (r) => `${r.account_id}|${r.date}|${r.type}|${r.foreign_amount ?? r.amount}|${String(r.description).trim().toLowerCase()}`;

async function importTransactions(env, b) {
  const rows = b.rows;
  req(Array.isArray(rows) && rows.length > 0, 'Nenhuma linha para importar');
  req(rows.length <= MAX_IMPORT_ROWS, `Máximo de ${MAX_IMPORT_ROWS} linhas por importação`);

  const { results: accs } = await env.DB.prepare('SELECT * FROM accounts').all();
  const byId = new Map(accs.map((a) => [a.id, a]));

  const clean = [];
  const errors = [];
  rows.forEach((raw, i) => {
    try {
      const acc = byId.get(Number(raw.account_id));
      if (!acc) throw new HttpError(400, 'Conta ou cartão não encontrado');
      const fx = resolveFx(acc, raw);
      const t = validateTx({ ...raw, amount: fx.amount });
      clean.push({
        account_id: acc.id, type: t.type, amount: t.amount, foreign_amount: fx.foreign_amount, fx_rate: fx.fx_rate,
        description: t.description,
        category: t.category, date: t.date, note: t.note,
        invoice: acc.kind === 'card' ? (t.invoice || invoiceFor(t.date, acc.closing_day, acc.due_day)) : null,
        line: raw.line ?? i + 1,
      });
    } catch (e) {
      errors.push({ line: raw?.line ?? i + 1, error: e.message });
    }
  });
  if (errors.length) {
    return json({ error: `${errors.length} linha${errors.length === 1 ? '' : 's'} com erro. Nada foi importado.`, errors: errors.slice(0, 50) }, 400);
  }

  // Duplicados: compara com o que já existe no banco (mesma conta, data, tipo, valor e descrição).
  // Linhas repetidas dentro do próprio CSV são mantidas, a menos que o banco já tenha a mesma quantidade.
  let toInsert = clean;
  let skipped = 0;
  if (b.skip_duplicates !== false) {
    const ids = [...new Set(clean.map((r) => r.account_id))];
    const dates = clean.map((r) => r.date).sort();
    const { results: existing } = await env.DB.prepare(
      `SELECT account_id, date, type, amount, foreign_amount, description FROM transactions
       WHERE account_id IN (${ids.map(() => '?').join(',')}) AND date BETWEEN ? AND ?`
    ).bind(...ids, dates[0], dates[dates.length - 1]).all();
    const counts = new Map();
    for (const e of existing) counts.set(dupKey(e), (counts.get(dupKey(e)) || 0) + 1);
    toInsert = clean.filter((r) => {
      const k = dupKey(r);
      const c = counts.get(k) || 0;
      if (c > 0) { counts.set(k, c - 1); skipped++; return false; }
      return true;
    });
  }

  const importId = crypto.randomUUID();
  if (toInsert.length) {
    const sql = `INSERT INTO transactions (account_id, type, amount, description, category, date, invoice, note, import_id,
        foreign_amount, fx_rate)
      SELECT json_extract(value, '$.account_id'), json_extract(value, '$.type'), json_extract(value, '$.amount'),
             json_extract(value, '$.description'), json_extract(value, '$.category'), json_extract(value, '$.date'),
             json_extract(value, '$.invoice'), json_extract(value, '$.note'), ?,
             json_extract(value, '$.foreign_amount'), json_extract(value, '$.fx_rate')
      FROM json_each(?) ORDER BY CAST(key AS INTEGER)`;
    const stmts = [];
    for (let i = 0; i < toInsert.length; i += IMPORT_CHUNK) {
      const chunk = toInsert.slice(i, i + IMPORT_CHUNK).map(({ line, ...r }) => r);
      stmts.push(env.DB.prepare(sql).bind(importId, JSON.stringify(chunk)));
    }
    await env.DB.batch(stmts);
  }
  return json({ import_id: toInsert.length ? importId : null, inserted: toInsert.length, skipped }, 201);
}

async function undoImport(env, id) {
  const r = await env.DB.prepare('DELETE FROM transactions WHERE import_id = ?').bind(id).run();
  if (!r.meta.changes) throw new HttpError(404, 'Importação não encontrada (talvez já tenha sido desfeita)');
  return { ok: true, deleted: r.meta.changes };
}
