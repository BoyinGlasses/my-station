import { test, expect } from '@playwright/test';

test('@smoke R10: no-WebGL fallback stays in 2D without infinite retry loop or crashes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.addInitScript(() => {
    localStorage.setItem('office-tips', 'seen');
    localStorage.removeItem('office-lite');
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') return null;
      return orig.apply(this, [type, ...args] as Parameters<typeof orig>);
    } as typeof orig;
  });

  await page.goto('/?demo');
  await expect(page.locator('#lite')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#stage .no-webgl-msg')).toHaveCount(1);

  // Clicking 3D again must not enter the old 20Hz setTimeout loop or duplicate fallback banners.
  await page.locator('[data-view="3d"]').click();
  await page.waitForTimeout(400);
  await expect(page.locator('#lite')).toBeVisible();
  await expect(page.locator('#stage .no-webgl-msg')).toHaveCount(1);
  expect(errors).toEqual([]);
});
