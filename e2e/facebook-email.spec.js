import { expect, test } from '@playwright/test';

test('Mi perfil guarda y muestra el correo que comparte Facebook al volver a pedirlo', async ({
  page,
  context,
}) => {
  await context.route('**/api/auth/facebook/start**', async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const authorization = new URL(response.headers().location);
    expect(authorization.origin).toBe('https://www.facebook.com');
    const callback = new URL(authorization.searchParams.get('redirect_uri'));
    const returning = new URL(route.request().url()).searchParams.has(
      'syncEmail',
    );
    if (returning)
      expect(authorization.searchParams.get('auth_type')).toBe('rerequest');
    callback.searchParams.set('state', authorization.searchParams.get('state'));
    callback.searchParams.set(
      'code',
      returning ? 'facebook-email-e2e-granted' : 'facebook-email-e2e-initial',
    );
    await route.fulfill({
      response,
      headers: { ...response.headers(), location: callback.href },
    });
  });

  await page.goto('/login');
  await page
    .getByRole('button', { name: 'Continuar con Facebook', exact: true })
    .click();
  await expect(page).toHaveURL('/');
  const initial = await (await page.request.get('/api/profile')).json();
  expect(initial.email).toBeNull();
  await page.goto('/perfil');
  await expect(page.getByText('Sin correo agregado')).toBeVisible();
  await page.getByRole('link', { name: 'Traer correo de Facebook' }).click();
  await expect(page.locator('.profile-current-email')).toContainText(
    'facebook-email-e2e@example.com',
  );
  await expect(
    page.getByText('Guardamos el correo que compartió Facebook.'),
  ).toBeVisible();
  const updated = await (await page.request.get('/api/profile')).json();
  expect(updated.id).toBe(initial.id);
  expect(updated.email).toBe('facebook-email-e2e@example.com');
  await expect(
    page.getByRole('link', { name: 'Traer correo de Facebook' }),
  ).toHaveCount(0);
});
