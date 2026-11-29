import type { WorkspaceSnapshot } from '../../src/lib/domain/notes';

type Phase =
  | 'coldOpen'
  | 'warmOpen'
  | 'firstSelective'
  | 'selective'
  | 'broad'
  | 'absent'
  | 'rapidSelective'
  | 'rapidAbsent';
interface Sample {
  phase: Phase;
  ms: number;
}
export interface TimingSource {
  commit: string;
  sha256: string;
}
export type TimingReport =
  { items: number; userAgent: string; samples: Sample[] } | { error: string };
export type BuiltTimingReport = TimingReport & { source: TimingSource };

const dialogSelector = 'dialog[open][aria-label="Move notes"]';
const frames = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

function key(target: HTMLElement, value: string) {
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: value,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function type(input: HTMLInputElement, query: string) {
  input.value = query;
  input.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertText' }),
  );
}

function until(predicate: () => boolean, label: string): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!predicate()) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve();
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      const dialog = document.querySelector(dialogSelector);
      const options = dialog?.querySelectorAll('[role="option"]').length;
      const selected = dialog?.querySelector('[aria-selected="true"]');
      const error = dialog?.querySelector('[role="alert"]')?.textContent;
      reject(
        new Error(
          `Timed out waiting for ${label}. Rendered options ${options}, selected ${selected?.getAttribute('data-destination')}. ${error ?? ''}`,
        ),
      );
    }, 12_000);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  });
}

function matches(destination: string | null, minimumTotal: number) {
  const dialog = document.querySelector(dialogSelector);
  const list = dialog?.querySelector('[role="listbox"][aria-busy="false"]');
  if (!list) return false;
  const selected = list.querySelector('[role="option"][aria-selected="true"]');
  if (destination === null)
    return (
      !list.querySelector('[role="option"]') &&
      dialog?.textContent?.includes('No matching destinations.') === true
    );
  return (
    selected?.getAttribute('data-destination') === destination &&
    Number(selected.getAttribute('aria-setsize')) >= minimumTotal
  );
}

export async function measureMoves(
  snapshot: WorkspaceSnapshot,
): Promise<TimingReport> {
  if (snapshot.items.length !== 19_500)
    throw new Error(
      `Expected 19,500 fixture items, got ${snapshot.items.length}.`,
    );
  function id(title: string): string {
    const item = snapshot.items.find(
      (note) => note.markdown.split(/[\r\n]/u, 1)[0] === title,
    );
    if (!item) throw new Error(`Missing fixture note ${title}.`);
    return item.id;
  }
  const source = `[data-entry-id="${id('Note 0001')}"]`;
  const selective = id('Note 0999');
  const broad = id('Note 0002');
  const samples: Sample[] = [];
  await until(() => Boolean(document.querySelector(source)), 'source card');
  document.querySelector<HTMLElement>(source)!.click();
  await frames();

  async function measure(
    phase: Phase,
    action: () => void,
    answered: () => boolean,
  ) {
    if (document.visibilityState !== 'visible')
      throw new Error(`${phase} started in a hidden window.`);
    const start = performance.now();
    action();
    await until(answered, phase);
    await frames();
    const ms = performance.now() - start;
    if (document.visibilityState !== 'visible' || !answered())
      throw new Error(
        `${phase} did not stay ready through a display opportunity.`,
      );
    samples.push({ phase, ms });
  }

  async function open(phase: 'coldOpen' | 'warmOpen') {
    const stream = document.querySelector<HTMLElement>(
      '[aria-label="Note stream"]',
    )!;
    stream.focus();
    await measure(
      phase,
      () => key(stream, 'm'),
      () =>
        matches('live', 19_500) && document.activeElement?.id === 'move-search',
    );
    return document.querySelector<HTMLInputElement>('#move-search')!;
  }

  let input = await open('coldOpen');
  for (let round = 0; round < 4; round++) {
    for (const [phase, query, expected, count] of [
      ['selective', 'Note 0999', selective, 1],
      ['broad', 'note', broad, 18_999],
      ['absent', 'xyzzymissing', null, 0],
    ] as const) {
      await measure(
        round === 0 && phase === 'selective' ? 'firstSelective' : phase,
        () => type(input, query),
        () => matches(expected, count),
      );
    }
    for (const [phase, query, expected] of [
      ['rapidSelective', 'Note 0999', selective],
      ['rapidAbsent', 'xyzzymissing', null],
    ] as const) {
      type(input, 'note');
      await until(
        () =>
          Boolean(
            document.querySelector(
              `${dialogSelector} [role="listbox"][aria-busy="true"]`,
            ),
          ),
        'in-flight broad query',
      );
      await measure(
        phase,
        () => type(input, query),
        () => matches(expected, expected === null ? 0 : 1),
      );
    }
    key(input, 'Escape');
    await until(() => !document.querySelector(dialogSelector), 'closed dialog');
    if (round < 3) input = await open('warmOpen');
  }
  return {
    items: snapshot.items.length,
    userAgent: navigator.userAgent,
    samples,
  };
}
