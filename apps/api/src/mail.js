export class MailDeliveryError extends Error {
  constructor(kind, status) {
    super('Email delivery failed');
    this.name = 'MailDeliveryError';
    this.kind = kind;
    this.status = status;
  }
}

export function createMailer(env = {}, transport = fetch) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return null;
  return async ({ email, subject, text, idempotencyKey }) => {
    const signal = AbortSignal.timeout(10000);
    let response;
    try {
      response = await transport('https://api.resend.com/emails', {
        method: 'POST',
        signal,
        headers: {
          Authorization: 'Bearer ' + env.RESEND_API_KEY,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [email],
          subject,
          text,
        }),
      });
    } catch (error) {
      throw new MailDeliveryError(
        signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'transport_error',
      );
    }
    if (!response.ok) {
      throw new MailDeliveryError('provider_http', response.status);
    }
    return response.status;
  };
}
