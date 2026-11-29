import { cartItemsSchema } from '@impresion3d/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import {
  loadCart,
  saveCart,
  addCartItem,
  changeCartQuantity,
} from './cart-state.js';

function mergeLocalCart(items, localItems) {
  const byId = new Map(items.map((item) => [item.productId, item]));
  for (const local of localItems) {
    const remote = byId.get(local.productId);
    if (!remote) byId.set(local.productId, local);
    else if (!remote.offer && !local.offer && local.quantity > remote.quantity)
      byId.set(local.productId, { ...remote, quantity: local.quantity });
  }
  const merged = [...byId.values()];
  if (merged.length > 20)
    throw new Error('Tu carrito local supera el límite al combinarlo. Quitá productos del carrito de tu cuenta para poder importarlo.');
  return merged;
}

export function useCart(userId, onError) {
  const [state, setState] = useState(null);
  const [savingOwner, setSavingOwner] = useState(null);
  const controller = useRef(null);
  const ready = Boolean(userId && state?.owner === userId);
  const items = ready ? state.items : [];

  useEffect(() => {
    setState(null);
    setSavingOwner(null);
    if (!userId) return;
    let active = true;
    let snapshot;
    let queue = Promise.resolve();

    const publish = (next) => {
      snapshot = next;
      if (active) setState({ owner: userId, items: next.items });
    };
    const read = async () => {
      if (!active) throw new Error('Tu sesión cambió. Volvé a intentar.');
      const next = await api('/cart', { cache: 'no-store' });
      if (!active || next.owner !== userId)
        throw new Error('Tu sesión cambió. Volvé a intentar.');
      publish(next);
    };
    const enqueue = (task) => {
      const result = queue.then(task);
      queue = result.catch(() => {});
      return result;
    };
    const write = async (change) => {
      if (!active) throw new Error('Tu sesión cambió. Volvé a intentar.');
      if (!snapshot) await read();
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!active) throw new Error('Tu sesión cambió. Volvé a intentar.');
        const next = cartItemsSchema.parse(change(snapshot.items));
        if (JSON.stringify(next) === JSON.stringify(snapshot.items)) return;
        try {
          const updated = await api('/cart', {
            method: 'PUT',
            body: JSON.stringify({ owner: userId, version: snapshot.version, items: next }),
          });
          publish(updated);
          return;
        } catch (error) {
          if (error.code !== 'CART_CHANGED' || attempt === 2) throw error;
          await read();
        }
      }
    };
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      void enqueue(async () => {
        await read();
        const local = loadCart(undefined, userId);
        if (!local.length) return;
        await write((current) => mergeLocalCart(current, local));
        if (active) saveCart([], undefined, userId);
      }).catch((error) => {
        if (active) onError(error.message);
      });
    };

    controller.current = {
      owner: userId,
      update(change) {
        return enqueue(async () => {
          if (active) setSavingOwner(userId);
          try {
            await write(change);
          } finally {
            if (active) setSavingOwner(null);
          }
        });
      },
    };
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, 20000);
    return () => {
      active = false;
      controller.current = null;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.clearInterval(timer);
    };
  }, [userId, onError]);

  async function update(change) {
    const session = controller.current;
    if (!ready || session?.owner !== userId)
      throw new Error('Esperá a que se cargue tu carrito.');
    return session.update(change);
  }

  return {
    items,
    ready,
    saving: savingOwner === userId,
    count: items.reduce((sum, item) => sum + item.quantity, 0),
    add: (id) => update((current) => addCartItem(current, id)),
    addOffer: (line) => update((current) => {
      const next = [...current.filter((item) => item.productId !== line.productId), line];
      if (next.length > 20)
        throw new Error('El carrito admite hasta 20 productos distintos.');
      return next;
    }),
    quantity: (id, quantity) => update((current) => changeCartQuantity(current, id, quantity)),
    remove: (id) => update((current) => current.filter((item) => item.productId !== id)),
    clear: () => update(() => []),
    consume: (purchased) => update((current) => current.flatMap((item) => {
      const line = purchased.find((entry) => entry.productId === item.productId);
      if (!line || JSON.stringify(item.offer) !== JSON.stringify(line.offer)) return [item];
      const remaining = item.quantity - line.quantity;
      return remaining > 0 ? [{ ...item, quantity: remaining }] : [];
    })),
  };
}
