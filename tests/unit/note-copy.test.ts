import { expect, it } from 'vitest';
import { joinNoteSources } from '../../src/lib/domain/note-copy';

it('keeps a single note byte-for-byte, including surrounding whitespace', () => {
  const source = '  One\r\n\r\nTwo  \n';
  expect(joinNoteSources([source])).toBe(source);
});

it('distinguishes a line break from a blank line on either side of a boundary', () => {
  expect(joinNoteSources(['A\r\nB', 'C', 'D\r\n \t\nE', 'F\n\nG', 'H'])).toBe(
    'A\r\nB\n\nC\n\n\nD\r\n \t\nE\n\n\nF\n\nG\n\n\nH',
  );
});

it('credits existing edge breaks without trimming or treating them as internal paragraphs', () => {
  expect(joinNoteSources(['A\r\n', '\nB\n\n', 'C', '\nD\n\nE\n', 'F'])).toBe(
    'A\r\n\nB\n\nC\n\n\nD\n\nE\n\n\nF',
  );
  expect(joinNoteSources(['A\n\n\n', 'B', 'C'])).toBe('A\n\n\nB\n\nC');
});

it('accounts for a final carriage return combining with the next LF', () => {
  expect(joinNoteSources(['A\r', 'B\r', '\nC'])).toBe('A\r\n\nB\r\n\nC');
});

it('keeps an empty note between its neighbors', () => {
  expect(joinNoteSources(['A', '', 'B'])).toBe('A\n\n\n\nB');
});

it('counts the breaks in whitespace-only notes at either edge', () => {
  expect(joinNoteSources(['A', '\n'])).toBe('A\n\n');
  expect(joinNoteSources(['\r\n', 'B'])).toBe('\r\n\nB');
  expect(joinNoteSources(['A', ' \n\t', 'B'])).toBe('A\n \n\t\nB');
});

it('keeps both gaps when an empty note follows a bare CR', () => {
  expect(joinNoteSources(['A\n\r', '', 'B'])).toBe('A\n\r\n\n\nB');
});
