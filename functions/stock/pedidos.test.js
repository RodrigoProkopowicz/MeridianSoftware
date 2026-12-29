/**
 * Los pedidos que vencen: qué devuelve la función y qué deja quieto.
 * La base es un doble en memoria con lo que la función usa de Firestore.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('firebase-admin/firestore');
const { expireOverduePedidos, BATCH_LIMIT } = require('./pedidos.js');

const NOW = Date.UTC(2026, 11, 29, 15);
const at = ms => Timestamp.fromMillis(ms);
const TS = '__ts__';

function fakeDb(seed) {
  const store = new Map(Object.entries(seed));
  let autoId = 0;
  const query = {};
  const hooks = { beforeTransaction: null, failOn: null };

  const docRef = path => ({
    path,
    id: path.split('/').pop(),
    parent: { parent: { path: path.split('/').slice(0, -2).join('/'), collection: name => colRef(`${path.split('/').slice(0, -2).join('/')}/${name}`) } },
  });
  const colRef = path => ({ doc: id => docRef(`${path}/${id || `auto-${++autoId}`}`) });
  const snapOf = ref => ({ exists: store.has(ref.path), ref, data: () => store.get(ref.path) });

  const db = {
    store, query, hooks,
    all: name => [...store].filter(([p]) => p.split('/').at(-2) === name).map(([, d]) => d),
    collectionGroup(name) {
      Object.assign(query, { name, where: [] });
      const chain = {
        where: (...w) => { query.where.push(w); return chain; },
        orderBy: (f) => { query.orderBy = f; return chain; },
        limit: (n) => { query.limit = n; return chain; },
        get: async () => {
          const limit = query.where.find(w => w[0] === 'expiresAt')[2].toMillis();
          return {
            docs: [...store]
              .filter(([p, d]) => p.split('/').at(-2) === name && d.status === 'pending'
                && d.expiresAt && d.expiresAt.toMillis() <= limit)
              .map(([p]) => ({ ref: docRef(p) })),
          };
        },
      };
      return chain;
    },
    async runTransaction(fn) {
      hooks.beforeTransaction?.();
      const writes = [];
      const result = await fn({
        get: async (ref) => {
          assert.equal(writes.length, 0, 'Firestore exige leer todo antes de escribir');
          if (hooks.failOn && ref.path.endsWith(hooks.failOn)) throw new Error('sin red');
          return snapOf(ref);
        },
        update: (ref, data) => writes.push(() => store.set(ref.path, { ...store.get(ref.path), ...data })),
        set: (ref, data) => writes.push(() => store.set(ref.path, data)),
      });
      writes.forEach(w => w());
      return result;
    },
  };
  return db;
}

const pedido = (extra = {}) => ({
  number: 'P-000001', status: 'pending', expiresAt: at(NOW - 60000),
  reserved: [{ productId: 'cafe', quantity: 4 }], ...extra,
});
const run = (db, extra = {}) => expireOverduePedidos(db, { now: NOW, serverTimestamp: () => TS, ...extra });

test('un pedido vencido devuelve su mercadería y queda vencido', async () => {
  const db = fakeDb({
    'businesses/b1/pedidos/p1': pedido(),
    'businesses/b1/products/cafe': { name: 'Café', quantity: 6, reserved: 5 },
  });
  assert.deepEqual(await run(db), { found: 1, expired: 1, failed: 0 });
  assert.deepEqual(db.store.get('businesses/b1/products/cafe'), { name: 'Café', quantity: 10, reserved: 1, updatedAt: TS });
  assert.deepEqual(db.all('movements'), [{
    type: 'in', productId: 'cafe', quantity: 4, previousQuantity: 6, newQuantity: 10,
    reason: 'Pedido P-000001 vencido: vuelve al stock', pedidoId: 'p1', userId: null, automatic: true, createdAt: TS,
  }]);
  const closed = db.store.get('businesses/b1/pedidos/p1');
  assert.equal(closed.status, 'expired');
  assert.equal(closed.closedAt, TS);
});

test('correr dos veces no devuelve dos veces', async () => {
  const db = fakeDb({
    'businesses/b1/pedidos/p1': pedido(),
    'businesses/b1/products/cafe': { quantity: 6, reserved: 4 },
  });
  await run(db);
  assert.deepEqual(await run(db), { found: 0, expired: 0, failed: 0 });
  assert.equal(db.store.get('businesses/b1/products/cafe').quantity, 10);
});

test('no toca los que no vencieron, los que no vencen ni los cerrados', async () => {
  const db = fakeDb({
    'businesses/b1/pedidos/luego': pedido({ expiresAt: at(NOW + 1000) }),
    'businesses/b1/pedidos/nunca': pedido({ expiresAt: null }),
    'businesses/b1/pedidos/vendido': pedido({ status: 'sold' }),
    'businesses/b1/products/cafe': { quantity: 6, reserved: 4 },
  });
  assert.equal((await run(db)).expired, 0);
  assert.equal(db.store.get('businesses/b1/products/cafe').quantity, 6);
});

for (const [que, cambio] of [
  ['vendieron', { status: 'sold' }],
  ['extendieron', { expiresAt: at(NOW + 86400000) }],
  ['dejaron sin vencimiento', { expiresAt: null }],
]) {
  test(`si entre la consulta y el cierre lo ${que}, no se devuelve nada`, async () => {
    const db = fakeDb({
      'businesses/b1/pedidos/p1': pedido(),
      'businesses/b1/products/cafe': { quantity: 6, reserved: 4 },
    });
    db.hooks.beforeTransaction = () => {
      db.store.set('businesses/b1/pedidos/p1', pedido(cambio));
    };
    assert.deepEqual(await run(db), { found: 1, expired: 0, failed: 0 });
    assert.equal(db.store.get('businesses/b1/products/cafe').quantity, 6);
    assert.deepEqual(db.all('movements'), []);
  });
}

test('un artículo borrado se saltea y el resto vuelve', async () => {
  const db = fakeDb({
    'businesses/b1/pedidos/p1': pedido({ reserved: [{ productId: 'borrado', quantity: 1 }, { productId: 'cafe', quantity: 2.5 }] }),
    'businesses/b1/products/cafe': { quantity: -1, reserved: 2.5 },
  });
  assert.equal((await run(db)).expired, 1);
  assert.deepEqual(db.store.get('businesses/b1/products/cafe'), { quantity: 1.5, reserved: 0, updatedAt: TS });
  assert.equal(db.all('movements').length, 1);
});

test('uno que falla no frena a los demás, y cada comercio toca lo suyo', async () => {
  const db = fakeDb({
    'businesses/b1/pedidos/p1': pedido({ reserved: [{ productId: 'roto', quantity: 1 }] }),
    'businesses/b2/pedidos/p1': pedido(),
    'businesses/b1/products/cafe': { quantity: 1, reserved: 0 },
    'businesses/b2/products/cafe': { quantity: 6, reserved: 4 },
  });
  db.hooks.failOn = '/roto';
  const errors = [];
  assert.deepEqual(await run(db, { onError: path => errors.push(path) }), { found: 2, expired: 1, failed: 1 });
  assert.deepEqual(errors, ['businesses/b1/pedidos/p1']);
  assert.equal(db.store.get('businesses/b1/pedidos/p1').status, 'pending');
  assert.equal(db.store.get('businesses/b2/products/cafe').quantity, 10);
  assert.equal(db.store.get('businesses/b1/products/cafe').quantity, 1);
});

test('la consulta es la del índice: pendientes por vencimiento, con tope', async () => {
  const db = fakeDb({});
  await run(db);
  assert.equal(db.query.name, 'pedidos');
  assert.deepEqual(db.query.where.map(w => w.slice(0, 2)), [['status', '=='], ['expiresAt', '<=']]);
  assert.equal(db.query.orderBy, 'expiresAt');
  assert.equal(db.query.limit, BATCH_LIMIT);
});

test('un artículo repetido en lo reservado vuelve por el total', async () => {
  const db = fakeDb({
    'businesses/b1/pedidos/p1': pedido({
      reserved: [{ productId: 'cafe', quantity: 4 }, { productId: 'cafe', quantity: 1.5 }],
    }),
    'businesses/b1/products/cafe': { quantity: 1, reserved: 5.5 },
  });
  await run(db);
  assert.equal(db.store.get('businesses/b1/products/cafe').quantity, 6.5);
  assert.equal(db.store.get('businesses/b1/products/cafe').reserved, 0);
  assert.equal(db.all('movements').length, 1);
});
