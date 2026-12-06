import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import argon2 from 'argon2';
import express from 'express';
import session from 'express-session';
import { resolve } from 'node:path';
import { createOrderNotifier, deliverOrderNotifications } from '../apps/api/src/order-notifications.js';
import { createApp } from '../apps/api/src/app.js';
import {
  User,
  Product,
  Order,
  SocialIdentity,
  PhotoQuote,
} from '../apps/api/src/models.js';
const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri());
await Promise.all([User.init(), Order.init(), SocialIdentity.init(), PhotoQuote.init()]);
const user = await User.create({
  name: 'Cliente navegador',
  email: 'browser@example.com',
  passwordHash: await argon2.hash('NavegadorPrueba1!'),
});
await User.create({
  name: 'Cliente entrega aislado',
  email: 'entrega-browser@example.com',
  passwordHash: await argon2.hash('NavegadorPrueba1!'),
});
await User.create({
  name: 'Admin navegador',
  email: 'admin-browser@example.com',
  role: 'admin',
  passwordHash: await argon2.hash('NavegadorPrueba1!'),
});
const products = await Product.create(
  Array.from({ length: 25 }, (_, i) => ({
    name: 'Pieza ' + String(i).padStart(2, '0'),
    shortDescription: 'Una pieza decorativa para tu espacio.',
    description:
      'Producto de prueba\nDescripción completa conservada en la ficha.',
    ...(i === 0
      ? {
          image: {
            url: '/images/hero-3d-studio.svg',
            width: 1000,
            height: 1000,
          },
          gallery: { context: { url: '/images/hero-3d-studio.svg?context' } },
        }
      : {}),
    category: i === 0 ? 'Especial' : 'Hogar',
    color: 'sand',
    priceCents: 10050,
    dimensions: { width: 100, height: 100, depth: 100 },
    model: { url: 'https://res.cloudinary.com/test/model.glb', format: 'glb' },
  })),
);
await Order.create(
  Array.from({ length: 21 }, () => ({
    userId: user._id,
    items: [
      {
        productId: products[0]._id,
        name: 'Pedido previo',
        unitPriceCents: 10050,
        quantity: 1,
      },
    ],
    totalCents: 10050,
    currency: 'ARS',
    history: [],
  })),
);
// The mailbox exists only in this isolated test server; it is never part of the production app.
const mailbox = new Map();
const host = express();
const sessionStore = new session.MemoryStore();
// Browser contexts are isolated, but the account carts persist in the test database.
host.delete('/__test/store-carts', async (_req, res) => {
  await User.updateMany(
    { email: { $in: ['browser@example.com', 'admin-browser@example.com'] } },
    { $unset: { cartItems: 1, cartVersion: 1 } },
    { timestamps: false },
  );
  res.sendStatus(204);
});
// This test-only endpoint simulates the five-minute wait without changing production timeouts.
host.post('/__test/expire-reauth', async (_req, res) => {
  const sessions = await new Promise((resolve, reject) =>
    sessionStore.all((error, data) => (error ? reject(error) : resolve(data))),
  );
  for (const [id, data] of Object.entries(sessions)) {
    data.reauthenticatedAt = 1;
    await new Promise((resolve, reject) =>
      sessionStore.set(id, data, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  res.sendStatus(204);
});
host.get('/__test/mailbox/:email', (req, res) =>
  res.json(mailbox.get(req.params.email) || null),
);
const quoteMessages = [];
const sendQuote = createOrderNotifier(
  {
    ORDER_NOTIFICATION_EMAIL: 'shop-e2e@example.com',
    RESEND_API_KEY: 'isolated-fixture',
    EMAIL_FROM: 'shop-e2e@example.com',
  },
  async (_url, options) => {
    quoteMessages.push(JSON.parse(options.body));
    return new Response('{}', { status: 200 });
  },
  'photo_quote',
);
host.post('/__test/deliver-quote-notifications', async (_req, res) => {
  await deliverOrderNotifications(sendQuote, new Date(), PhotoQuote, 'photo_quote');
  res.json(quoteMessages);
});
// Isolated fixtures for offer selection tests, never deployed with the app.
const offerFixtureIds = [
  '6aebbe01d3ce05ca9019abcc',
  '6aebd7f3acda2c45fbf8110e',
  ...Array.from({ length: 5 }, (_, i) => 'e0000000000000000000000' + (i + 1)),
  'e10000000000000000000001',
  'e10000000000000000000002',
];
host.post('/__test/offers', async (_req, res) => {
  const names = [
    'Bandeja',
    'Bola tejida',
    'Papá Noel tejido',
    'Reno tejido',
    'Árbol tejido',
    'Jengibre tejido',
    'Oso tejido',
    'Llavero Malvinas',
    'Llavero River',
  ];
  await Product.bulkWrite(
    offerFixtureIds.map((_id, i) => ({
      updateOne: {
        filter: { _id },
        update: {
          $set: {
            name: names[i],
            description: names[i],
            category: 'Navidad',
            active: true,
            priceCents: 300000,
            currency: 'ARS',
            image: { url: '/images/offers/navidad-combo-640.webp' },
          },
        },
        upsert: true,
      },
    })),
  );
  if (!(await User.exists({ email: 'offers-browser@example.com' })))
    await User.create({
      name: 'Cliente ofertas',
      email: 'offers-browser@example.com',
      passwordHash: await argon2.hash('NavegadorPrueba1!'),
    });
  res.sendStatus(204);
});
host.delete('/__test/offers', async (_req, res) => {
  await Product.deleteMany({ _id: { $in: offerFixtureIds } });
  await User.updateOne(
    { email: 'offers-browser@example.com' },
    { $unset: { cartItems: 1, cartVersion: 1 } },
    { timestamps: false },
  );
  res.sendStatus(204);
});
host.use(
  createApp({
    sessionStore,
    sessionSecret: 'browser-tests-isolated-secret-long-enough',
    webOrigin: 'http://127.0.0.1:3100',
    // Synthetic per-test client IPs isolate the real production rate limiter.
    // This server binds localhost and is never deployed.
    trustProxy: true,
    staticDirectory: resolve('apps/web/dist'),
    shippingService: {
      quote: async (_destination, subtotalCents) => ({
        oneWayMeters: 10000,
        roundTripMeters: 21000,
        costCents: subtotalCents >= 12000000 ? 0 : 840000,
      }),
    },
    accountServices: {
      providers: {
        google: {
          clientId: 'google-browser-id',
          clientSecret: 'google-browser-secret',
        },
        facebook: {
          clientId: 'browser-test-id',
          clientSecret: 'browser-test-secret',
        },
      },
      facebookVersion: 'v26.0',
      // Only the isolated test server substitutes the provider. Production always calls Graph.
      fetch: async (url, options) => {
        let response;
        if (
          url.includes('/oauth/access_token') ||
          url.includes('oauth2.googleapis.com/token')
        ) {
          const code = options.body.get('code');
          response = {
            access_token: code?.startsWith('facebook-email-e2e-')
              ? code
              : 'browser-test-token',
          };
        } else if (url.includes('openidconnect.googleapis.com')) {
          response = {
            sub: 'google-browser-linked',
            email: 'browser@example.com',
            email_verified: true,
            name: 'Cliente Google',
          };
        } else if (
          options.headers.Authorization.startsWith('Bearer facebook-email-e2e-')
        ) {
          response = {
            id: 'facebook-email-e2e',
            name: 'Cliente Facebook correo',
            ...(options.headers.Authorization === 'Bearer facebook-email-e2e-granted'
              ? { email: 'facebook-email-e2e@example.com' }
              : {}),
          };
        } else {
          response = {
            id: 'facebook-browser-no-email',
            name: 'Cliente Facebook navegador',
          };
        }
        return { ok: true, json: async () => response };
      },
      sendVerification: async (message) => mailbox.set(message.email, message),
      sendEmailChange: async (message) => mailbox.set(message.email, message),
    },
  }),
);
const server = host.listen(3100, '127.0.0.1');
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () =>
    server.close(async () => {
      await mongoose.disconnect();
      await mongo.stop();
      process.exit(0);
    }),
  );
