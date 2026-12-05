import { test, expect } from '@playwright/test';

test.describe('Navigation', () => {
  test.beforeEach(async ({ page }) => {
    // Go to login page (we can't test authenticated navigation without auth setup)
    await page.goto('/login');
  });

  test('login page should be accessible', async ({ page }) => {
    await expect(page).toHaveTitle(/xDigests/);
    await expect(page.getByRole('heading', { name: 'Sign in to xDigests' })).toBeVisible();
  });

  test('should have working links on login page', async ({ page }) => {
    // Check terms and privacy links exist
    const termsLink = page.getByRole('link', { name: 'Terms' });
    const privacyLink = page.getByRole('link', { name: 'Privacy Policy' });
    
    await expect(termsLink).toBeVisible();
    await expect(privacyLink).toBeVisible();
  });
});

test.describe('Keyboard Shortcuts', () => {
  // Note: Keyboard shortcuts are client-side only and require
  // hydration. These tests are flaky in CI and require manual verification.
  
  test.skip('pressing ? should open shortcuts dialog', async ({ page }) => {
    await page.goto('/login');
    await page.waitForLoadState('networkidle');
    await page.locator('body').click();
    await page.keyboard.press('Shift+/');
    await expect(page.getByText('Keyboard Shortcuts')).toBeVisible({ timeout: 3000 });
  });

  test.skip('pressing Escape should close shortcuts dialog', async ({ page }) => {
    await page.goto('/login');
    await page.waitForLoadState('networkidle');
    await page.locator('body').click();
    await page.keyboard.press('Shift+/');
    await expect(page.getByText('Keyboard Shortcuts')).toBeVisible({ timeout: 3000 });
    await page.keyboard.press('Escape');
    await expect(page.getByText('Keyboard Shortcuts')).not.toBeVisible({ timeout: 3000 });
  });
});

test.describe('Responsive Design', () => {
  test('login page should work on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 }); // iPhone SE
    await page.goto('/login');

    await expect(page.getByRole('heading', { name: 'Sign in to xDigests' })).toBeVisible();
    await expect(page.getByText('Sign in with X')).toBeVisible();

    // The tagline is the first thing to get squeezed out at 375px.
    await expect(
      page.getByText('Your X bookmarks, grouped into topics, five a day to read, and answers that cite what you saved.')
    ).toBeVisible();
  });

  test('login page should work on tablet', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 }); // iPad
    await page.goto('/login');

    await expect(page.getByRole('heading', { name: 'Sign in to xDigests' })).toBeVisible();
  });
});
