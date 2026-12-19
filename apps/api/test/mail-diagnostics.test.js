import assert from 'node:assert/strict';
import test from 'node:test';
import { createMailer, MailDeliveryError } from '../src/mail.js';

const config = { RESEND_API_KEY: 'test-secret', EMAIL_FROM: 'sender@example.test' };
const email = { email: 'owner@example.test', subject: 'Test', text: 'private reset link' };

test('mailer reports a successful provider status', async () => {
  const send = createMailer(config, async () => ({ ok: true, status: 200 }));
  assert.equal(await send(email), 200);
});

test('mailer reports a provider HTTP status without retaining the response body', async () => {
  const send = createMailer(config, async () => ({
    ok: false,
    status: 401,
    json() { throw new Error('must not read the provider response body'); },
  }));
  await assert.rejects(send(email), (error) => {
    assert(error instanceof MailDeliveryError);
    assert.equal(error.kind, 'provider_http');
    assert.equal(error.status, 401);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('mailer distinguishes timeouts from other transport errors without retaining either error', async () => {
  for (const [name, kind] of [['TimeoutError', 'timeout'], ['TypeError', 'transport_error']]) {
    const send = createMailer(config, async () => {
      throw Object.assign(new Error('untrusted private detail'), { name });
    });
    await assert.rejects(send(email), (error) => {
      assert(error instanceof MailDeliveryError);
      assert.equal(error.kind, kind);
      assert.equal(error.status, undefined);
      assert.equal(error.cause, undefined);
      assert.equal(error.message, 'Email delivery failed');
      return true;
    });
  }
});
