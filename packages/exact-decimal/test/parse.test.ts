import { describe, expect, it } from 'bun:test';

import { CURRENCY_CODE_PATTERN, MAX_SCALE, decimalFromMinorUnits, decimalFromNumberText, decimalGrammar } from '../src/index.ts';

describe('decimalGrammar', () => {
  const MALFORMED = ['', ' ', '-', '+1', '1.', '.5', '-.5', '1e3', '0x10', '1,000', ' 1', '1 ', '1\n', '1.2.3', '--1', 'NaN', 'Infinity', '\u0663', '1_000'];

  it('refuses malformed text and every non-string under any options', () => {
    for (const grammar of [decimalGrammar(), decimalGrammar({ signed: true, leadingZeros: true, maxIntegerDigits: 64, maxFractionDigits: 64, maxLength: 64 })]) {
      for (const bad of [...MALFORMED, null, undefined, 12.5, 7n, ['1'], {}]) expect([bad, grammar.parse(bad)]).toEqual([bad, null]);
    }
  });

  it('is unsigned and refuses leading zeros unless told otherwise', () => {
    const strict = decimalGrammar();
    expect(strict.parse('0.50')).toEqual({ units: 50n, scale: 2 });
    for (const bad of ['-1', '01', '00', '007.50']) expect(strict.parse(bad)).toBeNull();
    const loose = decimalGrammar({ signed: true, leadingZeros: true });
    expect(loose.parse('-007.50')).toEqual({ units: -750n, scale: 2 });
    expect(loose.parse('-0.05')).toEqual({ units: -5n, scale: 2 });
    expect(loose.parse('-0')).toEqual({ units: 0n, scale: 0 });
  });

  it('enforces each size limit at its boundary', () => {
    const grammar = decimalGrammar({ maxIntegerDigits: 3, maxFractionDigits: 2 });
    expect(grammar.parse('999.99')).toEqual({ units: 99999n, scale: 2 });
    expect(grammar.parse('1000')).toBeNull();
    expect(grammar.parse('1.001')).toBeNull();
    expect(decimalGrammar({ maxFractionDigits: 0 }).parse('1.0')).toBeNull();
    const short = decimalGrammar({ signed: true, maxLength: 4 });
    expect(short.parse('-1.5')).toEqual({ units: -15n, scale: 1 });
    expect(short.parse('-1.55')).toBeNull();
    expect(decimalGrammar().parse('9'.repeat(1_000_000))).toBeNull();
  });

  it('has a pattern that is the whole grammar and stays stable for published schemas', () => {
    expect(decimalGrammar().pattern.source).toBe('^(?:0|[1-9]\\d{0,29})(?:\\.\\d{1,12})?$');
    const { pattern } = decimalGrammar({ signed: true, maxLength: 4 });
    expect([pattern.test('-1.5'), pattern.test('-1.55'), pattern.flags]).toEqual([true, false, '']);
  });

  it('refuses limits out of range', () => {
    for (const bad of [-1, 1.5, Number.NaN, MAX_SCALE + 1]) {
      expect(() => decimalGrammar({ maxIntegerDigits: bad })).toThrow(RangeError);
      expect(() => decimalGrammar({ maxFractionDigits: bad })).toThrow(RangeError);
      expect(() => decimalGrammar({ maxLength: bad })).toThrow(RangeError);
    }
  });
});

describe('number text', () => {
  it('writes an exponent out without losing places', () => {
    const cases: [string, string | null][] = [
      ['12.50', '12.50'],
      ['1.25e2', '125'],
      ['1.250E1', '12.50'],
      ['5e-3', '0.005'],
      ['12.5e-1', '1.25'],
      ['007', '7'],
      ['0e5', '0'],
      ['-1', null],
      ['1e', null],
      ['1e31', null],
      ['1e-31', null],
      ['1e99999999999999999999', null],
      ['9'.repeat(30), '9'.repeat(30)],
      ['9'.repeat(31), null]
    ];
    for (const [text, expected] of cases) expect([text, decimalFromNumberText(text)]).toEqual([text, expected]);
    expect(decimalFromNumberText('12345', { maxDigits: 4 })).toBeNull();
  });

  it('places the point in minor units', () => {
    const cases: [string, number, string | null][] = [
      ['1250', 2, '12.50'],
      ['5', 2, '0.05'],
      ['0', 3, '0.000'],
      ['0001250', 2, '12.50'],
      ['1250', 0, '1250'],
      ['-5', 2, null],
      ['12.5', 2, null],
      ['', 2, null],
      ['9'.repeat(31), 2, null],
      ['1'.repeat(1_000_000), 2, null]
    ];
    for (const [text, scale, expected] of cases) expect(decimalFromMinorUnits(text, scale)).toBe(expected);
    expect(() => decimalFromMinorUnits('1', -1)).toThrow(RangeError);
  });
});

it('checks the shape of a currency code', () => {
  expect(['USD', 'usd', 'US', 'USDT', 'USD\n'].map((code) => CURRENCY_CODE_PATTERN.test(code))).toEqual([true, false, false, false, false]);
});
