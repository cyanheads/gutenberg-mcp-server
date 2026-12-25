/**
 * @fileoverview Shared notice boundaries and ASCII hint CPU bounds.
 * @module tests/tools/discovery-criteria.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { gutenbergBrowsePopular } from '@/mcp-server/tools/definitions/gutenberg-browse-popular.tool.js';
import { gutenbergSearchBooks } from '@/mcp-server/tools/definitions/gutenberg-search-books.tool.js';
import {
  CATALOG_MEDIA_TYPES,
  discoveryCriteria,
  discoveryFilters,
  discoveryNotice,
  unsearchableFilter,
} from '@/mcp-server/tools/discovery-criteria.js';

const FOLDED_FILTERS = [
  'query',
  'author',
  'contributor',
  'editor',
  'contents',
  'topic',
  'translator',
] as const;

describe('unsearchable filters', () => {
  it.each([
    ['a nonspacing mark', '\u{301}'],
    ['a spacing combining mark', '\u{903}'],
    ['an enclosing mark', '\u{20dd}'],
    ['a supplementary-plane mark', '\u{1d165}'],
    ['an acute accent', '\u{b4}'],
    ['a diaeresis', '\u{a8}'],
    ['a modifier letter', '\u{37a}'],
    ['a halfwidth voicing mark', '\u{ff9e}'],
    ['an overline', '\u{203e}'],
    ['an Arabic presentation form', '\u{fe70}'],
    ['several accents and spaces', ' \u{b4}\u{301} \u{a8}\n\u{323}'],
    ['a mark between NULs', '\0\u{301}\0'],
    ['an ASCII hyphen', '-'],
    ['double hyphens', '--'],
    ['an en dash', '–'],
    ['an em dash', '—'],
    ['a minus sign', '−'],
    ['mixed dashes and spaces', ' - — – − '],
    ['a dash between NULs', '\0-\0'],
    ['an accent and a dash', '\u{301}-'],
  ])('names any text filter holding only %s', (_class, value) => {
    for (const field of FOLDED_FILTERS) {
      expect(unsearchableFilter({ ids: [84], [field]: value })).toBe(field);
    }
  });

  it.each([
    '',
    '   ',
    '\n\t\u{a0}',
    '\0',
    '\0 \0',
    '\u{e9}',
    'e\u{301}',
    '\u{301} elephant',
    '\u{b4} elephant',
    '%',
    '_',
    '!!!',
    '\u{200b}',
    '\u{5b54}\u{5b50}',
    '-foo',
    'foo-',
    'x-ray',
    '‘’',
    '“”',
    "'",
  ])('accepts %j in any text filter', (value) => {
    for (const field of FOLDED_FILTERS) {
      expect(unsearchableFilter({ [field]: value })).toBeUndefined();
    }
  });

  it('reports the first unsearchable filter beside searchable and unset ones', () => {
    expect(
      unsearchableFilter({
        query: 'elephant',
        author: ' ',
        topic: '\u{301}',
        translator: '\u{a8}',
      }),
    ).toBe('topic');
    expect(unsearchableFilter({})).toBeUndefined();
  });

  it.each(['\u{301}\u{323}', '\u{b4}\n', '  \r\n', '---—', 'a.-'])(
    'bounds the check over a 64× span, shape %#',
    (unit) => {
      const measure = (size: number) => {
        const query = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
        const start = process.threadCpuUsage();
        for (let index = 0; index < 32; index++) unsearchableFilter({ query });
        const elapsed = process.threadCpuUsage(start);
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      for (let size = 10000; size <= 320000; size *= 2) {
        const baseline = measure(5000);
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / Math.max(baseline, 1)).toBeLessThan(256);
      }
    },
    0,
  );
});

describe('shared discovery criteria', () => {
  it('preserves the advertised language item schema in all three copies', () => {
    const expected = { type: 'array', items: { type: 'string', minLength: 2, maxLength: 3 } };
    for (const schema of [
      discoveryFilters.languages,
      gutenbergSearchBooks.input.shape.languages,
      gutenbergBrowsePopular.input.shape.languages,
    ]) {
      const advertised = z.toJSONSchema(schema);
      expect(advertised).toMatchObject(expected);
      expect(advertised.items).toEqual(expected.items);
    }
  });

  it.each([
    ['author_year_start', 'earlier'],
    ['author_year_end', 'later'],
  ] as const)('says in both copies of %s that it is the %s year', (field, position) => {
    for (const schema of [
      discoveryCriteria.shape[field],
      gutenbergSearchBooks.input.shape[field],
    ]) {
      expect(schema.description).toContain(`the ${position} year`);
      expect(z.toJSONSchema(schema)).toMatchObject({ type: 'integer' });
    }
  });

  it('aligns browse topic description and unsearchable_filter contracts with mirror folding', () => {
    for (const schema of [
      discoveryFilters.topic,
      gutenbergSearchBooks.input.shape.topic,
      gutenbergBrowsePopular.input.shape.topic,
    ]) {
      expect(schema.description).toContain('local mirror');
      expect(schema.description).toContain('dashes');
      expect(schema.description).toContain('curly quotes');
    }
    for (const tool of [gutenbergSearchBooks, gutenbergBrowsePopular]) {
      const entry = tool.errors?.find((item) => item.reason === 'unsearchable_filter');
      expect(entry?.when).toContain('dashes');
    }
  });

  it('lists all seven catalog media types in descriptions and empty-result notices only when none match (#99)', async () => {
    for (const schema of [
      discoveryFilters.media_type,
      gutenbergSearchBooks.input.shape.media_type,
      gutenbergBrowsePopular.input.shape.media_type,
    ]) {
      for (const mediaType of CATALOG_MEDIA_TYPES) {
        expect(schema.description).toContain(mediaType);
      }
      expect(schema.description).not.toMatch(/\d{3,}/);
    }

    const ctx = createMockContext();
    const empty = { books: [], source: 'mirror', page: 1, hasMore: false };
    const expectedSentence =
      'Catalog media types are Text, Sound, Dataset, Image, MovingImage, Collection and StillImage.';

    expect(await discoveryNotice({ media_type: ['Audio'] }, empty, ctx)).toContain(
      expectedSentence,
    );
    expect(await discoveryNotice({ media_type: ['Audio', 'Video'] }, empty, ctx)).toContain(
      expectedSentence,
    );
    expect(await discoveryNotice({ media_type: ['Text'] }, empty, ctx)).not.toContain(
      expectedSentence,
    );
    expect(await discoveryNotice({ media_type: ['sound'] }, empty, ctx)).not.toContain(
      expectedSentence,
    );
    expect(
      await discoveryNotice({ media_type: ['Audio', 'stillimage'] }, empty, ctx),
    ).not.toContain(expectedSentence);
  });

  it('documents that contributor excludes authors, translators, and editors (#97)', () => {
    const desc = gutenbergSearchBooks.input.shape.contributor.description ?? '';
    expect(desc).toContain('author');
    expect(desc).toContain('translator');
    expect(desc).toContain('editor');
  });

  it.each(['line ending newline', 'repeated line breaks'])(
    'bounds notice CPU for %s across a 64× span',
    async (shape) => {
      const ctx = createMockContext();
      const result = { books: [], source: 'live', page: 1, hasMore: false };
      const measure = async (size: number) => {
        const query =
          shape === 'line ending newline' ? `${'a'.repeat(size - 1)}\n` : '\n'.repeat(size);
        const start = process.threadCpuUsage();
        for (let index = 0; index < 32; index++) await discoveryNotice({ query }, result, ctx);
        const elapsed = process.threadCpuUsage(start);
        return elapsed.user + elapsed.system;
      };
      await measure(5000);
      const baseline = await measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (const size of [20000, 80000, 320000]) {
        const cpu = await measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
  );
});
