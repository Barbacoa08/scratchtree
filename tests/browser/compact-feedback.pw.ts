import { test, expect, type Page } from '@playwright/test';

const panel = (page: Page) =>
  page.locator('.workspace-feedback.compact:not(.sr-only)');
const retry = (page: Page) =>
  page.getByRole('button', { name: 'Retry sync', exact: true });
const composer = (page: Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });

async function sync(
  page: Page,
  state: 'needs-sync' | 'syncing' | 'up-to-date' | 'offline',
  detail: string | null = null,
) {
  await page.evaluate((value) => (window as any).authUiFixture.setSync(value), {
    state,
    detail,
  });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 700 });
  await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
  await page.goto('/?fixture&authFixture');
  await composer(page).waitFor();
  await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'));
});

test('Offline stays in Details without a compact warning or completion', async ({
  page,
}) => {
  await composer(page).focus();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'offline',
      lastConfirmed: Date.UTC(2026, 0, 1),
      recoveries: 1,
    }),
  );
  await page.clock.runFor(4000);
  await expect(panel(page)).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await page.getByRole('button', { name: 'Show Details' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Offline' }),
  ).toBeVisible();
  await page.getByText('Sync details', { exact: true }).click();
  await expect(page.getByText(/Last confirmed/)).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Recovery options' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Hide Details' }).click();
  await sync(page, 'syncing');
  await sync(page, 'up-to-date');
  await page.clock.runFor(1000);
  await expect(panel(page)).toHaveCount(0);
});

test('short warnings leave no panel, hidden Retry, or delayed completion', async ({
  page,
}) => {
  await sync(
    page,
    'needs-sync',
    'Some changes are awaiting server confirmation.',
  );
  await page.clock.runFor(499);
  await expect(panel(page)).toHaveCount(0);
  await expect(retry(page)).toHaveCount(0);
  await sync(page, 'syncing');
  await page.clock.runFor(100);
  await sync(page, 'up-to-date');
  await page.clock.runFor(4000);
  await expect(panel(page)).toHaveCount(0);
});

test('the latest warning appears at 500 ms and becomes a completion in place for the rest of three seconds', async ({
  page,
}) => {
  await composer(page).focus();
  await sync(page, 'needs-sync', 'Waiting');
  await page.clock.runFor(300);
  await sync(page, 'needs-sync', 'Offline');
  await page.clock.runFor(200);
  await expect(panel(page)).toContainText('Offline');
  const original = await panel(page).elementHandle();
  await page.clock.runFor(400);
  await sync(page, 'up-to-date');
  await expect(retry(page)).toHaveCount(0);
  await expect(panel(page)).toContainText(
    'Sync complete. This notification will close automatically.',
  );
  await page.clock.runFor(2599);
  expect(
    await original!.evaluate((node) => node.matches('.compact:not(.sr-only)')),
  ).toBe(true);
  await page.clock.runFor(1);
  await expect(panel(page)).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
});

test('a long retry waits for confirmation and a renewed warning cancels dismissal', async ({
  page,
}) => {
  await sync(page, 'needs-sync');
  await page.clock.runFor(4000);
  await retry(page).press('Enter');
  await page.clock.runFor(4000);
  await expect(panel(page).getByText('Syncing', { exact: true })).toBeVisible();
  await sync(page, 'up-to-date');
  await page.clock.runFor(1500);
  await expect(panel(page)).toContainText('Sync complete');
  await sync(page, 'needs-sync', 'Offline again');
  await page.clock.runFor(4000);
  await expect(panel(page)).toContainText('Offline again');
  await expect(panel(page)).not.toContainText('complete');
  await sync(page, 'up-to-date');
  await page.clock.runFor(2000);
  await expect(panel(page)).toHaveCount(0);
});

test('a failed local capture keeps the source and never announces success during a slow retry', async ({
  page,
}) => {
  await page.evaluate(() => ((window as any).__test.repo.fail = 'save'));
  await composer(page).focus();
  await page.keyboard.insertText('Review the checklist');
  await composer(page).press('Enter');
  const save = page.getByRole('button', { name: 'Retry save', exact: true });
  await page.clock.runFor(499);
  await expect(save).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Editor status' }),
  ).not.toContainText('Needs retry');
  await page.clock.runFor(1);
  await expect(panel(page).getByRole('alert')).toContainText('failure');
  await expect(page.locator('.failed-capture')).toContainText(
    'Review the checklist',
  );
  await expect(composer(page)).toHaveText('');
  await page.evaluate(() => {
    const t = (window as any).__test;
    t.repo.fail = null;
    t.repo.delaySave = new Promise<void>(
      (resolve) => (t.releaseSave = resolve),
    );
  });
  await save.press('Enter');
  await page.clock.runFor(3500);
  await expect(panel(page)).not.toContainText('complete');
  await expect(panel(page)).toContainText('Saving');
  await composer(page).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Newer draft');
  await page.evaluate(() => (window as any).__test.releaseSave());
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'Review the checklist',
  );
  await expect(composer(page)).toHaveText('Newer draft');
  await expect(panel(page)).toContainText('Note saved.');
  await page.clock.runFor(2000);
  await expect(panel(page)).toHaveCount(0);
});

test('opening Details bypasses a pending reveal and clears its timers', async ({
  page,
}) => {
  await sync(page, 'needs-sync');
  await page.clock.runFor(250);
  await page
    .getByRole('button', { name: 'Show Details', exact: true })
    .press('Enter');
  await expect(retry(page)).toBeVisible();
  await sync(page, 'up-to-date');
  await page
    .getByRole('button', { name: 'Hide Details', exact: true })
    .press('Enter');
  await page.clock.runFor(500);
  await expect(panel(page)).toHaveCount(0);
});

test('both the warning and completion leave the Save note button clear', async ({
  page,
}) => {
  const save = page.getByRole('button', { name: 'Save note', exact: true });
  for (const state of ['needs-sync', 'up-to-date'] as const) {
    await sync(page, state);
    await page.clock.runFor(500);
    const box = (await panel(page).boundingBox())!;
    const button = (await save.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(button.y);
    const capture = (await page.locator('.composer').boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(capture.y);
  }
});

test('clearing an editor warning cannot end an overlapping sync retry', async ({
  page,
}) => {
  await sync(page, 'needs-sync');
  await page.clock.runFor(500);
  await page.evaluate(() =>
    (window as any).__test.controller.feedback('', 'Local warning'),
  );
  await sync(page, 'syncing');
  await page.evaluate(() =>
    (window as any).__test.controller.feedback('Ready'),
  );
  await page.clock.runFor(3500);
  await expect(panel(page)).toContainText('Syncing');
  await sync(page, 'up-to-date');
  await expect(panel(page)).toContainText('Sync complete');
});

test('dismissing a reorder conflict never announces a successful write', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { controller, repo } = (window as any).__test;
    for (const text of ['One', 'Two', 'Three']) {
      controller.editSource(text);
      await controller.save();
    }
    const items = repo.snapshot.items;
    controller.stageKeyboardReorder([items[2].id], -1);
    items[0].position = 1;
    items[1].position = 0;
    await controller.refreshFromRepository();
  });
  await page.clock.runFor(500);
  await page
    .getByRole('button', { name: 'Dismiss reorder conflict' })
    .press('Enter');
  await expect(panel(page)).toContainText('close automatically');
  await expect(panel(page)).not.toContainText(/complete|saved/i);
});

test('keyboard Retry completion returns focus to the stream', async ({
  page,
}) => {
  await composer(page).focus();
  await page.keyboard.insertText('Checklist');
  await composer(page).press('Enter');
  const stream = page.getByRole('region', { name: 'Note stream' });
  await page.evaluate(() => ((window as any).__test.repo.fail = 'completion'));
  await stream.press('x');
  await page.clock.runFor(500);
  await page.evaluate(() => ((window as any).__test.repo.fail = null));
  await page.getByRole('button', { name: 'Retry completion' }).press('Enter');
  await expect(page.getByRole('article', { name: 'Saved note' })).toHaveClass(
    /done/,
  );
  await expect(stream).toBeFocused();
  await expect(panel(page)).toContainText('Work complete');
});

test('the narrow panel fits between navigation and Save note', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 600 });
  await sync(page, 'needs-sync');
  await page.clock.runFor(500);
  const box = (await panel(page).boundingBox())!;
  const nav = (await page.locator('.sidebar').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(nav.x + nav.width);
});

test('a settled sync warning never follows a later routine sync during an editor warning', async ({
  page,
}) => {
  await sync(page, 'needs-sync');
  await page.clock.runFor(500);
  await page.evaluate(() =>
    (window as any).__test.controller.feedback('', 'Still working'),
  );
  await sync(page, 'up-to-date');
  await sync(page, 'syncing');
  await page.evaluate(() =>
    (window as any).__test.controller.feedback('Ready'),
  );
  await page.clock.runFor(3000);
  await expect(panel(page)).toHaveCount(0);
});

test('dismissing recovery with already confirmed notes does not announce a new sync', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.getByRole('button', { name: 'Show Details' }).click();
  await page.getByRole('button', { name: 'Show open tabs' }).click();
  await page.getByRole('button', { name: 'Hide Details' }).waitFor();
  await page.evaluate(() =>
    (window as any).authUiFixture.setSync({
      state: 'up-to-date',
      recoveries: 1,
    }),
  );
  await page.getByText('Sync details', { exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Recovery options' }).press('Enter');
  await page.setViewportSize({ width: 850, height: 700 });
  await page.getByRole('button', { name: 'Show Details' }).waitFor();
  await page.getByRole('button', { name: 'Dismiss recovery' }).press('Enter');
  await expect(panel(page)).toContainText('close automatically');
  await expect(panel(page)).not.toContainText('Sync complete');
});

test('marking an existing note done cannot acknowledge a failed capture', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { controller, repo } = (window as any).__test;
    controller.editSource('Existing note');
    await controller.save();
    controller.editSource('Unsubmitted');
    repo.fail = 'save';
    await controller.save();
  });
  await page.clock.runFor(500);
  await expect(panel(page).getByRole('alert')).toContainText('failure');
  expect(
    await page.evaluate(() => {
      const t = (window as any).__test;
      return t.controller.setNoteDone(t.repo.snapshot.items[0].id, true);
    }),
  ).toBe(false);
  await expect(panel(page).getByRole('alert')).toContainText('failure');
  await expect(panel(page)).not.toContainText(/complete|saved/i);
});

test('the exact navigation retry acknowledges completion', async ({ page }) => {
  await page.evaluate(async () => {
    const { controller, repo } = (window as any).__test;
    repo.fail = 'navigate';
    await controller.openLocation({ scope: 'trash', itemId: null });
    repo.fail = null;
  });
  await page.clock.runFor(500);
  await panel(page)
    .getByRole('button', { name: 'Retry action' })
    .press('Enter');
  expect(
    await page.evaluate(
      () => (window as any).__test.controller.state.location.scope,
    ),
  ).toBe('trash');
  await expect(panel(page)).toContainText('Work complete');
});

test('a different color change cannot confirm the failed color choice', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { controller, repo } = (window as any).__test;
    for (const text of ['First', 'Second']) {
      controller.editSource(text);
      await controller.save();
    }
    repo.fail = 'color';
    await controller.setItemColor(repo.snapshot.items[0].id, 'red');
    repo.fail = null;
  });
  await page.clock.runFor(500);
  await expect(
    panel(page).getByRole('button', { name: 'Retry action' }),
  ).toBeVisible();
  await page.evaluate(async () => {
    const { controller, repo } = (window as any).__test;
    await controller.setItemColor(repo.snapshot.items[1].id, 'blue');
  });
  await expect(panel(page)).toContainText('close automatically');
  await expect(panel(page)).not.toContainText('complete');
});

test('the last card can scroll clear of a persistent warning at 150% text', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = '24px';
    const { controller } = (window as any).__test;
    for (const text of ['One', 'Two', 'Three', 'Four']) {
      controller.editSource(text);
      await controller.save();
    }
  });
  await sync(
    page,
    'needs-sync',
    'Some changes are awaiting server confirmation.',
  );
  await page.clock.runFor(500);
  await page
    .locator('.note-stream')
    .evaluate((node) => (node.scrollTop = node.scrollHeight));
  const card = (await page
    .getByRole('article', { name: 'Saved note' })
    .last()
    .boundingBox())!;
  const box = (await panel(page).boundingBox())!;
  expect(card.y + card.height).toBeLessThanOrEqual(box.y);
});

for (const failure of ['undo', 'checkpoint']) {
  test(`repeating Undo acknowledges its captured retry after ${failure} fails`, async ({
    page,
  }) => {
    await page.evaluate(async (failure) => {
      const { controller, repo } = (window as any).__test;
      controller.editSource('Restore me');
      await controller.save();
      await controller.remove(repo.snapshot.items[0].id);
      if (failure === 'checkpoint') controller.editSource('Pending draft');
      repo.fail = failure;
    }, failure);
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.press('Enter');
    await page.clock.runFor(500);
    await expect(panel(page).getByRole('alert')).toContainText(
      failure + ' failure',
    );
    await page.evaluate(() => ((window as any).__test.repo.fail = null));
    await undo.press('Enter');
    await expect(
      page.getByRole('article', { name: 'Saved note' }),
    ).toContainText('Restore me');
    await expect(panel(page)).toContainText('Work complete');
  });
}

test('a pending draft save cannot confirm a failed Copy', async ({ page }) => {
  await page.evaluate(() => {
    const t = (window as any).__test;
    const checkpoint = t.repo.checkpointDraft.bind(t.repo);
    t.repo.checkpointDraft = async (...args: unknown[]) => {
      await new Promise<void>((resolve) => (t.finishDraft = resolve));
      return checkpoint(...args);
    };
    t.controller.editSource('Still writing');
    t.controller.feedback('', 'Copy failed');
  });
  await page.clock.runFor(500);
  await expect(panel(page).getByRole('alert')).toContainText('Copy failed');
  await page.evaluate(() => (window as any).__test.finishDraft());
  await expect(panel(page)).toContainText('close automatically');
  await expect(panel(page)).not.toContainText(/complete|saved/i);
});
