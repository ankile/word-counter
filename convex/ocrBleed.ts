/**
 * Detects and strips facing-page edge bleed from photographed book pages using Vision word bounding boxes.
 *
 * When a photo catches the margin of the opposite page, those words form a narrow strip touching the left
 * or right image edge, separated from the main text column by a vertical gutter where horizontal word
 * occupancy drops near zero.
 */

export interface Vertex {
  x?: number;
  y?: number;
}

export interface EdgeBleedCutoffs {
  left: number | null;
  right: number | null;
}

export interface VisionSymbol {
  text?: string;
  property?: { detectedBreak?: { type?: string } };
}

export interface VisionWord {
  boundingBox?: { vertices?: Vertex[] };
  symbols?: VisionSymbol[];
}

export interface VisionParagraph {
  words?: VisionWord[];
}

export interface VisionBlock {
  paragraphs?: VisionParagraph[];
}

export interface VisionFullTextPage {
  width?: number;
  height?: number;
  blocks?: VisionBlock[];
  property?: { detectedLanguages?: { languageCode?: string; confidence?: number }[] };
}

const BINS = 100;
const MIN_WORDS = 20;
const MIN_MAIN_DENSITY = 5;
const MIN_EDGE_WORDS = 3;
const MIN_VALLEY_BINS = 2;

function xBounds(vertices: readonly Vertex[] | undefined): [number, number] | null {
  if (!vertices || vertices.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const v of vertices) {
    const x = v.x ?? 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
  }
  return [minX, maxX];
}

function rangeMax(arr: Int32Array, start: number, endInclusive: number): number {
  let m = 0;
  for (let i = start; i <= endInclusive; i++) if (arr[i] > m) m = arr[i];
  return m;
}

/**
 * Find horizontal cutoffs that isolate the main photographed page from narrow facing-page text strips
 * touching the left (x ≈ 0) or right (x ≈ imageWidth) edge. Returns null on each side when clean.
 */
export function detectEdgeBleedCutoffs(
  boxes: readonly { vertices: readonly Vertex[] }[],
  imageWidth: number
): EdgeBleedCutoffs {
  if (boxes.length < MIN_WORDS || imageWidth <= 0) return { left: null, right: null };

  const occ = new Int32Array(BINS);
  for (const box of boxes) {
    const bounds = xBounds(box.vertices);
    if (!bounds) continue;
    const b0 = Math.max(0, Math.min(BINS - 1, Math.floor((bounds[0] / imageWidth) * BINS)));
    const b1 = Math.max(0, Math.min(BINS - 1, Math.floor((bounds[1] / imageWidth) * BINS)));
    for (let bi = b0; bi <= b1; bi++) occ[bi]++;
  }

  const center = Array.from(occ.subarray(25, 75)).sort((a, b) => a - b);
  const mainDensity = center[Math.floor(center.length / 2)];
  if (mainDensity < MIN_MAIN_DENSITY) return { left: null, right: null };

  const valleyThreshold = Math.max(1, Math.floor(mainDensity * 0.12));
  const mainBodyThreshold = mainDensity * 0.5;

  let left: number | null = null;
  if (rangeMax(occ, 0, 2) >= MIN_EDGE_WORDS) {
    // Search rightward up to 30% of image width; keep the valley closest to the main column
    let bi = 3;
    while (bi <= 30) {
      if (occ[bi] > valleyThreshold) {
        bi++;
        continue;
      }
      const vStart = bi;
      while (bi <= 30 && occ[bi] <= valleyThreshold) bi++;
      const vEnd = bi - 1;
      if (
        vEnd - vStart + 1 >= MIN_VALLEY_BINS &&
        rangeMax(occ, 0, vStart - 1) >= MIN_EDGE_WORDS &&
        rangeMax(occ, vEnd + 1, 74) >= mainBodyThreshold
      ) {
        left = (((vStart + vEnd + 1) / 2) / BINS) * imageWidth;
      }
    }
  }

  let right: number | null = null;
  if (rangeMax(occ, 97, 99) >= MIN_EDGE_WORDS) {
    // Search rightward from 69% to 96%; keep the first (leftmost) valley closest to the main column
    let bi = 69;
    while (bi <= 96) {
      if (occ[bi] > valleyThreshold) {
        bi++;
        continue;
      }
      const vStart = bi;
      while (bi <= 96 && occ[bi] <= valleyThreshold) bi++;
      const vEnd = bi - 1;
      if (
        vEnd - vStart + 1 >= MIN_VALLEY_BINS &&
        rangeMax(occ, vEnd + 1, 99) >= MIN_EDGE_WORDS &&
        rangeMax(occ, 25, vStart - 1) >= mainBodyThreshold
      ) {
        right = (((vStart + vEnd + 1) / 2) / BINS) * imageWidth;
        break;
      }
    }
  }

  return { left, right };
}

/** True when the box's horizontal center falls inside the main-page cutoffs. */
export function isInsideCutoffs(vertices: readonly Vertex[] | undefined, cutoffs: EdgeBleedCutoffs): boolean {
  if (cutoffs.left === null && cutoffs.right === null) return true;
  const bounds = xBounds(vertices);
  if (!bounds) return true;
  const cx = (bounds[0] + bounds[1]) / 2;
  return (cutoffs.left === null || cx >= cutoffs.left) && (cutoffs.right === null || cx <= cutoffs.right);
}

/** Reconstruct plain text from Vision's fullTextAnnotation page, skipping words outside the main-page cutoffs. */
export function extractMainPageText(page: VisionFullTextPage, cutoffs: EdgeBleedCutoffs): string {
  const parts: string[] = [];
  for (const block of page.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      let keptInParagraph = false;
      for (const word of paragraph.words ?? []) {
        if (!isInsideCutoffs(word.boundingBox?.vertices, cutoffs)) continue;
        const symbols = word.symbols ?? [];
        if (symbols.length === 0) continue;
        let wordText = "";
        for (const sym of symbols) wordText += sym.text ?? "";
        parts.push(wordText);
        keptInParagraph = true;
        const breakType = symbols[symbols.length - 1].property?.detectedBreak?.type;
        if (breakType === "SPACE" || breakType === "SURE_SPACE") {
          parts.push(" ");
        } else if (breakType === "EOL_SURE_SPACE" || breakType === "LINE_BREAK") {
          parts.push("\n");
        } else if (breakType === "HYPHEN") {
          parts.push(wordText.endsWith("-") ? "\n" : "-\n");
        }
      }
      if (keptInParagraph) {
        const last = parts[parts.length - 1];
        if (last === " ") parts[parts.length - 1] = "\n";
        else if (last !== "\n") parts.push("\n");
      }
    }
  }
  return parts.join("").trimEnd();
}
