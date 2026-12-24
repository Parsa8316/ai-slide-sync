const test = require("node:test");
const assert = require("node:assert/strict");

const P = require("../src/shared/printed-number.js");

test("extractPrintedSlideNumberFromItems detects Persian, Arabic, and fraction slide numbers", () => {
  // Bottom-left RTL Persian slide number
  const persianRtl = P.extractPrintedSlideNumberFromItems(
    [
      { str: "عنوان اسلاید", vx: 400, vy: 120 },
      { str: "۱۲", vx: 40, vy: 560 },
    ],
    800,
    600,
    12
  );
  assert.equal(persianRtl, 12);

  // Fraction format "15 / 40" and Persian "۱۵ از ۴۰"
  const fraction = P.extractPrintedSlideNumberFromItems(
    [{ str: "۱۵ از ۴۰", vx: 720, vy: 570 }],
    800,
    600,
    16
  );
  assert.equal(fraction, 15);

  // Labeled footer
  const labeled = P.extractPrintedSlideNumberFromItems(
    [{ str: "اسلاید ۹", vx: 100, vy: 565 }],
    800,
    600,
    9
  );
  assert.equal(labeled, 9);
});

test("extractPrintedSlideNumberFromItems filters out Gregorian and Shamsi calendar years in footers", () => {
  const withYearOnly = P.extractPrintedSlideNumberFromItems(
    [
      { str: "2026", vx: 750, vy: 580 },
      { str: "۱۴۰۴", vx: 60, vy: 580 },
    ],
    800,
    600,
    5
  );
  assert.equal(withYearOnly, null);

  const yearAndSlide = P.extractPrintedSlideNumberFromItems(
    [
      { str: "2026", vx: 750, vy: 585 },
      { str: "7", vx: 50, vy: 575 },
    ],
    800,
    600,
    8
  );
  assert.equal(yearAndSlide, 7);
});

test("extractPrintedSlideNumberFromItems supports top-corner slide numbers and prefers proximity to currentPage", () => {
  const topCorner = P.extractPrintedSlideNumberFromItems(
    [{ str: "Page 14", vx: 730, vy: 30 }],
    800,
    600,
    14
  );
  assert.equal(topCorner, 14);

  const proximity = P.extractPrintedSlideNumberFromItems(
    [
      { str: "500", vx: 760, vy: 585 },
      { str: "11", vx: 40, vy: 575 },
    ],
    800,
    600,
    10
  );
  assert.equal(proximity, 11);
});
