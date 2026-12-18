import { test, expect } from '@playwright/test';

for (const [width, font, wrapped] of [
  [1100, 16, false],
  [1260, 16, false],
  [1560, 16, false],
  [668, 16, true],
  [1100, 32, true],
] as const) {
  test(`composer footer alignment at ${width}px with ${font}px text`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 880 });
    await page.goto('/?fixture');
    const composer = page.locator('.composer');
    await composer.waitFor();
    await page.addStyleTag({
      content: `:root { font-size: ${font}px !important }`,
    });
    const { hint, choice, checkbox, save, outer } = await composer.evaluate(
      (el) => {
        const box = (node: Element) => {
          const { top, bottom, left, right, height } =
            node.getBoundingClientRect();
          return { top, bottom, left, right, height, center: top + height / 2 };
        };
        return {
          hint: box(el.querySelector('.hint')!),
          choice: box(el.querySelector('.paste-choice')!),
          checkbox: box(el.querySelector('input')!),
          save: box(el.querySelector('button')!),
          outer: box(el),
        };
      },
    );
    expect(save.height).toBe(1.75 * font);
    expect(Math.abs(save.center - checkbox.center)).toBeLessThan(1);
    expect(choice.right).toBeLessThan(save.left);
    expect(save.right).toBeLessThan(outer.right);
    expect(save.bottom).toBeLessThan(outer.bottom);
    if (wrapped) {
      expect(hint.bottom).toBeLessThanOrEqual(choice.top);
    } else {
      expect(Math.abs(hint.center - save.center)).toBeLessThan(1);
      expect(hint.right).toBeLessThan(choice.left);
      expect(outer.bottom - save.center).toBeCloseTo(22, 0);
    }
  });
}

test('composer tab order follows the checkbox and Save note button', async ({
  page,
  browserName,
}) => {
  await page.goto('/?fixture');
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  const checkbox = page.getByRole('checkbox', {
    name: 'Keep formatting on paste',
  });
  const save = page.getByRole('button', { name: 'Save note', exact: true });
  await editor.fill('Keyboard save');
  await checkbox.focus();
  await checkbox.press('Space');
  await expect(checkbox).not.toBeChecked();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(save).toBeFocused();
  await save.press('Enter');
  await expect(page.locator('.note-card .markdown-view')).toHaveText(
    'Keyboard save',
  );
});
