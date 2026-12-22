import { test, expect, type Page } from '@playwright/test';
const size = (page: Page, width: number) =>
  page.setViewportSize({ width, height: 760 });
const toggle = (page: Page, name: string) =>
  page.locator('button[aria-controls="workspace-' + name + '"]');
async function visible(page: Page, ...panels: string[]) {
  for (const name of ['groups', 'details', 'help']) {
    await expect(toggle(page, name)).toHaveAttribute(
      'aria-expanded',
      String(panels.includes(name)),
    );
    await expect(page.locator('#workspace-' + name)).toBeVisible({
      visible: panels.includes(name),
    });
  }
}
test('Favorites and Details touch at one divider and retain their widths', async ({
  page,
}) => {
  await size(page, 1320);
  await page.goto('/?fixture');
  const details = page.locator('#workspace-details');
  await expect(details).toHaveCSS('border-left-width', '1px');
  await toggle(page, 'groups').click();
  const groups = page.locator('#workspace-groups');
  for (const help of [false, true]) {
    if (help) await toggle(page, 'help').click();
    await expect(groups).toHaveCSS('width', '240px');
    await expect(details).toHaveCSS('width', '240px');
    await expect(details).toHaveCSS('border-left-width', '1px');
    await expect(groups).toHaveCSS('border-right-width', '0px');
    const box = (await groups.boundingBox())!;
    expect((await details.boundingBox())!.x).toBe(box.x + box.width);
  }
});
test('narrow windows keep the leftmost panel, switch, and never restore a wider layout', async ({
  page,
}) => {
  await size(page, 1350);
  await page.goto('/?fixture');
  await toggle(page, 'groups').click();
  await toggle(page, 'help').click();
  await size(page, 1051);
  await visible(page, 'groups', 'details', 'help');
  await page.getByRole('button', { name: 'Start troubleshooting' }).focus();
  await size(page, 1050);
  await visible(page, 'groups');
  await expect(toggle(page, 'help')).toBeFocused();
  await size(page, 1350);
  await visible(page, 'groups');
  await page.reload();
  await visible(page, 'groups');
  await size(page, 1050);
  for (const name of ['details', 'help', 'groups']) {
    await toggle(page, name).click();
    await visible(page, name);
  }
  await toggle(page, 'groups').click();
  await visible(page);
  await size(page, 1350);
  await visible(page);
  await page.reload();
  await visible(page);
});
test('narrow startup reconciles saved panels and leaves an active session running', async ({
  page,
}) => {
  await size(page, 1300);
  await page.goto('/?fixture');
  await toggle(page, 'help').click();
  await visible(page, 'details', 'help');
  await page.goto('about:blank');
  await size(page, 900);
  await page.goto('/?fixture');
  await visible(page, 'details');
  await toggle(page, 'help').click();
  await page.getByRole('button', { name: 'Start troubleshooting' }).click();
  await toggle(page, 'groups').click();
  await visible(page, 'groups');
  await toggle(page, 'help').click();
  await expect(
    page.getByRole('button', { name: 'Stop', exact: true }),
  ).toBeVisible();
  await size(page, 1250);
  await visible(page, 'help');
});
test('narrowing leaves a single default Details panel and its focus alone', async ({
  page,
}) => {
  await size(page, 1300);
  await page.goto('/?fixture');
  const details = page.locator('#workspace-details');
  await visible(page, 'details');
  await details.focus();
  await size(page, 1050);
  await visible(page, 'details');
  await expect(details).toBeFocused();
});

test('wide panel changes preserve other choices saved by another tab', async ({
  page,
  context,
}) => {
  await size(page, 1350);
  await page.goto('/?fixture');
  const other = await context.newPage();
  await size(other, 1350);
  await other.goto('/?fixture');
  await visible(other, 'details');
  await toggle(page, 'details').click();
  await toggle(other, 'groups').click();
  await page.reload();
  await visible(page, 'groups');
});
