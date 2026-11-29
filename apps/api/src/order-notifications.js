import { createMailer } from './mail.js';
import { formatMoney } from '@impresion3d/shared';
import { Order, PhotoQuote } from './models.js';
import { z } from 'zod';
export function createOrderNotifier(env = {}, transport = fetch, kind = 'order') {
  if (!env.ORDER_NOTIFICATION_EMAIL) return null;
  const recipient = z.email().parse(env.ORDER_NOTIFICATION_EMAIL);
  const sendMail = createMailer(env, transport);
  if (!sendMail) {
    console.warn(
      JSON.stringify({ event: 'order_notifications_not_configured' }),
    );
    return null;
  }
  if (kind === 'photo_quote') {
    return async (quote) => {
      const reference = String(quote._id).slice(-6).toUpperCase();
      await sendMail({
        email: recipient,
        subject: 'Nueva solicitud de presupuesto #' + reference,
        text: 'Recibiste una solicitud de Diseño personalizado. Revisala en Administración: ' +
          new URL('/admin', env.WEB_ORIGIN || 'https://somosmundo3d.com.ar').href,
        idempotencyKey: 'photo-quote-' + quote._id,
      });
    };
  }
  return async (order) => {
    const total = formatMoney(order.totalCents, order.currency);
    await sendMail({
      email: recipient,
      subject: 'Nuevo pedido #' + String(order._id).slice(-6).toUpperCase(),
      text: `Recibiste un nuevo pedido de ${order.items.reduce((sum, item) => sum + item.quantity, 0)} unidades por ${total}. Ingresá a Administración para revisar los detalles.`,
      idempotencyKey: 'order-' + order._id,
    });
  };
}
export async function deliverOrderNotifications(send, now = new Date(), Model = Order, kind = 'order') {
  if (!send) return;
  // A lease plus the provider's idempotency key protects against concurrent instances and restarts.
  for (let count = 0; count < 5; count++) {
    const leaseUntil = new Date(now.getTime() + 60000);
    const order = await Model.findOneAndUpdate(
      {
        'notification.attempts': { $lt: 5 },
        $or: [
          {
            'notification.state': 'pending',
            'notification.dueAt': { $lte: now },
          },
          {
            'notification.state': 'processing',
            'notification.leaseUntil': { $lte: now },
          },
        ],
      },
      {
        $set: {
          'notification.state': 'processing',
          'notification.leaseUntil': leaseUntil,
        },
        $inc: { 'notification.attempts': 1 },
      },
      { new: true },
    ).select(
      '+notification.state +notification.attempts +notification.dueAt +notification.leaseUntil',
    );
    if (!order) break;
    const filter = {
      _id: order._id,
      'notification.state': 'processing',
      'notification.leaseUntil': leaseUntil,
    };
    try {
      await send(order);
      await Model.updateOne(filter, {
        $set: {
          'notification.state': 'sent',
          'notification.sentAt': new Date(),
        },
        $unset: { 'notification.leaseUntil': 1 },
      });
      console.info(
        JSON.stringify({
          event: kind + '_notification_sent',
          [kind === 'order' ? 'orderId' : 'quoteId']: String(order._id),
        }),
      );
    } catch {
      await Model.updateOne(filter, {
        $set: {
          'notification.state':
            order.notification.attempts >= 5 ? 'failed' : 'pending',
          'notification.dueAt': new Date(
            now.getTime() + order.notification.attempts * 60000,
          ),
        },
        $unset: { 'notification.leaseUntil': 1 },
      });
      console.error(
        JSON.stringify({
          event: kind + '_notification_failed',
          [kind === 'order' ? 'orderId' : 'quoteId']: String(order._id),
          attempt: order.notification.attempts,
        }),
      );
    }
  }
}
export function startOrderNotifications(send, kind = 'order') {
  if (!send) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await deliverOrderNotifications(send, new Date(), kind === 'photo_quote' ? PhotoQuote : Order, kind);
    } catch {
      console.error(
        JSON.stringify({ event: kind + '_notification_worker_failed' }),
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
