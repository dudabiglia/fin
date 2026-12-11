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

test('contas com múltiplas moedas', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });
  const brl = await api('POST', '/api/accounts', { name: 'Nubank', kind: 'bank', initial_balance: 1000000 });
  // conta normal não aceita outra moeda
  await assert.rejects(api('POST', '/api/transactions', { account_id: brl.id, type: 'out', currency: 'EUR', foreign_amount: 100, fx_rate: 6, description: 'x', date: '2026-11-01' }), /só em reais/);

  // Wise: R$ 500 + € 100 (taxa 6,20 só para o saldo inicial) + US$ 0
  const wise = await api('POST', '/api/accounts', {
    name: 'Wise', kind: 'bank', multi_currency: true, initial_balance: 50000,
    initial_balances: { EUR: { amount: 10000, rate: 6.2 }, USD: { amount: 0 } },
  });
  assert.equal(wise.multi_currency, 1);
  assert.deepEqual(JSON.parse(wise.initial_balances), { EUR: { amount: 10000, brl: 62000 } });
  await assert.rejects(api('POST', '/api/accounts', { name: 'C', kind: 'card', multi_currency: true, closing_day: 1, due_day: 9 }), /só em reais/);

  // lançamentos em moedas diferentes, cada um com sua taxa
  const cafe = await api('POST', '/api/transactions', { account_id: wise.id, type: 'out', currency: 'EUR', foreign_amount: 1250, fx_rate: 6.18, description: 'Café', date: '2026-11-10' });
  assert.equal(cafe.currency, 'EUR');
  assert.equal(cafe.amount, 7725);
  const metro = await api('POST', '/api/transactions', { account_id: wise.id, type: 'out', currency: 'EUR', foreign_amount: 3390, amount: 21047, description: 'Metrô', date: '2026-11-11' });
  assert.equal(metro.fx_rate, 6.208555);
  const pix = await api('POST', '/api/transactions', { account_id: wise.id, type: 'out', amount: 2000, description: 'Pix', date: '2026-11-11' });
  assert.equal(pix.currency, null);
  assert.equal(pix.foreign_amount, null);
  await assert.rejects(api('POST', '/api/transactions', { account_id: wise.id, type: 'out', currency: 'EUR', foreign_amount: 100, description: 'x', date: '2026-11-01' }), /taxa de câmbio ou o valor em R\$/);
  await assert.rejects(api('POST', '/api/transactions', { account_id: wise.id, type: 'out', currency: 'JPY', amount: 100, description: 'x', date: '2026-11-01' }), /Moeda/);

  // editar só a descrição mantém os valores; mudar a moeda para real limpa o câmbio
  assert.equal((await api('PUT', `/api/transactions/${metro.id}`, { description: 'Metrô 10x' })).amount, 21047);
  const toBrl = await api('PUT', `/api/transactions/${pix.id}`, { amount: 2500 });
  assert.equal(toBrl.amount, 2500);

  // converter dentro da conta: R$ 1.000 → € 160 (taxa 6,25)
  const ex1 = await api('POST', '/api/exchanges', { account_id: wise.id, from_currency: 'BRL', from_amount: 100000, to_currency: 'EUR', to_amount: 16000, date: '2026-11-12' });
  assert.equal(ex1.rate, 6.25);
  await assert.rejects(api('POST', '/api/exchanges', { account_id: brl.id, from_currency: 'BRL', from_amount: 1, to_currency: 'EUR', to_amount: 1, date: '2026-11-12' }), /Múltiplas moedas/);
  await assert.rejects(api('POST', '/api/exchanges', { account_id: wise.id, from_currency: 'EUR', from_amount: 1, to_currency: 'EUR', to_amount: 1, date: '2026-11-12' }), /diferentes/);

  // € 50 → US$ 54: valor em R$ pelo custo médio do saldo em euro
  // saldo € até 13/11: 100 − 12,50 − 33,90 + 160 = 213,60 €  |  em R$: 620 − 77,25 − 210,47 + 1000 = 1332,28
  const ex2 = await api('POST', '/api/exchanges', { account_id: wise.id, from_currency: 'EUR', from_amount: 5000, to_currency: 'USD', to_amount: 5400, date: '2026-11-13' });
  assert.equal(ex2.amount, Math.round(5000 * (133228 / 21360)));
  assert.equal(ex2.rate, 1.08);

  // saldos por moeda e total em R$
  const w = (await api('GET', '/api/accounts')).find((a) => a.id === wise.id);
  const by = Object.fromEntries(w.balances.map((p) => [p.currency, p]));
  assert.equal(by.BRL.balance, 50000 - 2500 - 100000);              // R$ −525,00
  assert.equal(by.EUR.balance, 10000 - 1250 - 3390 + 16000 - 5000);    // € 163,60
  assert.equal(by.USD.balance, 5400);                                  // US$ 54,00
  assert.equal(by.USD.brl, ex2.amount);
  assert.equal(w.balance, by.BRL.brl + by.EUR.brl + by.USD.brl);       // conversões não mudam o total em R$
  assert.equal(w.balance, 50000 + 62000 - 2500 - 7725 - 21047);

  // extrato: entradas/saídas ignoram conversões; saldo corrente na moeda de cada lançamento
  const st = await api('GET', `/api/accounts/${wise.id}/statement?month=2026-11`);
  assert.equal(st.expense, 2500 + 7725 + 21047);
  assert.equal(st.income, 0);
  const stBy = Object.fromEntries(st.balances.map((p) => [p.currency, p]));
  assert.equal(stBy.EUR.opening, 10000);
  assert.equal(stBy.EUR.closing, 16360);
  const usdIn = st.items.find((t) => t.currency === 'USD');
  assert.equal(usdIn.running_balance_currency, 5400);
  // as conversões não entram nas receitas/despesas do mês
  const sum = await api('GET', '/api/summary?month=2026-11');
  assert.equal(sum.income, 0);

  // transferência: R$ do Nubank → € na Wise
  await api('POST', '/api/transfers', { from_id: brl.id, to_id: wise.id, to_currency: 'EUR', amount: 62000, to_foreign_amount: 10000, date: '2026-11-14' });
  await assert.rejects(api('POST', '/api/transfers', { from_id: wise.id, to_id: brl.id, from_currency: 'EUR', amount: 100, date: '2026-11-14' }), /EUR enviado/);
  await assert.rejects(api('POST', '/api/transfers', { from_id: brl.id, to_id: wise.id, from_currency: 'EUR', from_foreign_amount: 1, amount: 100, date: '2026-11-14' }), /só em reais/);
  const w2 = (await api('GET', '/api/accounts')).find((a) => a.id === wise.id);
  assert.equal(w2.balances.find((p) => p.currency === 'EUR').balance, 16360 + 10000);

  // não dá para desligar "múltiplas moedas" com lançamentos em € ou US$
  await assert.rejects(api('PUT', `/api/accounts/${wise.id}`, { name: 'Wise', multi_currency: false }), /desativar/);

  // importação com moeda por linha
  const r = await api('POST', '/api/import', { rows: [
    { line: 2, account_id: wise.id, type: 'out', currency: 'EUR', foreign_amount: 890, fx_rate: 6.2, description: 'Museu', date: '2026-11-15' },
    { line: 3, account_id: wise.id, type: 'out', currency: 'USD', foreign_amount: 450, amount: 2500, description: 'Uber NY', date: '2026-11-15' },
    { line: 4, account_id: wise.id, type: 'out', amount: 1000, description: 'Pix', date: '2026-11-15' },
  ] });
  assert.equal(r.inserted, 3);
  assert.equal((await api('POST', '/api/import', { rows: [
    { account_id: wise.id, type: 'out', currency: 'EUR', foreign_amount: 890, fx_rate: 6.5, description: 'Museu', date: '2026-11-15' },
  ] })).skipped, 1);
  const uber = (await api('GET', '/api/transactions?q=Uber')).items[0];
  assert.equal(uber.currency, 'USD');
  assert.equal(uber.account_multi, 1);
});

test('queries (SQL livre)', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await assert.rejects(api('POST', '/api/sql', { sql: 'select 1' }), (e) => e.status === 401);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });
  const acc = await api('POST', '/api/accounts', { name: 'Nubank', kind: 'bank' });
  await api('POST', '/api/transactions', { account_id: acc.id, type: 'out', amount: 1890, description: "Padaria do Zé's", date: '2026-11-03' });
  await api('POST', '/api/transactions', { account_id: acc.id, type: 'out', amount: 5000, description: 'Mercado', date: '2026-11-04' });

  // leitura: colunas na ordem, inclusive repetidas
  const r = await api('POST', '/api/sql', { sql: 'select t.id, a.id, t.description, t.amount / 100.0 as valor, null as nada from transactions t join accounts a on a.id = t.account_id order by t.id' });
  assert.deepEqual(r.columns, ['id', 'id', 'description', 'valor', 'nada']);
  assert.equal(r.row_count, 2);
  assert.deepEqual(r.rows[0], [1, 1, "Padaria do Zé's", 18.9, null]);
  assert.equal(r.read, true);
  // resultado vazio ainda traz as colunas
  assert.deepEqual((await api('POST', '/api/sql', { sql: "select id, name from accounts where name = 'x';" })).columns, ['id', 'name']);
  assert.equal((await api('POST', '/api/sql', { sql: 'pragma table_info(accounts)' })).read, true);
  assert.ok((await api('POST', '/api/sql', { sql: "select name from sqlite_master where type = 'table'" })).row_count >= 4);

  // escrita pede confirmação; com allow_write executa
  const pend = await api('POST', '/api/sql', { sql: "update transactions set category = 'Mercado' where description = 'Mercado'" });
  assert.equal(pend.needs_confirmation, true);
  assert.equal(pend.keyword, 'UPDATE');
  assert.equal((await api('GET', '/api/transactions?q=Mercado')).items[0].category, null);   // nada mudou ainda
  const done = await api('POST', '/api/sql', { sql: "update transactions set category = 'Mercado' where description = 'Mercado'", allow_write: true });
  assert.equal(done.changes, 1);
  // escrita disfarçada dentro de WITH também pede confirmação
  assert.equal((await api('POST', '/api/sql', { sql: 'with x as (select 1) delete from notes' })).needs_confirmation, true);
  assert.equal((await api('POST', '/api/sql', { sql: 'pragma foreign_keys = off' })).needs_confirmation, true);
  // a função replace() é leitura; REPLACE INTO é escrita
  assert.equal((await api('POST', '/api/sql', { sql: "select replace(printf('%.2f', 12.5), '.', ',') as v" })).rows[0][0], '12,50');
  assert.equal((await api('POST', '/api/sql', { sql: "replace into notes (id, content) values (99, 'x')" })).needs_confirmation, true);
  assert.equal((await api('POST', '/api/sql', { sql: "insert or replace into notes (id, content) values (99, 'x')" })).needs_confirmation, true);
  // palavras de escrita dentro de strings ou comentários não contam
  assert.equal((await api('POST', '/api/sql', { sql: "select 'delete from x' as a -- drop table y\n" })).read, true);
  // RETURNING devolve linhas
  const ins = await api('POST', '/api/sql', { sql: "insert into notes (content) values ('via sql') returning id, content", allow_write: true });
  assert.deepEqual(ins.columns, ['id', 'content']);
  assert.equal(ins.rows[0][1], 'via sql');

  // bloqueios
  await assert.rejects(api('POST', '/api/sql', { sql: 'select * from auth' }), /login/);
  await assert.rejects(api('POST', '/api/sql', { sql: 'select * from "sessions"' }), /login/);
  await assert.rejects(api('POST', '/api/sql', { sql: 'delete from auth', allow_write: true }), /login/);
  await assert.rejects(api('POST', '/api/sql', { sql: 'drop table d1_migrations', allow_write: true }), /internas/);
  await assert.rejects(api('POST', '/api/sql', { sql: 'select 1; select 2' }), /uma instrução por vez/);
  await assert.rejects(api('POST', '/api/sql', { sql: '   ' }), /Escreva/);
  await assert.rejects(api('POST', '/api/sql', { sql: 'select * from nao_existe' }), /no such table/);
  // a senha continua funcionando
  assert.deepEqual(await api('GET', '/api/auth/status'), { configured: true, authenticated: true });

  // esquema: tabelas visíveis, sem auth/sessions/migrations
  const schema = await api('GET', '/api/sql/schema');
  const names = schema.map((t) => t.name);
  assert.ok(names.includes('transactions') && names.includes('accounts') && names.includes('notes'));
  assert.ok(!names.includes('auth') && !names.includes('sessions') && !names.includes('d1_migrations'));
  const tx = schema.find((t) => t.name === 'transactions');
  assert.equal(tx.rows, 2);
  assert.ok(tx.columns.some((c) => c.name === 'amount' && c.type === 'INTEGER'));
  assert.equal(tx.columns.find((c) => c.name === 'id').pk, true);
});

test('queries favoritas', async () => {
  const env = { DB: createD1(MIG) };
  const api = client(env);
  await assert.rejects(api('GET', '/api/saved-queries'), (e) => e.status === 401);
  await api('POST', '/api/auth/setup', { password: 'minha-senha-123' });
  assert.deepEqual(await api('GET', '/api/saved-queries'), []);
  const a = await api('POST', '/api/saved-queries', { name: 'Gastos do mês', sql: ' select 1 ' });
  assert.equal(a.sql, 'select 1');
  await api('POST', '/api/saved-queries', { name: 'Anual', sql: 'select 2' });
  assert.deepEqual((await api('GET', '/api/saved-queries')).map((q) => q.name), ['Anual', 'Gastos do mês']);
  const u = await api('PUT', `/api/saved-queries/${a.id}`, { sql: 'select 3' });
  assert.equal(u.name, 'Gastos do mês');
  assert.equal(u.sql, 'select 3');
  assert.equal((await api('PUT', `/api/saved-queries/${a.id}`, { name: 'Mês' })).sql, 'select 3');
  await assert.rejects(api('POST', '/api/saved-queries', { name: '', sql: 'select 1' }), /Nome/);
  await assert.rejects(api('POST', '/api/saved-queries', { name: 'x', sql: '  ' }), /vazia/);
  assert.equal((await api('GET', '/api/export')).saved_queries.length, 2);   // antes de criar a 'Fixa'
  // a tabela aparece no painel de tabelas e pode ser consultada
  assert.ok((await api('GET', '/api/sql/schema')).some((t) => t.name === 'saved_queries'));
  // fixar na tela Início
  assert.equal(a.show_on_home, 0);
  assert.equal((await api('PUT', `/api/saved-queries/${a.id}`, { show_on_home: true })).show_on_home, 1);
  assert.equal((await api('PUT', `/api/saved-queries/${a.id}`, { name: 'Renomeada' })).show_on_home, 1);   // mantém
  assert.equal((await api('POST', '/api/saved-queries', { name: 'Fixa', sql: 'select 9', show_on_home: true })).show_on_home, 1);
  assert.equal((await api('PUT', `/api/saved-queries/${a.id}`, { show_on_home: false })).show_on_home, 0);
  await api('DELETE', `/api/saved-queries/${a.id}`);
  await assert.rejects(api('DELETE', `/api/saved-queries/${a.id}`), (e) => e.status === 404);
  assert.equal((await api('GET', '/api/saved-queries')).length, 2);
});

test('CSV sem cabeçalho e data "today"', async () => {
  const { parseCSV, validateHeader, buildRows, todayISO } = await import('../public/import.js');
  const acc = [{ id: 1, name: 'Itaú', kind: 'bank' }];
  const run = (txt) => { const d = parseCSV(txt); const c = validateHeader(d[0]); return { c, b: buildRows(d, c.index, acc, 'neg-out', c.headerless) }; };
  let { c, b } = run('today,Padaria,Alimentação,-12.50,1\n2026-12-02,Salário,,5000,1');
  assert.equal(c.headerless, true);
  assert.deepEqual(b.rows.map((r) => [r.line, r.date, r.type, r.amount]), [[1, todayISO(), 'out', 1250], [2, '2026-12-02', 'in', 500000]]);
  ({ c, b } = run('date,description,category,amount,account_id\nToday,Mercado,,-9.90,1'));
  assert.equal(!!c.headerless, false);
  assert.equal(b.rows[0].date, todayISO());
  assert.equal(b.rows[0].line, 2);
  ({ c } = run('date,description\n2026-12-01,x'));
  assert.equal(c.ok, false);
  ({ b } = run('2026-12-01,x,-3,1'));
  assert.equal(b.errors.length, 1);
});
