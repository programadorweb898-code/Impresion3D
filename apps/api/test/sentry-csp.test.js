import assert from 'node:assert/strict';
import { test } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

test('CSP allows browser reports only to the configured Sentry ingestion origin', async () => {
  const app = createApp({
    sessionSecret: 'test-session-secret',
    webOrigin: 'http://localhost:5173',
  });

  const response = await request(app).get('/api/csrf').expect(200);
  const connectSrc = response.headers['content-security-policy']
    .split(';')
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith('connect-src '));

  assert.ok(connectSrc);
  assert.deepEqual(connectSrc.split(/\s+/).slice(1), [
    "'self'",
    'blob:',
    'https://res.cloudinary.com',
    'https://o4511288381538304.ingest.us.sentry.io',
  ]);
});
