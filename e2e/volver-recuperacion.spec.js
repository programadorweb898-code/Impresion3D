import { test, expect } from '@playwright/test';

test('Volver desde recuperar contraseña regresa al login, no al inicio', async ({
  page,
}) => {
  let recoveryRequests = 0;
  await page.route('**/api/auth/forgot-password', (route) => {
    recoveryRequests += 1;
    return route.abort();
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole('link', { name: '¿Olvidaste tu contraseña?' }).click();
  await expect(
    page.getByRole('heading', { name: 'Recuperá tu cuenta' }),
  ).toBeVisible();

  await page
    .getByRole('link', {
      name: /Volver a la página anterior|Volver a iniciar sesión/,
    })
    .click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(
    page.getByRole('heading', { name: 'Qué bueno verte' }),
  ).toBeVisible();
  await expect(
    page.locator('input[autocomplete="current-password"]'),
  ).toBeVisible();
  expect(recoveryRequests).toBe(0);
});

test('Volver del login normal mantiene la navegación hacia la tienda', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole('link', { name: 'Volver a la página anterior' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByRole('button', { name: 'Ingresar', exact: true }),
  ).toBeVisible();
});

test('entrar directamente a /login también permite volver desde recuperación', async ({
  page,
}) => {
  await page.goto('/login');
  const forgot = page.getByRole('link', { name: '¿Olvidaste tu contraseña?' });
  await forgot.click();
  await page.getByRole('link', { name: 'Volver a iniciar sesión' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(forgot).toBeVisible();

  await forgot.click();
  await page.getByRole('button', { name: 'Volver a iniciar sesión' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(forgot).toBeVisible();
});
