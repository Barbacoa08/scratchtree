import { expect, test, type Locator } from '@playwright/test';

async function expectSurface(surface: Locator, theme: string) {
  const channels = await surface.evaluate((el) =>
    getComputedStyle(el)
      .backgroundColor.match(/[\d.]+/g)!
      .slice(0, 3)
      .map(Number),
  );
  for (const channel of channels) {
    if (theme === 'light') expect(channel).toBeGreaterThan(200);
    else expect(channel).toBeLessThan(60);
  }
}

for (const theme of ['light', 'dark']) {
  test(`${theme} pointer selection distinguishes stream and Search focus before and after assigning color`, async ({
    page,
  }) => {
    await page.goto('/?fixture');
    await page
      .getByRole('radio', {
        name: theme === 'light' ? 'Light' : 'Dark',
        exact: true,
      })
      .check();
    const capture = page.getByRole('textbox', { name: 'New note Markdown' });
    await capture.fill('Review the release checklist');
    await capture.press('Enter');
    const note = page.getByRole('article', { name: 'Saved note' });
    const stream = page.getByRole('region', { name: 'Note stream' });
    const focus = theme === 'light' ? 'rgb(0, 91, 181)' : 'rgb(146, 202, 255)';
    const slate =
      theme === 'light' ? 'rgb(107, 123, 138)' : 'rgb(105, 122, 139)';

    await note.click();
    await expect(stream).toBeFocused();
    await expect(note).toHaveCSS('outline-width', '2px');
    await expect(note).toHaveCSS('outline-color', focus);
    await page.getByRole('searchbox').focus();
    await expect(note).toHaveClass(/selected/);
    await expect(note).toHaveCSS('outline-width', '1px');
    await expect(note).toHaveCSS('outline-color', slate);
    await expect(note).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');

    await capture.focus();
    await capture.press('Escape');
    await expect(stream).toBeFocused();
    await expect(note).toHaveCSS('outline-width', '2px');
    await expect(note).toHaveCSS('outline-color', focus);

    await page.keyboard.press('e');
    await expect(note).toHaveClass(/editing/);
    await expect(note).toHaveCSS('border-color', focus);

    await page.keyboard.press('Escape');
    await page.keyboard.press('l');
    await page.getByRole('button', { name: 'Pink', exact: true }).click();
    await page.getByRole('searchbox').focus();
    const marker = await note
      .getByRole('button', { name: 'Reorder note', exact: true })
      .evaluate((button) => getComputedStyle(button).color);
    await expect(note).toHaveCSS('outline-width', '1px');
    await expect(note).toHaveCSS('outline-color', marker);
    await expect(note).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
    await note.click();
    await expect(stream).toBeFocused();
    await expect(note).toHaveCSS('outline-width', '2px');
    await expect(note).toHaveCSS('outline-color', marker);
    await expect(note).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
  });

  test(`${theme} palette and move dialog remain usable at 150% text`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await page.goto('/?fixture');
    const appearance = page.getByRole('radio', {
      name: theme === 'light' ? 'Light' : 'Dark',
      exact: true,
    });
    await appearance.check();
    await page.addStyleTag({ content: ':root { font-size: 24px !important }' });
    await appearance.focus();
    await expect(appearance).toBeFocused();
    const capture = page.getByRole('textbox', { name: 'New note Markdown' });
    await capture.fill('A **theme** example');
    await capture.press('Enter');
    const card = page.getByRole('article').first();
    await card.click();
    await page.keyboard.press('x');
    await expect(card).toHaveClass(/done/);
    await page.keyboard.press('l');
    const palette = page.getByRole('dialog', { name: 'Assign color' });
    await expectSurface(palette, theme);
    const paletteBox = (await palette.boundingBox())!;
    expect(paletteBox.x).toBeGreaterThanOrEqual(0);
    expect(paletteBox.y).toBeGreaterThanOrEqual(0);
    expect(paletteBox.x + paletteBox.width).toBeLessThanOrEqual(800);
    expect(paletteBox.y + paletteBox.height).toBeLessThanOrEqual(600);
    await palette.getByRole('button', { name: 'Blue', exact: true }).click();
    await expect(palette).toHaveCount(0);
    await page.keyboard.press('m');
    const move = page.getByRole('dialog', { name: 'Move notes' });
    await expectSurface(move, theme);
    await expect(
      move.getByRole('searchbox', { name: 'Search destinations' }),
    ).toBeFocused();
    const dialogBox = (await move.boundingBox())!;
    expect(dialogBox.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(800);
    expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(600);
    await page.keyboard.press('Escape');
    await expect(move).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(800);
  });
}
