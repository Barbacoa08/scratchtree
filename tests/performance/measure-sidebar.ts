import type { WorkspaceController } from '../../src/lib/workspace/controller';
import {
  broadSize,
  initialTerm,
  localTerm,
  orderedIds,
  remoteTerm,
  type SidebarTimingRepository,
} from './sidebar-fixture';

export interface SidebarSample {
  phase: string;
  ms: number;
  settledMs: number;
  total: number;
  ids: string[];
  scheduledMs?: number;
  inputLagMs?: number;
}

const frames = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function until(test: () => boolean, label: string, debug: () => string) {
  if (test()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!test()) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve();
    });
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error(label + ' timed out. ' + debug()));
    }, 10_000);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  });
}

function visible() {
  if (document.visibilityState !== 'visible')
    throw new Error('Keep the native timing window visible.');
}

function inputQuery(input: HTMLInputElement, query: string) {
  visible();
  const start = performance.now();
  input.value = query;
  input.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertText' }),
  );
  return start;
}

export async function measureSidebar(
  controller: WorkspaceController,
  repository: SidebarTimingRepository,
) {
  const input = document.querySelector<HTMLInputElement>('input#search');
  const stream = document.querySelector<HTMLElement>('.note-stream');
  if (!input || !stream)
    throw new Error('The search input or result stream is missing.');
  const items = controller.state.snapshot.items;
  const target = items.at(-1)!;
  const broad = orderedIds(items.slice(-broadSize));
  const nearLimit = orderedIds(items.filter((item) => item.kind === 'note'));
  const samples: SidebarSample[] = [];

  function displayed() {
    const label =
      document
        .querySelector('.stream-header [role="status"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim() ?? '';
    const match = /^(\d+) results? found(?:\s*·\s*(\d+) shown)?$/.exec(label);
    const cards = [
      ...stream!.querySelectorAll<HTMLElement>('article[data-entry-id]'),
    ];
    return {
      label,
      total: match ? Number(match[1]) : null,
      shown: match?.[2] === undefined ? null : Number(match[2]),
      ids: cards.map((card) => card.dataset.entryId ?? ''),
    };
  }

  async function record(
    phase: string,
    expected: string[],
    start: number,
    extra = () => true,
  ) {
    if (start <= 0)
      throw new Error(phase + ' did not receive an acknowledgment.');
    const total = expected.length;
    const ids = expected.slice(0, 20);
    function ready() {
      const result = displayed();
      return (
        result.total === total &&
        (total > 20
          ? result.shown === 20
          : result.shown === null || result.shown === total) &&
        result.ids.length === ids.length &&
        result.ids.every((id, index) => id === ids[index]) &&
        extra()
      );
    }
    const debug = () => JSON.stringify(displayed());
    await until(ready, phase, debug);
    const settledMs = performance.now() - start;
    await frames();
    const ms = performance.now() - start;
    visible();
    if (!ready())
      throw new Error(phase + ' changed after settlement. ' + debug());
    const sample: SidebarSample = {
      phase,
      ms,
      settledMs,
      total,
      ids: displayed().ids,
    };
    samples.push(sample);
    return sample;
  }

  const search = (phase: string, query: string, expected: string[]) =>
    record(phase, expected, inputQuery(input, query));

  input.focus();
  await frames();

  await search('cold', initialTerm, [target.id]);
  await search('warmAbsent', 'xyzzymissing', []);
  await search('warmBroad', 'review', broad);
  const article = stream.querySelector('article[data-entry-id]')!;
  const context = article.querySelector('.match-context');
  if (
    !context?.textContent?.includes('We agreed on one change') ||
    !context.querySelector('strong') ||
    !context.querySelector('em') ||
    !context.querySelector('code') ||
    context.textContent.includes('Choose the smallest change.')
  )
    throw new Error(
      'The body result does not show the expected formatted context.',
    );

  const disclosure = [
    ...article.querySelectorAll<HTMLButtonElement>('button'),
  ].find((button) => button.textContent?.trim() === 'Show original note');
  if (!disclosure)
    throw new Error('The body result has no original-note disclosure.');
  const originalStart = performance.now();
  disclosure.click();
  await record('original', broad, originalStart, () =>
    Boolean(
      article
        .querySelector('.original-note')
        ?.textContent?.includes('Choose the smallest change.'),
    ),
  );
  input.focus();
  await search('nearLimit', 'journal', nearLimit);

  const queries = ['review', 'rev', 'jour', 'journal', 'j', initialTerm];
  const burstStart = performance.now();
  const gap = 30;
  let lastStart = burstStart;
  for (const [index, query] of queries.entries()) {
    if (index)
      await delay(Math.max(0, burstStart + index * gap - performance.now()));
    lastStart = inputQuery(input, query);
  }
  const rapid = await record('rapid', [target.id], lastStart);
  rapid.inputLagMs = Math.max(
    0,
    lastStart - (burstStart + (queries.length - 1) * gap),
  );
  rapid.scheduledMs = rapid.ms + rapid.inputLagMs;

  const edited = target.markdown.replace(initialTerm, localTerm);
  controller.editContext(target.id, edited);
  if (!(await controller.finishEdit(target.id)))
    throw new Error('The synthetic edit did not save.');
  await record('editRefresh', [], repository.saveAcknowledgedAt);
  await search('afterEdit', localTerm, [target.id]);

  // Deliver a new immutable, same-epoch snapshot through the controller's
  // ordinary remote refresh path while the now-stale saved query is open.
  const editedAgain = edited.replace(localTerm, remoteTerm);
  repository.snapshot = {
    ...repository.snapshot,
    items: repository.snapshot.items.map((item) =>
      item.id === target.id ? { ...item, markdown: editedAgain } : item,
    ),
  };
  if (!(await controller.refreshFromRepository()))
    throw new Error('The synthetic incoming snapshot did not refresh.');
  await record('incomingRefresh', [], repository.incomingDeliveredAt);
  await search('afterIncoming', remoteTerm, [target.id]);

  return samples;
}
