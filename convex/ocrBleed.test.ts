import { describe, expect, test } from "vitest";
import { detectEdgeBleedCutoffs, extractMainPageText, isInsideCutoffs, type VisionWord } from "./ocrBleed";

const box = (x0: number, x1: number, y0 = 100, y1 = 130) => ({
  vertices: [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ],
});

/** Build a grid of words spanning [xStart, xEnd] across `lines` lines. */
function columnBoxes(xStart: number, xEnd: number, lines: number, wordsPerLine: number) {
  const out = [];
  const step = (xEnd - xStart) / wordsPerLine;
  for (let l = 0; l < lines; l++) {
    for (let w = 0; w < wordsPerLine; w++) {
      out.push(box(xStart + w * step + 2, xStart + (w + 1) * step - 4, l * 40, l * 40 + 25));
    }
  }
  return out;
}

describe("detectEdgeBleedCutoffs", () => {
  test("returns null cutoffs for a clean full-width page without edge bleed", () => {
    const main = columnBoxes(180, 1620, 30, 10);
    expect(detectEdgeBleedCutoffs(main, 1800)).toEqual({ left: null, right: null });
  });

  test("returns null cutoffs even when a clean page is tightly cropped to both edges", () => {
    const main = columnBoxes(10, 1790, 30, 12);
    expect(detectEdgeBleedCutoffs(main, 1800)).toEqual({ left: null, right: null });
  });

  test("returns null cutoffs for a narrow centered page or sparse title page", () => {
    const poem = columnBoxes(500, 1200, 25, 5);
    expect(detectEdgeBleedCutoffs(poem, 1800)).toEqual({ left: null, right: null });
    expect(detectEdgeBleedCutoffs([box(800, 1090)], 1800)).toEqual({ left: null, right: null });
  });

  test("detects right-edge facing-page bleed across a vertical gutter", () => {
    const main = columnBoxes(250, 1450, 30, 10);
    const bleed = columnBoxes(1620, 1799, 25, 2);
    const cutoffs = detectEdgeBleedCutoffs([...main, ...bleed], 1800);
    expect(cutoffs.left).toBeNull();
    expect(cutoffs.right).not.toBeNull();
    expect(cutoffs.right!).toBeGreaterThan(1450);
    expect(cutoffs.right!).toBeLessThan(1620);
    expect(main.every((b) => isInsideCutoffs(b.vertices, cutoffs))).toBe(true);
    expect(bleed.every((b) => !isInsideCutoffs(b.vertices, cutoffs))).toBe(true);
  });

  test("detects left-edge facing-page bleed across a vertical gutter", () => {
    const bleed = columnBoxes(0, 220, 25, 2);
    const main = columnBoxes(360, 1520, 30, 10);
    const cutoffs = detectEdgeBleedCutoffs([...bleed, ...main], 1800);
    expect(cutoffs.right).toBeNull();
    expect(cutoffs.left).not.toBeNull();
    expect(cutoffs.left!).toBeGreaterThan(220);
    expect(cutoffs.left!).toBeLessThan(360);
    expect(main.every((b) => isInsideCutoffs(b.vertices, cutoffs))).toBe(true);
    expect(bleed.every((b) => !isInsideCutoffs(b.vertices, cutoffs))).toBe(true);
  });
});

describe("extractMainPageText", () => {
  const word = (text: string, x0: number, x1: number, breakType?: string): VisionWord => ({
    boundingBox: box(x0, x1),
    symbols: [...text].map((ch, i) => ({
      text: ch,
      ...(i === text.length - 1 && breakType ? { property: { detectedBreak: { type: breakType } } } : {}),
    })),
  });

  test("drops bleed words while preserving spaces, line breaks, and hyphens on the main page", () => {
    const text = extractMainPageText(
      {
        width: 1800,
        blocks: [
          {
            paragraphs: [
              { words: [word("bleed", 10, 90, "EOL_SURE_SPACE"), word("frag", 10, 80, "EOL_SURE_SPACE")] },
              {
                words: [
                  word("The", 350, 420, "SPACE"),
                  word("un-", 430, 500, "HYPHEN"),
                  word("known", 350, 460, "SPACE"),
                  word("book", 470, 560),
                  word(".", 562, 570, "EOL_SURE_SPACE"),
                ],
              },
            ],
          },
        ],
      },
      { left: 250, right: null }
    );
    expect(text).toBe("The un-\nknown book.");
  });
});
