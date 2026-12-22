// The red edge around a page Vixi works in, and how to take it out of a screenshot. Hiding it for the picture made the
// whole page seem to flicker. So it stays on the screen, and because it is made of one colour at a known strength, what is
// under it can be worked out from the picture.

const RED = [239, 64, 54] as const;
/** The solid line, in CSS px. */
const LINE = 3;
/** The glow's strength (alpha) at distances from the edge of the page, straight lines in between, in CSS px. */
const GLOW = [
  [0, 0.25],
  [5, 0.19],
  [10, 0.13],
  [16, 0.08],
  [22, 0.04],
  [28, 0.014],
  [34, 0],
] as const;
const REACH = GLOW.at(-1)![0];

/** The size of the page area the edge goes around, in CSS px. */
export interface Edge {
  width: number;
  height: number;
}

const red = (alpha = 1) => `rgb(${RED.join(" ")} / ${alpha})`;

export const EDGE_LINE_CSS = `box-shadow: inset 0 0 0 ${LINE}px ${red()};`;
export const EDGE_GLOW_CSS = (() => {
  const stops = GLOW.map(([px, alpha]) => `${red(alpha)} ${px}px`).join(", ");
  const side = (to: string, at: string, size: string) =>
    `linear-gradient(to ${to}, ${stops}) ${at} / ${size} no-repeat`;
  return `background: ${[
    side("right", "left", `${REACH}px 100%`),
    side("left", "right", `${REACH}px 100%`),
    side("bottom", "top", `100% ${REACH}px`),
    side("top", "bottom", `100% ${REACH}px`),
  ].join(", ")};`;
})();

function glowAt(px: number): number {
  for (let i = 1; i < GLOW.length; i++) {
    const [b, to] = GLOW[i]!;
    const [a, from] = GLOW[i - 1]!;
    if (px < b) return from + ((to - from) * (px - a)) / (b - a);
  }
  return 0;
}

/** How much of the page shows through the glow at each pixel across `length`, for the two sides that face each other. */
export function through(length: number, k: number): Float32Array {
  return Float32Array.from({ length }, (_, i) => {
    const near = (i + 0.5) / k;
    return (1 - glowAt(near)) * (1 - glowAt(length / k - near));
  });
}

/** Undoes the glow in RGBA pixels, whose top left is at `x0`, `y0` of the page area. */
export function unglow(
  px: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  across: Float32Array,
  down: Float32Array,
): void {
  for (let i = 0; i < px.length; i += 4) {
    const at = i / 4;
    const t = across[x0 + (at % width)]! * down[y0 + Math.floor(at / width)]!;
    for (let c = 0; c < 3; c++) px[i + c] = (px[i + c]! - RED[c]! * (1 - t)) / t;
  }
}

const isRed = (px: Uint8ClampedArray, i: number) =>
  Math.abs(px[i]! - RED[0]) < 40 && px[i + 1]! < 115 && px[i + 2]! < 115;

/**
 * Takes the edge out of a picture of the page, `k` pixels per CSS px. False, and nothing changed, if it is not there as
 * drawn: something of the page's lies over it (a modal dialog's backdrop).
 */
export function takeOutEdge(g: OffscreenCanvasRenderingContext2D, edge: Edge, k: number): boolean {
  const w = Math.min(g.canvas.width, Math.round(edge.width * k));
  const h = Math.min(g.canvas.height, Math.round(edge.height * k));
  const reach = Math.ceil(REACH * k);
  if (w < reach * 3 || h < reach * 3) return false;

  const mid = Math.floor((LINE * k) / 2);
  const lines = [
    g.getImageData(0, mid, w, 1),
    g.getImageData(0, h - 1 - mid, w, 1),
    g.getImageData(mid, 0, 1, h),
    g.getImageData(w - 1 - mid, 0, 1, h),
  ];
  for (const { data } of lines) {
    let seen = 0;
    for (let i = 0; i < data.length; i += 4) if (isRed(data, i)) seen++;
    if (seen < (data.length / 4) * 0.98) return false;
  }

  const across = through(w, k);
  const down = through(h, k);
  for (const [x, y, sw, sh] of [
    [0, 0, w, reach],
    [0, h - reach, w, reach],
    [0, reach, reach, h - 2 * reach],
    [w - reach, reach, reach, h - 2 * reach],
  ] as const) {
    const strip = g.getImageData(x, y, sw, sh);
    unglow(strip.data, sw, x, y, across, down);
    g.putImageData(strip, x, y);
  }
  // The line hides what is under it: the pixels next to it stand in (one more is lost where the line's edge is blurred).
  const lost = Math.ceil(LINE * k) + 1;
  g.imageSmoothingEnabled = false;
  g.drawImage(g.canvas, lost, 0, 1, h, 0, 0, lost, h);
  g.drawImage(g.canvas, w - lost - 1, 0, 1, h, w - lost, 0, lost, h);
  g.drawImage(g.canvas, 0, lost, w, 1, 0, 0, w, lost);
  g.drawImage(g.canvas, 0, h - lost - 1, w, 1, 0, h - lost, w, lost);
  return true;
}
