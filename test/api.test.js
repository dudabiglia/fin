// Testes da API: `npm test` (requer Node 22.5+)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import worker, { invoiceFor, addMonths } from '../src/index.js';
import { createD1 } from './d1-mock.js';

const MIG = fileURLToPath(new URL('../migrations', import.meta.url));
const TODAY = '2026-11-22';

function client(env) {
  let cookie = '';
  const api = async (method, path, body) => {
    const sep = path.includes('?') ? '&' : '?';
    const res = await worker.fetch(new Request(`https://x.test${path}${sep}today=${TODAY}`, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    }), env);
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const data = await res.json();
    if (res.status >= 400) { const e = new Error(data.error); e.status = res.status; throw e; }
    return data;
  };
  api.cookie = () => cookie;
  api.setCookie = (c) => { cookie = c; };
  return api;
}

test('cálculo de fatura (nome = mês do fechamento)', () => {
  // fecha dia 3: até dia 2 fica na fatura do mês; a partir do dia 3, na do mês seguinte
  assert.equal(invoiceFor('2026-11-02', 3, 10), '2026-11');
  assert.equal(invoiceFor('2026-11-03', 3, 10), '2026-12');
  // fecha dia 30, vence dia 9 (do mês seguinte)
  assert.equal(invoiceFor('2026-11-22', 30, 9), '2026-11');
  assert.equal(invoiceFor('2026-11-30', 30, 9), '2026-12');
  assert.equal(invoiceFor('2026-12-28', 25, 5), '2027-01');
  // fechamento 31 em mês de 30 dias
  assert.equal(invoiceFor('2026-11-30', 31, 10), '2026-12');
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2027-01', -1), '2026-12');
});

test('fluxo completo', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });

  const nubank = await api('POST', '/api/accounts', { name: 'Nubank', kind: 'bank', initial_balance: 100000 });
  const itau = await api('POST', '/api/accounts', { name: 'Itaú', kind: 'bank' });
  const card = await api('POST', '/api/accounts', { name: 'Visa', kind: 'card', credit_limit: 500000, closing_day: 25, due_day: 5 });
  assert.equal(card.kind, 'card');

  await assert.rejects(api('POST', '/api/accounts', { name: 'X', kind: 'card', closing_day: 40, due_day: 5 }), /fechamento/);

  // lançamentos em conta
  await api('POST', '/api/transactions', { account_id: nubank.id, type: 'in', amount: 500000, description: 'Salário', category: 'Salário', date: '2026-11-05' });
  await api('POST', '/api/transactions', { account_id: nubank.id, type: 'out', amount: 12345, description: 'Mercado Extra', category: 'Mercado', date: '2026-11-10' });
  await api('POST', '/api/transactions', { account_id: nubank.id, type: 'out', amount: 5000, description: 'Futuro', category: 'Outros', date: '2026-11-30' });

  // compra parcelada no cartão: 3x de R$ 100,00 (R$ 300,01 → 100,03 + 100,00 + 100,00... confere resto)
  const p = await api('POST', '/api/transactions', { account_id: card.id, type: 'out', amount: 30001, description: 'Fone', category: 'Compras', date: '2026-11-20', installments: 3 });
  assert.equal(p.installment, 1);
  assert.equal(p.invoice, '2026-11');
  await api('POST', '/api/transactions', { account_id: card.id, type: 'out', amount: 4990, description: 'Netflix', category: 'Assinaturas', date: '2026-11-26' });

  const s = await api('GET', '/api/summary');
  const nb = s.accounts.find((a) => a.id === nubank.id);
  assert.equal(nb.balance, 100000 + 500000 - 12345);           // até hoje
  assert.equal(nb.projected_balance, 100000 + 500000 - 12345 - 5000);
  const vc = s.accounts.find((a) => a.id === card.id);
  assert.equal(vc.current_invoice, '2026-11');
  assert.equal(vc.current_invoice_total, 10001);
  assert.equal(vc.outstanding, 30001 + 4990);
  assert.equal(vc.available_limit, 500000 - 34991);
  assert.equal(vc.closing_date, '2026-11-25');
  assert.equal(vc.due_date, '2026-12-05');
  assert.equal(s.expense, 12345 + 5000 + 30001 + 4990);
  assert.equal(s.income, 500000);

  // faturas (sem parâmetro: fatura do mês atual)
  assert.equal((await api('GET', `/api/accounts/${card.id}/invoice`)).invoice, '2026-11');
  let inv = await api('GET', `/api/accounts/${card.id}/invoice?invoice=2026-12`);
  assert.equal(inv.total, 10000 + 4990);
  assert.deepEqual(inv.items.map((i) => i.installment).filter(Boolean), [2]);
  inv = await api('GET', `/api/accounts/${card.id}/invoice?invoice=2027-01`);
  assert.equal(inv.total, 10000);

  // pagar a fatura de novembro (vence 05/12) com a conta Nubank
  await api('POST', '/api/transfers', { from_id: nubank.id, to_id: card.id, amount: 10001, date: '2026-12-05', invoice: '2026-11' });
  inv = await api('GET', `/api/accounts/${card.id}/invoice?invoice=2026-11`);
  assert.equal(inv.total, 0);
  assert.equal(inv.paid, true);
  assert.equal(inv.amount_due, 10001);

  // transferência entre contas não conta como despesa/receita
  await api('POST', '/api/transfers', { from_id: nubank.id, to_id: itau.id, amount: 20000, date: '2026-11-15' });
  const s2 = await api('GET', '/api/summary');
  assert.equal(s2.expense, s.expense);
  assert.equal(s2.accounts.find((a) => a.id === itau.id).balance, 20000);

  // extrato mensal
  const st = await api('GET', `/api/accounts/${nubank.id}/statement?month=2026-11`);
  assert.equal(st.opening_balance, 100000);
  assert.equal(st.closing_balance, 100000 + 500000 - 12345 - 5000 - 20000);
  assert.equal(st.items[0].description, 'Futuro'); // mais recente primeiro
  const dec = await api('GET', `/api/accounts/${nubank.id}/statement?month=2026-12`);
  assert.equal(dec.opening_balance, st.closing_balance);
  assert.equal(dec.closing_balance, st.closing_balance - 10001);

  // busca
  let r = await api('GET', '/api/transactions?q=merc');
  assert.equal(r.count, 1);
  assert.equal(r.items[0].account_name, 'Nubank');
  r = await api('GET', '/api/transactions?type=out&transfers=0&from=2026-11-01&to=2026-11-30');
  assert.equal(r.total_out, 12345 + 5000 + 30001 + 4990); // as 3 parcelas mantêm a data da compra
  r = await api('GET', `/api/transactions?account_id=${card.id}&invoice=2026-12`);
  assert.equal(r.count, 2);
  r = await api('GET', '/api/transactions?category=Compras');
  assert.equal(r.count, 3);

  // editar e excluir
  const merc = (await api('GET', '/api/transactions?q=Mercado')).items[0];
  const ed = await api('PUT', `/api/transactions/${merc.id}`, { amount: 20000, category: 'Alimentação' });
  assert.equal(ed.amount, 20000);
  assert.equal(ed.description, 'Mercado Extra');
  // mover compra do cartão para outra data recalcula a fatura
  const net = (await api('GET', '/api/transactions?q=Netflix')).items[0];
  const moved = await api('PUT', `/api/transactions/${net.id}`, { date: '2026-11-10' });
  assert.equal(moved.invoice, '2026-11');
  const forced = await api('PUT', `/api/transactions/${net.id}`, { invoice: '2027-03' });
  assert.equal(forced.invoice, '2027-03');

  // transferência não editável; excluir um lado apaga os dois
  const tr = (await api('GET', `/api/transactions?account_id=${itau.id}`)).items[0];
  await assert.rejects(api('PUT', `/api/transactions/${tr.id}`, { amount: 1 }), /Transferências/);
  const del = await api('DELETE', `/api/transactions/${tr.id}`);
  assert.equal(del.deleted, 2);

  // excluir todas as parcelas
  const parc = (await api('GET', '/api/transactions?q=Fone')).items[0];
  assert.equal((await api('DELETE', `/api/transactions/${parc.id}?all=1`)).deleted, 3);

  const cats = await api('GET', '/api/categories');
  assert.ok(cats.some((c) => c.name === 'Salário'));
  assert.ok(!cats.some((c) => c.name === 'Transferência'));

  // validações
  await assert.rejects(api('POST', '/api/transactions', { account_id: nubank.id, type: 'out', amount: 0, description: 'x', date: '2026-11-01' }), /maior que zero/);
  await assert.rejects(api('POST', '/api/transactions', { account_id: 999, type: 'out', amount: 1, description: 'x', date: '2026-11-01' }), (e) => e.status === 404);

  // excluir conta
  await api('DELETE', `/api/accounts/${itau.id}`);
  const exp = await api('GET', '/api/export');
  assert.equal(exp.accounts.length, 2);
});

test('login com senha', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);

  // sem senha criada: nada da API funciona
  assert.deepEqual(await api('GET', '/api/auth/status'), { configured: false, authenticated: false });
  await assert.rejects(api('GET', '/api/accounts'), (e) => e.status === 401);
  await assert.rejects(api('POST', '/api/auth/login', { password: 'x' }), (e) => e.status === 409);
  await assert.rejects(api('POST', '/api/auth/setup', { password: 'curta' }), /8 caracteres/);

  // primeiro acesso cria a senha e já entra
  await api('POST', '/api/auth/setup', { password: 'senha-forte-1' });
  assert.match(api.cookie(), /^fin_session=[0-9a-f]{64}$/);
  assert.deepEqual(await api('GET', '/api/auth/status'), { configured: true, authenticated: true });
  assert.deepEqual(await api('GET', '/api/accounts'), []);

  // ninguém mais consegue "criar" a senha
  const stranger = client(env);
  await assert.rejects(stranger('POST', '/api/auth/setup', { password: 'outra-senha-1' }), (e) => e.status === 409);
  await assert.rejects(stranger('GET', '/api/accounts'), (e) => e.status === 401);
  stranger.setCookie('fin_session=' + 'a'.repeat(64));
  await assert.rejects(stranger('GET', '/api/accounts'), (e) => e.status === 401);

  // sair invalida a sessão
  const old = api.cookie();
  await api('POST', '/api/auth/logout');
  assert.equal(api.cookie(), '');
  api.setCookie(old);
  await assert.rejects(api('GET', '/api/accounts'), (e) => e.status === 401);

  // login errado / certo
  const c = client(env);
  await assert.rejects(c('POST', '/api/auth/login', { password: 'errada' }), /incorreta/);
  await c('POST', '/api/auth/login', { password: 'senha-forte-1' });
  assert.deepEqual(await c('GET', '/api/accounts'), []);

  // troca de senha derruba as outras sessões
  const other = client(env);
  await other('POST', '/api/auth/login', { password: 'senha-forte-1' });
  await assert.rejects(c('POST', '/api/auth/password', { current: 'errada', password: 'nova-senha-1' }), /incorreta/);
  await c('POST', '/api/auth/password', { current: 'senha-forte-1', password: 'nova-senha-1' });
  await assert.rejects(other('GET', '/api/accounts'), (e) => e.status === 401);
  assert.deepEqual(await c('GET', '/api/accounts'), []);
  await assert.rejects(client(env)('POST', '/api/auth/login', { password: 'senha-forte-1' }), /incorreta/);

  // bloqueio após 5 tentativas erradas seguidas (a tentativa logo acima já foi a 1ª)
  const bad = client(env);
  for (let i = 0; i < 3; i++) await assert.rejects(bad('POST', '/api/auth/login', { password: 'x' }), (e) => e.status === 401);
  await assert.rejects(bad('POST', '/api/auth/login', { password: 'x' }), (e) => e.status === 429);
  await assert.rejects(bad('POST', '/api/auth/login', { password: 'nova-senha-1' }), (e) => e.status === 429);
});

test('post-its', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await assert.rejects(api('GET', '/api/notes'), (e) => e.status === 401);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });
  assert.deepEqual(await api('GET', '/api/notes'), []);
  const n = await api('POST', '/api/notes', {});
  assert.equal(n.content, '');
  assert.equal(n.color, 'yellow');
  const u = await api('PUT', `/api/notes/${n.id}`, { content: 'Pagar IPTU\nLigar banco' });
  assert.equal(u.content, 'Pagar IPTU\nLigar banco');
  assert.equal(u.color, 'yellow');
  assert.equal((await api('PUT', `/api/notes/${n.id}`, { color: 'pink' })).content, 'Pagar IPTU\nLigar banco');
  await assert.rejects(api('PUT', `/api/notes/${n.id}`, { color: 'roxo' }), /Cor/);
  await api('POST', '/api/notes', { content: 'segundo', color: 'blue' });
  assert.equal((await api('GET', '/api/notes')).length, 2);
  assert.equal((await api('GET', '/api/export')).notes.length, 2);
  await api('DELETE', `/api/notes/${n.id}`);
  await assert.rejects(api('DELETE', `/api/notes/${n.id}`), (e) => e.status === 404);
  assert.equal((await api('GET', '/api/notes')).length, 1);
});

test('importação de CSV', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });
  const bank = await api('POST', '/api/accounts', { name: 'Nubank', kind: 'bank' });
  const card = await api('POST', '/api/accounts', { name: 'Visa', kind: 'card', closing_day: 30, due_day: 9 });

  // já existe um lançamento igual a uma das linhas
  await api('POST', '/api/transactions', { account_id: bank.id, type: 'out', amount: 1890, description: 'Padaria', date: '2026-11-03' });

  const rows = [
    { line: 2, account_id: bank.id, type: 'out', amount: 1890, description: 'padaria ', date: '2026-11-03' },   // duplicado
    { line: 3, account_id: bank.id, type: 'out', amount: 1890, description: 'Padaria', date: '2026-11-03' },    // 2º igual no CSV: entra
    { line: 4, account_id: bank.id, type: 'in', amount: 500000, description: 'Salário', category: 'Salário', date: '2026-11-05' },
    { line: 5, account_id: card.id, type: 'out', amount: 4990, description: 'Netflix', category: 'Assinaturas', date: '2026-11-30' },
    { line: 6, account_id: card.id, type: 'out', amount: 12000, description: 'Loja', date: '2026-11-10', invoice: '2027-01' },
  ];
  const r = await api('POST', '/api/import', { rows });
  assert.equal(r.inserted, 4);
  assert.equal(r.skipped, 1);
  assert.match(r.import_id, /^[0-9a-f-]{36}$/);

  const all = await api('GET', '/api/transactions');
  assert.equal(all.count, 5);
  const net = all.items.find((t) => t.description === 'Netflix');
  assert.equal(net.invoice, '2026-12');          // calculada pelo fechamento (30/11 → dezembro)
  assert.equal(all.items.find((t) => t.description === 'Loja').invoice, '2027-01');   // respeita a fatura do CSV
  assert.equal(all.items.find((t) => t.description === 'Salário').category, 'Salário');

  // reimportar o mesmo arquivo não duplica nada
  const again = await api('POST', '/api/import', { rows });
  assert.equal(again.inserted, 0);
  assert.equal(again.skipped, 5);
  assert.equal(again.import_id, null);

  // sem pular duplicados, entra tudo
  const forced = await api('POST', '/api/import', { rows: rows.slice(0, 1), skip_duplicates: false });
  assert.equal(forced.inserted, 1);

  // erros: nada é gravado, e as linhas com problema são informadas
  await assert.rejects(api('POST', '/api/import', { rows: [
    { line: 2, account_id: bank.id, type: 'out', amount: 100, description: 'ok', date: '2026-11-01' },
    { line: 3, account_id: bank.id, type: 'out', amount: 0, description: 'zero', date: '2026-11-01' },
    { line: 4, account_id: 999, type: 'out', amount: 100, description: 'x', date: '2026-11-01' },
    { line: 5, account_id: bank.id, type: 'out', amount: 100, description: 'data', date: '01/11/2026' },
  ] }), /3 linhas com erro/);
  assert.equal((await api('GET', '/api/transactions')).count, 6);
  await assert.rejects(api('POST', '/api/import', { rows: [] }), /Nenhuma linha/);

  // importação grande (vários lotes)
  const big = Array.from({ length: 1234 }, (_, i) => ({ account_id: bank.id, type: 'out', amount: 100 + i, description: `Item ${i}`, date: '2026-10-15' }));
  const bigR = await api('POST', '/api/import', { rows: big });
  assert.equal(bigR.inserted, 1234);
  assert.equal((await api('GET', '/api/transactions?q=Item%201233')).items[0].amount, 1333);

  // desfazer
  const undo = await api('DELETE', `/api/imports/${bigR.import_id}`);
  assert.equal(undo.deleted, 1234);
  await assert.rejects(api('DELETE', `/api/imports/${bigR.import_id}`), (e) => e.status === 404);
  assert.equal((await api('GET', '/api/transactions')).count, 6);
});

test('contas internacionais (EUR/USD)', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });
  const brl = await api('POST', '/api/accounts', { name: 'Nubank', kind: 'bank', initial_balance: 1000000 });
  const eur = await api('POST', '/api/accounts', { name: 'Wise', kind: 'bank', currency: 'EUR', initial_balance_foreign: 10000, initial_fx_rate: 6.2 });
  assert.equal(eur.currency, 'EUR');
  assert.equal(eur.initial_balance_foreign, 10000);
  assert.equal(eur.initial_balance, 62000);                     // € 100 × 6,20
  const usdCard = await api('POST', '/api/accounts', { name: 'Nomad Card', kind: 'card', currency: 'USD', closing_day: 30, due_day: 9, credit_limit: 200000 });
  await assert.rejects(api('POST', '/api/accounts', { name: 'X', kind: 'bank', currency: 'JPY' }), /Moeda/);

  // valor na moeda + taxa → R$ calculado
  const a = await api('POST', '/api/transactions', { account_id: eur.id, type: 'out', foreign_amount: 1250, fx_rate: 6.18, description: 'Café em Madri', date: '2026-12-01' });
  assert.equal(a.foreign_amount, 1250);
  assert.equal(a.fx_rate, 6.18);
  assert.equal(a.amount, 7725);                                   // € 12,50 × 6,18 = R$ 77,25
  assert.equal(a.account_currency, 'EUR');
  // valor na moeda + R$ cobrado → taxa calculada
  const b = await api('POST', '/api/transactions', { account_id: eur.id, type: 'out', foreign_amount: 3390, amount: 21047, description: 'Metrô', date: '2026-12-02' });
  assert.equal(b.amount, 21047);
  assert.equal(b.fx_rate, 6.208555);
  // os três, consistentes: mantém a taxa informada
  const c = await api('POST', '/api/transactions', { account_id: eur.id, type: 'in', foreign_amount: 1000, amount: 6150, fx_rate: 6.15, description: 'Reembolso', date: '2026-12-02' });
  assert.equal(c.fx_rate, 6.15);
  await assert.rejects(api('POST', '/api/transactions', { account_id: eur.id, type: 'out', foreign_amount: 100, description: 'x', date: '2026-12-01' }), /taxa de câmbio ou o valor em R\$/);
  await assert.rejects(api('POST', '/api/transactions', { account_id: eur.id, type: 'out', amount: 100, description: 'x', date: '2026-12-01' }), /valor em EUR/);
  // conta em reais ignora moeda/taxa
  const d = await api('POST', '/api/transactions', { account_id: brl.id, type: 'out', amount: 5000, foreign_amount: 1, fx_rate: 9, description: 'Padaria', date: '2026-12-01' });
  assert.equal(d.foreign_amount, null);
  assert.equal(d.fx_rate, null);

  // editar só a descrição mantém tudo; editar o valor na moeda usa a mesma taxa
  assert.equal((await api('PUT', `/api/transactions/${b.id}`, { description: 'Metrô 10 viagens' })).amount, 21047);
  const b2 = await api('PUT', `/api/transactions/${b.id}`, { foreign_amount: 3500 });
  assert.equal(b2.fx_rate, 6.208555);
  assert.equal(b2.amount, Math.round(3500 * 6.208555));
  const a2 = await api('PUT', `/api/transactions/${a.id}`, { fx_rate: 6.3 });
  assert.equal(a2.amount, 7875);

  // saldos na moeda e em reais
  let accs = await api('GET', '/api/accounts');
  const w = accs.find((x) => x.id === eur.id);
  assert.equal(w.balance_foreign, 10000);                               // "hoje" nos testes é 22/11: só o saldo inicial
  assert.equal(w.projected_balance_foreign, 10000 - 1250 - 3500 + 1000);   // € 62,50 com os lançamentos de dezembro
  assert.equal(w.projected_balance, 62000 - 7875 - b2.amount + 6150);
  assert.equal(accs.find((x) => x.id === brl.id).balance_foreign, undefined);

  // remessa: R$ 1.000 saem do Nubank e chegam € 160 no Wise
  await api('POST', '/api/transfers', { from_id: brl.id, to_id: eur.id, amount: 100000, to_foreign_amount: 16000, date: '2026-12-03' });
  await assert.rejects(api('POST', '/api/transfers', { from_id: brl.id, to_id: eur.id, amount: 100, date: '2026-12-03' }), /EUR recebido/);
  const st = await api('GET', `/api/accounts/${eur.id}/statement?month=2026-12`);
  assert.equal(st.opening_balance_foreign, 10000);
  assert.equal(st.closing_balance_foreign, 6250 + 16000);
  assert.equal(st.items[0].fx_rate, 6.25);                         // 1000 / 160
  assert.equal(st.items[0].running_balance_foreign, 22250);

  // cartão em dólar: compra parcelada divide moeda e R$
  const p = await api('POST', '/api/transactions', { account_id: usdCard.id, type: 'out', foreign_amount: 30001, fx_rate: 5.5, description: 'Notebook', date: '2026-12-05', installments: 3 });
  assert.equal(p.foreign_amount, 10001);
  const inv = await api('GET', `/api/accounts/${usdCard.id}/invoice?invoice=2026-12`);
  assert.equal(inv.total_foreign, 10001);
  assert.equal(inv.available_limit, 200000 - 30001);               // limite em US$
  accs = await api('GET', '/api/accounts');
  const nc = accs.find((x) => x.id === usdCard.id);
  assert.equal(nc.current_invoice_total_foreign, 0);               // fatura atual (nov) vazia nos testes
  assert.equal(nc.outstanding_foreign, 30001);
  assert.equal(nc.available_limit, 200000 - 30001);

  // trocar a moeda: só sem lançamentos
  await assert.rejects(api('PUT', `/api/accounts/${eur.id}`, { name: 'Wise', currency: 'USD' }), /trocar a moeda/);

  // importação para conta em euro: valor na moeda + taxa
  const r = await api('POST', '/api/import', { rows: [
    { line: 2, account_id: eur.id, type: 'out', foreign_amount: 890, fx_rate: 6.2, description: 'Museu', date: '2026-12-04' },
    { line: 3, account_id: eur.id, type: 'out', foreign_amount: 450, amount: 2800, description: 'Churros', date: '2026-12-04' },
  ] });
  assert.equal(r.inserted, 2);
  const again = await api('POST', '/api/import', { rows: [
    { line: 2, account_id: eur.id, type: 'out', foreign_amount: 890, fx_rate: 6.3, description: 'Museu', date: '2026-12-04' },
  ] });
  assert.equal(again.skipped, 1);                                    // duplicado pelo valor na moeda
  const churros = (await api('GET', '/api/transactions?q=Churros')).items[0];
  assert.equal(churros.amount, 2800);
  assert.equal(churros.account_currency, 'EUR');
});
