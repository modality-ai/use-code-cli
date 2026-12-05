/**
 * Terminal cell width for a Unicode code point.
 *
 * Terminals render East Asian Wide/Fullwidth glyphs and most emoji in two
 * cells, while the browser draws them at roughly one em. Callers use this to
 * wrap wide glyphs in a 2ch box so the columns that follow stay aligned.
 */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], // Hangul Jamo
  [0x231a, 0x231b], // Watch / hourglass
  [0x23e9, 0x23ec], // Media control emoji
  [0x2e80, 0x303e], // CJK Radicals, Kangxi, CJK Symbols
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, CJK compatibility
  [0x3400, 0x4dbf], // CJK Ext A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xa000, 0xa4cf], // Yi
  [0xa960, 0xa97f], // Hangul Jamo Ext-A
  [0xac00, 0xd7a3], // Hangul Syllables
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0xfe10, 0xfe19], // Vertical Forms
  [0xfe30, 0xfe6f], // CJK Compatibility Forms
  [0xff00, 0xff60], // Fullwidth Forms
  [0xffe0, 0xffe6], // Fullwidth Signs
  [0x1b000, 0x1b2ff], // Kana Extended / Supplement
  [0x1f300, 0x1faff], // Emoji
  [0x20000, 0x3fffd], // CJK Ext B-F
];

const WIDE_CODE_POINTS = new Set<number>([
  0x23f0, // alarm clock
  0x23f3, // hourglass with flowing sand
  0x25fd, 0x25fe,
  0x2614, 0x2615,
  0x2648, 0x2653,
  0x267f, 0x2693, 0x26a1,
  0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5,
  0x26ce, 0x26d4, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd,
  0x2705, 0x270a, 0x270b, 0x2728, 0x274c, 0x274e,
  0x2753, 0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797,
  0x27b0, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b55,
]);

export function isWideChar(codePoint: number): boolean {
  if (WIDE_CODE_POINTS.has(codePoint)) return true;
  for (const [start, end] of WIDE_RANGES) {
    if (codePoint >= start && codePoint <= end) return true;
  }
  return false;
}
