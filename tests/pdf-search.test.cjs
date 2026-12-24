const test = require("node:test");
const assert = require("node:assert/strict");

const S = require("../src/shared/pdf-search.js");

test("normalizeSearchQuery normalizes Persian/Arabic digits, Arabic Yeh/Kaf, diacritics, and case", () => {
  assert.equal(S.normalizeSearchQuery("  اسلايد   ۱۲  "), "اسلاید 12");
  assert.equal(S.normalizeSearchQuery("Neural\u200CNetwork"), "neural network");
  assert.equal(S.normalizeSearchQuery("كِتاب\u0640های ١٤"), "کتابهای 14");
});

test("findMatchesInPageSpans matches Persian/Arabic variants and cross-span substrings accurately", () => {
  const spans = [
    { str: "مقدمه ", hasEOL: false },
    { str: "اسلايد ", hasEOL: false },
    { str: "۱۲: شبكه عصبی", hasEOL: true },
    { str: "Neural ", hasEOL: false },
    { str: "Net", hasEOL: false },
    { str: "work architecture", hasEOL: true },
  ];

  // Cross-span Persian/Arabic query: "اسلاید 12" matches span 1 ("اسلايد ") + span 2 ("۱۲")
  const faMatches = S.findMatchesInPageSpans(spans, "اسلاید 12");
  assert.equal(faMatches.length, 1);
  assert.deepEqual(faMatches[0].segments, [
    { spanIndex: 1, start: 0, end: 7 },
    { spanIndex: 2, start: 0, end: 2 },
  ]);

  // Cross-span English case-insensitive query: "network" spans span 4 ("Net") + span 5 ("work")
  const enMatches = S.findMatchesInPageSpans(spans, "network");
  assert.equal(enMatches.length, 1);
  assert.deepEqual(enMatches[0].segments, [
    { spanIndex: 4, start: 0, end: 3 },
    { spanIndex: 5, start: 0, end: 4 },
  ]);
});

test("findMatchesInPageSpans respects EOL boundaries so lines do not falsely concatenate", () => {
  const spans = [
    { str: "Hello", hasEOL: true },
    { str: "World", hasEOL: false },
  ];

  assert.equal(S.findMatchesInPageSpans(spans, "HelloWorld").length, 0);
  assert.equal(S.findMatchesInPageSpans(spans, "Hello World").length, 1);
});

test("findMatchesInPageSpans handles diacritics inside original text with accurate offsets", () => {
  const spans = [{ str: "سَلام دنیا و سَلام مجدد", hasEOL: false }];
  const matches = S.findMatchesInPageSpans(spans, "سلام");
  assert.equal(matches.length, 2);
  // First "سَلام" spans indices 0..5 (includes fatha at index 1)
  assert.equal(spans[0].str.slice(matches[0].segments[0].start, matches[0].segments[0].end), "سَلام");
  assert.equal(spans[0].str.slice(matches[1].segments[0].start, matches[1].segments[0].end), "سَلام");
});

test("groupHighlightSegmentsBySpan marks only the active match cleanly", () => {
  const spans = [{ str: "foo bar foo", hasEOL: false }];
  const matches = S.findMatchesInPageSpans(spans, "foo");
  const grouped = S.groupHighlightSegmentsBySpan(matches, 1);
  const segs = grouped.get(0);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].isActive, false);
  assert.equal(segs[1].isActive, true);
});

test("pickInitialMatchIndex and stepMatchIndex wrap cleanly across pages", () => {
  const globals = [
    { pageNum: 1, matchIndexOnPage: 0 },
    { pageNum: 4, matchIndexOnPage: 0 },
    { pageNum: 4, matchIndexOnPage: 1 },
    { pageNum: 9, matchIndexOnPage: 0 },
  ];

  assert.equal(S.pickInitialMatchIndex(globals, 3), 1);
  assert.equal(S.pickInitialMatchIndex(globals, 10), 0);
  assert.equal(S.stepMatchIndex(3, 4, 1), 0);
  assert.equal(S.stepMatchIndex(0, 4, -1), 3);
});
