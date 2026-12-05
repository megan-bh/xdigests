import { test, expect } from '@playwright/test';

test.describe('Export Functionality', () => {
  // These tests require authenticated state with bookmarks. Export lives in
  // Settings → Your Data.

  test.skip('should open export dialog', async ({ page }) => {
    await page.goto('/settings');
    
    // Click export button
    await page.getByRole('button', { name: 'Export' }).click();
    
    // Dialog should open
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByText('Export Bookmarks')).toBeVisible();
  });

  test.skip('should show format options', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('button', { name: 'Export' }).click();
    
    await expect(page.getByText('JSON')).toBeVisible();
    await expect(page.getByText('CSV')).toBeVisible();
    await expect(page.getByText('Markdown')).toBeVisible();
  });

  test.skip('should download file when export clicked', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('button', { name: 'Export' }).click();
    
    // Select JSON format
    await page.getByText('JSON').click();
    
    // Wait for download
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: /Download JSON/ }).click(),
    ]);
    
    // Check filename
    expect(download.suggestedFilename()).toMatch(/bookmarks-\d+\.json/);
  });
});
