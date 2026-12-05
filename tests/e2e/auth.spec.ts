import { test, expect } from '@playwright/test';

test.describe('Authentication', () => {
  test('should show the login page with the X sign-in button', async ({ page }) => {
    await page.goto('/login');

    await expect(page.getByRole('heading', { name: 'Sign in to xDigests' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign in with X' })).toHaveAttribute('href', '/api/auth/x');
  });

  test('should explain a failed sign-in that was not the user’s fault', async ({ page }) => {
    await page.goto('/login?error=service_unavailable');

    await expect(page.getByText('xDigests is having trouble right now')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Try again with X' })).toBeVisible();
  });

  test('landing page CTA starts Sign in with X', async ({ page }) => {
    await page.goto('/');

    // Checked by attribute, never followed: the start route sets OAuth cookies
    // and redirects to x.com.
    await expect(page.getByRole('link', { name: 'Sign in with X' }).first()).toHaveAttribute('href', '/api/auth/x');
  });

  test.skip('should redirect to login when accessing protected routes', async ({ page }) => {
    // Skip: Requires real middleware setup with Supabase
    await page.goto('/bookmarks');
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe('Logout', () => {
  test.skip('should log out user and redirect to login', async ({ page }) => {
    // Requires authenticated state
  });
});
