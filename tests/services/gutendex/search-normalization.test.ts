/**
 * @fileoverview Literal query normalization and caller-sized whitespace CPU bounds.
 * @module tests/services/gutendex/search-normalization.test
 */
import { describe, expect, it } from 'vitest';
import {
  foldCatalogPhrase,
  foldCatalogTerms,
  foldCatalogText,
  foldSearchText,
  isReadable,
  normalizeSearchParams,
  stripSentencePunctuationFromWords,
} from '@/services/gutendex/types.js';

describe('catalog text folding', () => {
  it('characterizes foldSearchText as lowercase plus Greek final sigma only', () => {
    expect(foldSearchText('Σς ÉLÉPHANT “Alice’s” H.G.Wells Moby-Dick')).toBe(
      'σσ éléphant “alice’s” h.g.wells moby-dick',
    );
  });

  it('characterizes existing foldCatalogText accent, NFKD, and special-letter mappings', () => {
    expect(foldCatalogText('Æ Œ Ø ß Ł Ð Þ É Σς')).toBe('ae oe o ss l d th e σσ');
    expect(foldCatalogText('e\u0301 \u0301')).toBe('e ');
    expect(foldCatalogText('«Educação» 5′ ʻAbdu')).toBe('«educacao» 5′ ʻabdu');
    expect(foldCatalogText("Mr.Smith Ph.D. St.John O'Brien")).toBe(
      "mr.smith ph.d. st.john o'brien",
    );
  });

  it('folds typographic quotes to straight ASCII while leaving guillemets, primes, and okina literal', () => {
    expect(foldCatalogText('‘Alice’s’ “Fables”')).toBe("'alice's' \"fables\"");
    expect(foldCatalogText('«Educação» 5′ ʻAbdu’l-Bahá')).toBe("«educacao» 5′ ʻabdu'l baha");
    expect(foldCatalogText('O’Brien')).toBe("o'brien");
  });

  it('folds Unicode dashes and minus sign to spaces, inserts initial spacing, and collapses whitespace', () => {
    expect(foldCatalogText('Moby-Dick')).toBe('moby dick');
    expect(foldCatalogText('England -- Fiction')).toBe('england fiction');
    expect(foldCatalogText('1950–1957 — Volume −1')).toBe('1950 1957 volume 1');
    expect(foldCatalogText('H.G. Wells')).toBe('h. g. wells');
    expect(foldCatalogText('H.G.Wells')).toBe('h. g. wells');
    expect(foldCatalogText('J.R.R. Tolkien')).toBe('j. r. r. tolkien');
    expect(foldCatalogText('E.T.A. Hoffmann')).toBe('e. t. a. hoffmann');
    expect(foldCatalogText('J.-K. Huysmans')).toBe('j. k. huysmans');
    expect(foldCatalogText('J.-K.Huysmans')).toBe('j. k. huysmans');
    expect(foldCatalogText('É.Z.')).toBe('e. z.');
    expect(foldCatalogText('E\u0301.Z.')).toBe('e. z.');
    expect(foldCatalogText('А.С. Пушкин')).toBe('а. с. пушкин');
    expect(foldCatalogText("D'A.B. Smith")).toBe("d'a. b. smith");
    expect(foldCatalogText('2a.b')).toBe('2a.b');
    expect(foldCatalogText('-foo')).toBe(' foo');
    expect(foldCatalogText('foo-')).toBe('foo ');
    expect(foldCatalogPhrase('  -foo -- bar—baz\t\n ')).toBe('foo bar baz');
  });

  it('keeps initial runs as one phrase and trims surrounding punctuation without dropping lone punctuation (#94, #95)', () => {
    expect(foldCatalogTerms('S.O.S.')).toEqual(['s. o. s.']);
    expect(foldCatalogTerms('S. O. S.')).toEqual(['s. o. s.']);
    expect(foldCatalogTerms('D.D.')).toEqual(['d. d.']);
    expect(foldCatalogTerms('D. D.')).toEqual(['d. d.']);
    expect(foldCatalogTerms('H.G. Wells')).toEqual(['h. g.', 'wells']);
    expect(foldCatalogTerms('H.G.Wells')).toEqual(['h. g.', 'wells']);
    expect(foldCatalogTerms('H. G. Wells')).toEqual(['h. g.', 'wells']);
    expect(foldCatalogTerms('J.-K. Huysmans')).toEqual(['j. k.', 'huysmans']);
    expect(foldCatalogTerms('J.-K.Huysmans')).toEqual(['j. k.', 'huysmans']);
    expect(foldCatalogTerms('D-Day')).toEqual(['d day']);
    expect(foldCatalogTerms('Frankenstein, or the Modern Prometheus')).toEqual([
      'frankenstein',
      'or',
      'the',
      'modern',
      'prometheus',
    ]);
    expect(foldCatalogTerms('“The Raven” Poe')).toEqual(['the', 'raven', 'poe']);
    expect(foldCatalogTerms('Pride & Prejudice')).toEqual(['pride', 'prejudice']);
    expect(foldCatalogTerms('(H.G. Wells)')).toEqual(['h. g.', 'wells']);
    expect(foldCatalogTerms(',')).toEqual([',']);
    expect(foldCatalogTerms('&')).toEqual(['&']);
    expect(foldCatalogTerms('Who?')).toEqual(['who?']);
    expect(foldCatalogTerms("'Tis")).toEqual(["'tis"]);
    expect(foldCatalogTerms('!!!')).toEqual(['!!!']);
    expect(foldCatalogTerms('A. B., C. D.')).toEqual(['a. b.', 'c. d.']);
    expect(foldCatalogTerms('S.O.S.!')).toEqual(['s. o. s.!']);
    expect(foldCatalogTerms('D.D.?')).toEqual(['d. d.?']);
    expect(foldCatalogTerms("H.G.'s")).toEqual(["h. g.'s"]);
    expect(foldCatalogTerms("H.G.O'Brien")).toEqual(['h. g.', "o'brien"]);
    expect(foldCatalogTerms('Mr.Smith Ph.D. St.John 2a.b')).toEqual([
      'mr.smith',
      'ph.d.',
      'st.john',
      '2a.b',
    ]);
    expect(stripSentencePunctuationFromWords('Frankenstein?')).toBe('Frankenstein');
    expect(stripSentencePunctuationFromWords('(Frankenstein?)')).toBe('(Frankenstein)');
    expect(stripSentencePunctuationFromWords('‘Tis')).toBe('Tis');
    expect(stripSentencePunctuationFromWords("o'clock")).toBeUndefined();
    expect(stripSentencePunctuationFromWords('???')).toBeUndefined();
    expect(stripSentencePunctuationFromWords('(?)')).toBeUndefined();
    expect(stripSentencePunctuationFromWords('Frankenstein,')).toBeUndefined();
    // Preserves balanced ALWAYS_TRIM_CHARS (including curly quotes) while peeling only ?, !, '
    expect(stripSentencePunctuationFromWords('"Saltbush Bill, J. P.!" A. B. Paterson')).toBe(
      '"Saltbush Bill, J. P." A. B. Paterson',
    );
    expect(stripSentencePunctuationFromWords('“Saltbush Bill, J. P.!” A. B. Paterson')).toBe(
      '“Saltbush Bill, J. P.” A. B. Paterson',
    );
    expect(stripSentencePunctuationFromWords('(T. F.)! C. R. M. F. Cruttwell')).toBe(
      '(T. F.) C. R. M. F. Cruttwell',
    );
    expect(
      stripSentencePunctuationFromWords(
        "'The War Service of the 1/4 Royal Berkshire Regiment (T. F.)' C. R. M. F. Cruttwell",
      ),
    ).toBe('The War Service of the 1/4 Royal Berkshire Regiment (T. F.) C. R. M. F. Cruttwell');
    expect(stripSentencePunctuationFromWords('C. N. & A. M. Williamson?')).toBe(
      'C. N. & A. M. Williamson',
    );
  });

  it('breaks initial runs on dropped tokens, outer trim punctuation, and multi-initial words without losing #94/#95 runs (#102)', () => {
    // Dropped tokens (&, standalone punctuation, fold-empty dashes/marks) end the preceding run.
    expect(foldCatalogTerms('C. N. & A. M. Williamson')).toEqual(['c. n.', 'a. m.', 'williamson']);
    expect(foldCatalogTerms('C. N. Williamson, A. M. Williamson')).toEqual([
      'c. n.',
      'williamson',
      'a. m.',
    ]);
    expect(foldCatalogTerms('C. N. , A. M. Williamson')).toEqual(['c. n.', 'a. m.', 'williamson']);
    expect(foldCatalogTerms('C. N. — A. M. Williamson')).toEqual(['c. n.', 'a. m.', 'williamson']);
    expect(foldCatalogTerms('C. N. \u0301 A. M. Williamson')).toEqual([
      'c. n.',
      'a. m.',
      'williamson',
    ]);
    expect(foldCatalogTerms('C. N. () A. M. Williamson')).toEqual(['c. n.', 'a. m.', 'williamson']);
    expect(
      foldCatalogTerms(
        'The Fife and Forfar Yeomanry, and 14th (F. & F. Yeo.) Battn. R.H. 1914-1919',
      ),
    ).toEqual([
      'the',
      'fife',
      'and',
      'forfar',
      'yeomanry',
      '14th',
      'f.',
      'yeo.',
      'battn.',
      'r. h.',
      '1914 1919',
    ]);

    // Leading and trailing outer ALWAYS_TRIM_CHARS break cross-word merging while keeping interior runs intact.
    expect(foldCatalogTerms('"Saltbush Bill, J. P." A. B. Paterson')).toEqual([
      'saltbush',
      'bill',
      'j. p.',
      'a. b.',
      'paterson',
    ]);
    expect(foldCatalogTerms('“Saltbush Bill, J. P.” A. B. Paterson')).toEqual([
      'saltbush',
      'bill',
      'j. p.',
      'a. b.',
      'paterson',
    ]);
    expect(foldCatalogTerms('Brunet, J. L. (J. Louis)')).toEqual([
      'brunet',
      'j. l.',
      'j.',
      'louis',
    ]);
    expect(
      foldCatalogTerms(
        '"The War Service of the 1/4 Royal Berkshire Regiment (T. F.)" C. R. M. F. Cruttwell',
      ),
    ).toEqual([
      'the',
      'war',
      'service',
      'of',
      '1/4',
      'royal',
      'berkshire',
      'regiment',
      't. f.',
      'c. r. m. f.',
      'cruttwell',
    ]);
    expect(foldCatalogTerms('(H. G. Wells)')).toEqual(['h. g.', 'wells']);
    expect(foldCatalogTerms('(S. O. S.) D. D.')).toEqual(['s. o. s.', 'd. d.']);
    expect(foldCatalogTerms('J. P. "A. B."')).toEqual(['j. p.', 'a. b.']);
    expect(foldCatalogTerms('J. P. [A. B.]')).toEqual(['j. p.', 'a. b.']);
    expect(foldCatalogTerms('H. (G. Wells)')).toEqual(['h.', 'g.', 'wells']);
    expect(foldCatalogTerms('C. R. M. F. Cruttwell')).toEqual(['c. r. m. f.', 'cruttwell']);

    // Multi-initial words stay intact without merging across spaces in either direction.
    expect(foldCatalogTerms('Jubilation, U.S.A. G. L. Vandenburg')).toEqual([
      'jubilation',
      'u. s. a.',
      'g. l.',
      'vandenburg',
    ]);
    expect(foldCatalogTerms('G. L. U.S.A.')).toEqual(['g. l.', 'u. s. a.']);
    expect(foldCatalogTerms('Frank Reynolds, R.I. A. E. Johnson')).toEqual([
      'frank',
      'reynolds',
      'r. i.',
      'a. e.',
      'johnson',
    ]);
    expect(foldCatalogTerms('Operation R.S.V.P. H. Beam Piper')).toEqual([
      'operation',
      'r. s. v. p.',
      'h.',
      'beam',
      'piper',
    ]);
    expect(foldCatalogTerms('Martian V.F.W. G. L. Vandenburg')).toEqual([
      'martian',
      'v. f. w.',
      'g. l.',
      'vandenburg',
    ]);
    expect(foldCatalogTerms('U.S.A. D.D.')).toEqual(['u. s. a.', 'd. d.']);
    expect(foldCatalogTerms('G. L. H.G. Wells')).toEqual(['g. l.', 'h. g.', 'wells']);
    expect(foldCatalogTerms('H.G. G. L.')).toEqual(['h. g.', 'g. l.']);
    expect(foldCatalogTerms('J.-K. A. B.')).toEqual(['j. k.', 'a. b.']);

    // Spaced single initials, non-ASCII initials, and leading/trailing dropped tokens still merge cleanly.
    expect(foldCatalogTerms('U.S.A.')).toEqual(['u. s. a.']);
    expect(foldCatalogTerms('U. S. A.')).toEqual(['u. s. a.']);
    expect(foldCatalogTerms('J.R.R. Tolkien')).toEqual(['j. r. r.', 'tolkien']);
    expect(foldCatalogTerms('J. R. R. Tolkien')).toEqual(['j. r. r.', 'tolkien']);
    expect(foldCatalogTerms('E.T.A. Hoffmann')).toEqual(['e. t. a.', 'hoffmann']);
    expect(foldCatalogTerms('E. T. A. Hoffmann')).toEqual(['e. t. a.', 'hoffmann']);
    expect(foldCatalogTerms('H. G.Wells')).toEqual(['h. g.', 'wells']);
    expect(foldCatalogTerms('É. Z.')).toEqual(['e. z.']);
    expect(foldCatalogTerms('E\u0301. Z.')).toEqual(['e. z.']);
    expect(foldCatalogTerms('А. С.')).toEqual(['а. с.']);
    expect(foldCatalogTerms('(É. Z.) А. С.')).toEqual(['e. z.', 'а. с.']);
    expect(foldCatalogTerms('& A. B. &')).toEqual(['a. b.']);

    // Retry mode (trimSentencePunctuation: true) keeps punctuation and dropped-token boundaries intact.
    expect(
      foldCatalogTerms("'Saltbush Bill, J. P.' A. B. Paterson", { trimSentencePunctuation: true }),
    ).toEqual(['saltbush', 'bill', 'j. p.', 'a. b.', 'paterson']);
    expect(
      foldCatalogTerms('"Saltbush Bill, J. P.!" A. B. Paterson', { trimSentencePunctuation: true }),
    ).toEqual(['saltbush', 'bill', 'j. p.', 'a. b.', 'paterson']);
    expect(
      foldCatalogTerms('Saltbush Bill, J. P.? A. B. Paterson', { trimSentencePunctuation: true }),
    ).toEqual(['saltbush', 'bill', 'j. p.', 'a. b.', 'paterson']);
    expect(
      foldCatalogTerms('(T. F.)! C. R. M. F. Cruttwell', { trimSentencePunctuation: true }),
    ).toEqual(['t. f.', 'c. r. m. f.', 'cruttwell']);
    expect(foldCatalogTerms('C. N. ! A. M. Williamson', { trimSentencePunctuation: true })).toEqual(
      ['c. n.', 'a. m.', 'williamson'],
    );
    expect(foldCatalogTerms('C. N. ? A. M. Williamson', { trimSentencePunctuation: true })).toEqual(
      ['c. n.', 'a. m.', 'williamson'],
    );
    expect(foldCatalogTerms("J. P. 'A. B.'", { trimSentencePunctuation: true })).toEqual([
      'j. p.',
      'a. b.',
    ]);
    expect(foldCatalogTerms('S. O. S.!', { trimSentencePunctuation: true })).toEqual(['s. o. s.']);
    expect(foldCatalogTerms("'H. G. Wells'", { trimSentencePunctuation: true })).toEqual([
      'h. g.',
      'wells',
    ]);
    expect(
      foldCatalogTerms('C. N. — A. M. Williamson?', { trimSentencePunctuation: true }),
    ).toEqual(['c. n.', 'a. m.', 'williamson']);
  });

  it.each([
    ['dense punctuation wrappers', (size: number) => `${'('.repeat(size)}a${')'.repeat(size)}`],
    ['long sentence punctuation', (size: number) => `${'?'.repeat(size)}a${'!'.repeat(size)}`],
    [
      'repeated dropped tokens between initials',
      (size: number) => 'A. & , — '.repeat(Math.ceil(size / 9)).slice(0, size),
    ],
    [
      'alternating parens, quotes, and initials',
      (size: number) => '"(A. B.)" [C. D.] '.repeat(Math.ceil(size / 18)).slice(0, size),
    ],
    [
      'mixed outer always-trim and sentence punctuation',
      (size: number) =>
        `${'("?!'.repeat(Math.ceil(size / 4))}a${'!?")'.repeat(Math.ceil(size / 4))}`.slice(
          0,
          size,
        ),
    ],
    [
      'spaced and multi-initial runs',
      (size: number) =>
        'U.S.A. G. L. H.G. C. R. M. F. '.repeat(Math.ceil(size / 30)).slice(0, size),
    ],
    [
      'one long line ending in a break',
      (size: number) => `${'(a.b-c?), '.repeat(Math.ceil(size / 10)).slice(0, size - 2)}\ny`,
    ],
    ['breaks throughout', (size: number) => '  \r\n'.repeat(Math.ceil(size / 4)).slice(0, size)],
  ])(
    'bounds foldCatalogTerms and stripSentencePunctuationFromWords CPU over a 64× span for %s',
    (_label, makeInput) => {
      const measure = (size: number) => {
        const input = makeInput(size);
        const start = process.threadCpuUsage();
        for (let i = 0; i < 4; i++) {
          foldCatalogTerms(input);
          foldCatalogTerms(input, { trimSentencePunctuation: true });
          stripSentencePunctuationFromWords(input);
        }
        const elapsed = process.threadCpuUsage(start);
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      let slowestBaseline = 1;
      for (let size = 10000; size <= 320000; size *= 2) {
        slowestBaseline = Math.max(slowestBaseline, measure(5000));
        const cpu = Math.min(measure(size), measure(size), measure(size));
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / slowestBaseline).toBeLessThan(256);
      }
    },
    0,
  );

  it.each([
    ['chained initials', (size: number) => 'a.'.repeat(Math.ceil(size / 2)).slice(0, size)],
    ['long dash run', (size: number) => '-'.repeat(size)],
    [
      'alternating initial, dash, and combining marks',
      (size: number) => 'e\u0301.z\u0301.-'.repeat(Math.ceil(size / 6)).slice(0, size),
    ],
    [
      'one long line ending in a break',
      (size: number) => `${'a.b-c '.repeat(Math.ceil(size / 6)).slice(0, size - 2)}\ny`,
    ],
    ['breaks throughout', (size: number) => '  \r\n'.repeat(Math.ceil(size / 4)).slice(0, size)],
  ])(
    'bounds foldCatalogText CPU over a 64× span for %s',
    (_label, makeInput) => {
      const measure = (size: number) => {
        const input = makeInput(size);
        const start = process.threadCpuUsage();
        for (let i = 0; i < 8; i++) foldCatalogText(input);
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

describe('normalizeSearchParams', () => {
  it('normalizes only MIME type and subtype casing', () => {
    expect(normalizeSearchParams({ mime_type: ' TEXT/PLAIN; Profile=Case ' }).mime_type).toBe(
      'text/plain; Profile=Case',
    );
  });
  it.each([
    ['StillImage', { 'text/plain; charset=utf-8': 'x' }, false],
    ['Text', { 'text/html': 'x', 'audio/mpeg': 'y' }, false],
    ['Text', { 'text/plain; charset=utf-8': 'x', 'audio/mpeg': 'y' }, true],
    ['Text', { 'text/html': 'x' }, true],
    ['Sound', { 'text/html': 'x' }, false],
    ['Text', { 'text/plain; charset=us-ascii': 'x' }, false],
  ] as const)('classifies eligible formats for %s', (media_type, formats, expected) => {
    expect(isReadable({ media_type, formats })).toBe(expected);
  });
  it('preserves MIME suffix case and blank-as-unset behavior', () => {
    expect(normalizeSearchParams({ mime_type: 'text/plain; Profile=Case' }).mime_type).toBe(
      'text/plain; Profile=Case',
    );
    expect(normalizeSearchParams({ mime_type: '  ' }).mime_type).toBeUndefined();
  });
  it('removes upstream-ignored NULs and normalizes whitespace without spending live search slots on blanks', () => {
    expect(
      normalizeSearchParams({
        query: ' \t di\0ckens\n a\r\n tale  two ',
        topic: ' ',
        languages: [],
        mime_type: ' ',
        copyright: [],
        ids: [],
      }),
    ).toMatchObject({
      query: 'dickens a tale two',
      topic: undefined,
      languages: undefined,
      mime_type: undefined,
      copyright: undefined,
      ids: [],
      sort: 'popular',
      page: 1,
    });
  });

  it('normalizes translator as it does query, leaving case for the fold and blanks unset', () => {
    const raw = ' \t Mau\0de\n  ÉDOUARD\r\n ';
    expect(normalizeSearchParams({ translator: raw, query: raw })).toMatchObject({
      translator: 'Maude ÉDOUARD',
      query: 'Maude ÉDOUARD',
    });
    for (const translator of ['', '   ', '\0 \n']) {
      expect(normalizeSearchParams({ translator }).translator).toBeUndefined();
    }
    expect(normalizeSearchParams({}).translator).toBeUndefined();
  });

  it('lowercases language codes unless that would lengthen them', () => {
    expect(normalizeSearchParams({ languages: ['EN', 'Enm', 'İİ', 'Éa'] }).languages).toEqual([
      'en',
      'enm',
      'İİ',
      'éa',
    ]);
  });

  it('normalizes mirror-only criteria without changing the spelling echoed to callers', () => {
    expect(
      normalizeSearchParams({
        author: ' Sa\0muel\n Clemens ',
        contributor: ' RaCKham\t Arthur ',
        contents: ' Réd-headed\n   League ',
        media_type: ['   ', ' Sound '],
        lcc: [' pS ', '   ', ' PR '],
      }),
    ).toMatchObject({
      author: 'Samuel Clemens',
      contributor: 'RaCKham Arthur',
      contents: 'Réd-headed League',
      media_type: ['Sound'],
      lcc: ['pS', 'PR'],
    });
  });

  it('drops words that fold to nothing from every word filter', () => {
    const fields = ['query', 'author', 'contributor', 'contents', 'translator'] as const;
    for (const field of fields) {
      for (const raw of [
        '\u{301} elephant',
        '\u{b4} elephant',
        'elephant\n\u{a8}\u{301}',
        '\u{ff9e} elephant \u{20dd}',
      ]) {
        expect(normalizeSearchParams({ [field]: raw })[field]).toBe('elephant');
      }
      expect(normalizeSearchParams({ [field]: '\u{b4}l\u{e9}phant % !!!' })[field]).toBe(
        '\u{b4}l\u{e9}phant % !!!',
      );
      expect(normalizeSearchParams({ [field]: 'a - b -- – — − c' })[field]).toBe('a b c');
      expect(normalizeSearchParams({ [field]: '- -- – — −' })[field]).toBeUndefined();
      expect(normalizeSearchParams({ [field]: 'H.G.Wells' })[field]).toBe('H.G.Wells');
      expect(normalizeSearchParams({ [field]: '-foo moby-dick foo-' })[field]).toBe(
        '-foo moby-dick foo-',
      );
    }
    expect(normalizeSearchParams({ topic: ' - — ' }).topic).toBeUndefined();
  });

  it.each(['<', '<p', 'a\r\n\t', '\0 \n', '%_', '\u{301}\u{323}', '\u{b4}elephant\n'])(
    'bounds normalization CPU over a 64× span, shape %#',
    (prefix) => {
      const measure = (size: number) => {
        const query = prefix.repeat(Math.ceil(size / prefix.length)).slice(0, size);
        const start = process.threadCpuUsage();
        for (let i = 0; i < 32; i++) {
          normalizeSearchParams({ query });
          foldSearchText(query);
        }
        const elapsed = process.threadCpuUsage(start);
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      const baseline = measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (let size = 10000; size <= 320000; size *= 2) {
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
    15000,
  );
});
