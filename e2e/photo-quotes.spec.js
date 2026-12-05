import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { test, expect } from '@playwright/test';
import { loginDesign } from './design-auth.js';

const origin = 'http://127.0.0.1:3100';
const photo = () => sharp({
  create: { width: 160, height: 120, channels: 3, background: '#8244bb' },
}).png().toBuffer();

async function submit(request, path, options) {
  const token = (await (await request.get('/api/csrf')).json()).token;
  return request.post(path, {
    ...options,
    headers: { origin, 'x-csrf-token': token },
  });
}

test('rechaza registro inválido e ingreso con contraseña incorrecta', async ({ request }) => {
  const credentials = { email: 'browser@example.com', password: 'incorrecta' };
  const invalid = await submit(request, '/api/auth/register', {
    data: { name: 'X', email: 'sin-arroba', password: '123' },
  });
  expect(invalid.status()).toBe(400);
  const wrongPassword = await submit(request, '/api/auth/login', { data: credentials });
  expect(wrongPassword.status()).toBe(401);
  expect(await wrongPassword.json()).toMatchObject({ message: 'Correo o contraseña incorrectos' });
  expect((await request.get('/api/auth/me')).status()).toBe(401);
});

test('presupuestos por correo y WhatsApp guardan la foto y avisan al comercio', async ({ page, request }) => {
  await loginDesign(page, 'entrega-browser@example.com');
  await page.goto('/disenar');
  const email = page.locator('.photo-quote-contact input[type="email"]');
  await expect(email).toHaveValue('entrega-browser@example.com');
  await expect(email).not.toBeEditable();

  const quotes = [];
  const photoBuffer = await photo();
  for (const contact of [
    { method: 'email', value: 'otro@example.com' },
    { method: 'whatsapp', value: '11 5555-5555' },
  ]) {
    const response = await submit(page.request, '/api/photo-quotes', {
      multipart: {
        image: { name: 'referencia.png', mimeType: 'image/png', buffer: photoBuffer },
        metadata: JSON.stringify({
          requestId: randomUUID(),
          quantity: 2,
          approximateSize: '15 cm',
          details: 'Solicitud de prueba',
          contact,
          contactConsent: true,
        }),
      },
    });
    expect(response.status(), await response.text()).toBe(201);
    const quote = await response.json();
    expect(quote.contact).toEqual({
      method: contact.method,
      value: contact.method === 'email' ? 'entrega-browser@example.com' : '+5491155555555',
    });
    const image = await page.request.get('/api/photo-quotes/' + quote._id + '/image');
    expect(image.ok()).toBeTruthy();
    expect(image.headers()['content-type']).toContain('image/webp');
    quotes.push(quote);
  }

  const subjects = quotes.map((quote) =>
    'Nueva solicitud de presupuesto #' + quote._id.slice(-6).toUpperCase());
  async function notificationTick() {
    const result = await request.post('/__test/deliver-quote-notifications');
    await expect(result).toBeOK();
    const mailbox = await result.json();
    return subjects.map((subject) =>
      mailbox.filter((mail) => mail.subject === subject).map(({ to }) => to));
  }
  // The worker handles up to five items per tick; earlier tests also submit
  // quotes. Count only the messages produced by these two requests.
  const expected = [[['shop-e2e@example.com']], [['shop-e2e@example.com']]];
  await expect.poll(notificationTick).toEqual(expected);
  // An extra tick must not send either notification a second time.
  expect(await notificationTick()).toEqual(expected);
});
