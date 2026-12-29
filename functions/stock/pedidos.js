/**
 * stock/pedidos.js — Los pedidos de Stock Manager que vencen sin venderse.
 *
 * Un pedido aparta mercadería: al cargarlo se descuenta del stock. Si tiene
 * vencimiento y llega la hora sin que se haya vendido, la mercadería vuelve sola.
 * Eso lo hace esta función y no la app: tiene que pasar aunque nadie la tenga
 * abierta.
 *
 * Escribe lo mismo que `cancelPedido` (`src/services/PedidoService.js` en Stock
 * Manager), con el estado `expired`: son repos distintos y no comparten runtime,
 * así que si cambia uno, cambia el otro. Los movimientos van sin `userId`: no los
 * hizo nadie del comercio.
 *
 * Exports:
 *   - expirePedidos → cada 5 minutos, cierra los vencidos
 *
 * La consulta cruza todos los comercios y usa el índice de `pedidos` por
 * `status` + `expiresAt` (`firestore.indexes.json`).
 */

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

/** Cuántos cierra por corrida. Los que queden van en la siguiente. */
const BATCH_LIMIT = 200;

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

function toMillis(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  return value instanceof Date ? value.getTime() : null;
}

/** ¿Sigue pendiente y ya pasó su hora? */
function isOverdue(pedido, now) {
  const at = toMillis(pedido && pedido.expiresAt);
  return !!pedido && pedido.status === 'pending' && at !== null && at <= now;
}

/**
 * Lo que apartó, sin renglones rotos y con una sola línea por artículo: dos
 * updates al mismo producto en una transacción se pisan, y se perdería stock.
 */
function reservedLines(pedido) {
  const byId = new Map();
  (Array.isArray(pedido.reserved) ? pedido.reserved : []).forEach((l) => {
    const productId = String((l && l.productId) || '');
    const quantity = Number(l && l.quantity) || 0;
    if (productId && quantity > 0) byId.set(productId, round2((byId.get(productId) || 0) + quantity));
  });
  return [...byId].map(([productId, quantity]) => ({ productId, quantity }));
}

/**
 * Cierra un pedido vencido y devuelve su mercadería, en una transacción.
 *
 * El pedido se vuelve a leer adentro: entre la consulta y esto lo pudieron
 * vender, cancelar o extender, y en ese caso no se toca nada. Un artículo que ya
 * no existe se saltea: no hay a dónde devolverlo.
 *
 * @returns {Promise<boolean>} si lo cerró
 */
async function expirePedido(db, pedidoRef, { now, serverTimestamp }) {
  const businessRef = pedidoRef.parent.parent;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(pedidoRef);
    const pedido = snap.exists ? snap.data() : null;
    if (!isOverdue(pedido, now)) return false;

    const lines = reservedLines(pedido);
    const products = [];
    for (const line of lines) {
      products.push(await tx.get(businessRef.collection('products').doc(line.productId)));
    }

    lines.forEach((line, i) => {
      const product = products[i];
      if (!product.exists) return;
      const { quantity, reserved } = product.data();
      const previousQuantity = Number(quantity) || 0;
      const newQuantity = round2(previousQuantity + line.quantity);
      tx.update(product.ref, {
        quantity: newQuantity,
        reserved: Math.max(0, round2((Number(reserved) || 0) - line.quantity)),
        updatedAt: serverTimestamp(),
      });
      tx.set(businessRef.collection('movements').doc(), {
        type: 'in',
        productId: line.productId,
        quantity: line.quantity,
        previousQuantity,
        newQuantity,
        reason: `Pedido ${pedido.number} vencido: vuelve al stock`,
        pedidoId: pedidoRef.id,
        userId: null,
        automatic: true,
        createdAt: serverTimestamp(),
      });
    });

    tx.update(pedidoRef, {
      status: 'expired',
      closedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return true;
  });
}

/**
 * Cierra los pedidos vencidos de todos los comercios. Uno que falla no frena a
 * los demás: queda pendiente y se reintenta en la próxima corrida.
 *
 * @returns {Promise<{ found: number, expired: number, failed: number }>}
 */
async function expireOverduePedidos(db, {
  now = Date.now(),
  serverTimestamp = () => FieldValue.serverTimestamp(),
  onError = () => {},
} = {}) {
  const snap = await db.collectionGroup('pedidos')
    .where('status', '==', 'pending')
    .where('expiresAt', '<=', Timestamp.fromMillis(now))
    .orderBy('expiresAt')
    .limit(BATCH_LIMIT)
    .get();

  let expired = 0;
  let failed = 0;
  for (const doc of snap.docs) {
    try {
      if (await expirePedido(db, doc.ref, { now, serverTimestamp })) expired += 1;
    } catch (err) {
      failed += 1;
      onError(doc.ref.path, err);
    }
  }
  return { found: snap.docs.length, expired, failed };
}

exports.expirePedidos = onSchedule(
  // Una sola a la vez: dos corridas encimadas solo se pisarían las transacciones.
  { schedule: 'every 5 minutes', maxInstances: 1, timeoutSeconds: 240 },
  async () => {
    const result = await expireOverduePedidos(getFirestore(), {
      onError: (path, err) => console.error('expirePedidos: no se pudo cerrar', path, err),
    });
    if (result.found > 0) console.log('expirePedidos', result);
  },
);

exports.expireOverduePedidos = expireOverduePedidos;
exports.BATCH_LIMIT = BATCH_LIMIT;
