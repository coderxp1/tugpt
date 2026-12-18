/**
 * A QR-style matrix rendered deterministically from a pairing payload.
 *
 * In development preview the payload is a sample string that links
 * nothing, so this draws a clearly decorative QR-pattern (finder
 * squares + hash-derived modules) rather than a scannable code — a
 * scannable-looking fake would invite someone to treat the preview as
 * a real linking session. When the real gateway lands, its adapter
 * returns a genuine QR image/payload and this component is replaced,
 * not reused.
 */
export function QrMatrix({ payload, label }: { payload: string; label: string }) {
  const size = 25;
  let h = 2166136261;
  const cells: boolean[] = [];
  for (let i = 0; i < size * size; i++) {
    h ^= payload.charCodeAt(i % payload.length) + i;
    h = Math.imul(h, 16777619);
    cells.push(((h >>> 9) & 1) === 1);
  }
  const finder = (x: number, y: number) => {
    const inBox = (bx: number, by: number) => x >= bx && x < bx + 7 && y >= by && y < by + 7;
    if (!inBox(0, 0) && !inBox(size - 7, 0) && !inBox(0, size - 7)) return null;
    const lx = inBox(size - 7, 0) && !inBox(0, 0) ? x - (size - 7) : x;
    const ly = inBox(0, size - 7) ? y - (size - 7) : y;
    const edge = lx === 0 || lx === 6 || ly === 0 || ly === 6;
    const core = lx >= 2 && lx <= 4 && ly >= 2 && ly <= 4;
    return edge || core;
  };
  const rects = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const f = finder(x, y);
      const on = f !== null ? f : cells[y * size + x];
      if (on) rects.push(<rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} />);
    }
  }
  return (
    <svg
      role="img"
      aria-label={label}
      data-testid="wa-qr"
      width={200}
      height={200}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <g fill="#171715">{rects}</g>
    </svg>
  );
}
