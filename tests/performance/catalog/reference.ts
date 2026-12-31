// The seeded hierarchy has exclusively live descendants. Every deletion is a
// childless root. Compare all ordinary queries with the product search in
// small independent batches, retaining the exact count and first 50 identities.
import { SidebarSearchIndex } from '../../../src/lib/domain/sidebar-search';
import type { Item } from '../../../src/lib/domain/notes';
import { workload } from './workload';
export const queries = [
  'expedition',
  'review',
  'harvest volcano',
  'cedar',
  'Juniper',
  'expedition volcano',
  'notebook',
  'verify',
  'draft',
  'walnut',
];
export async function expected(scale: number) {
  type Hit = { id: string; lineIndex: number };
  const answers: Record<string, { total: number; matches: Hit[] }> = {};
  for (const q of queries) answers[q] = { total: 0, matches: [] };
  let page: Item[] = [];
  let previous = 0;
  function flush() {
    const search = new SidebarSearchIndex();
    for (const q of queries) {
      const result = search.search(page, q);
      const entry = answers[q];
      entry.total += result.total;
      entry.matches = [
        ...result.matches.map(({ item, lineIndex }) => ({
          id: item.id,
          lineIndex,
        })),
        ...entry.matches,
      ].slice(0, 50);
    }
    page = [];
  }
  let i = 0;
  const now = 1700000000000;
  const count = scale === 100 ? 100000 : 250000;
  for await (const item of workload(scale, now).items) {
    const updatedAt = now - count + i++;
    if (item.deletedAt !== null) continue;
    if (updatedAt <= previous)
      throw Error('Expected strictly increasing save times');
    previous = updatedAt;
    page.push({ ...item, updatedAt });
    if (page.length === 1024) flush();
  }
  if (page.length) flush();
  return answers;
}
