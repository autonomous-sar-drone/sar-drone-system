/**
 * Decoding and geometry for coverage tiles. Pure, no MapLibre, no React.
 *
 * Every tile is a fixed 128 x 128 raster of cells. The backend sends the tile's four
 * geographic corners, so the frontend never projects anything: it only has to place
 * cells correctly WITHIN that raster, and the orientation rules that make that true
 * are the whole content of this module.
 *
 * Getting the orientation wrong does not produce an obviously broken map. It
 * produces a plausible overlay covering ground the aircraft never flew, which is
 * why the fixtures in the contract reply are asserted directly in the tests.
 */
import type { LonLat, TileCorners } from '../../types/coverage';

/** Cells along one edge of a tile. */
export const TILE_SIZE = 128;

/** Cells in a tile. Indices run 0 to CELLS_PER_TILE - 1. */
export const CELLS_PER_TILE = TILE_SIZE * TILE_SIZE;

/** Bytes in a tile's observed bitmap: one bit per cell. */
export const BITMAP_BYTES = CELLS_PER_TILE / 8;

/**
 * Row-major within a tile: index = row * 128 + column.
 * Row 0 is the NORTH edge and column 0 is the WEST edge, which is also the natural
 * top-left origin of an image, so a raster built in index order needs no flipping.
 */
export function cellRow(index: number): number {
  return Math.floor(index / TILE_SIZE);
}

export function cellCol(index: number): number {
  return index % TILE_SIZE;
}

export function cellIndex(row: number, col: number): number {
  return row * TILE_SIZE + col;
}

/** A tile is identified by a pair of SIGNED integers, so keys must keep the sign. */
export function tileKey(tileRow: number, tileCol: number): string {
  return `${tileRow},${tileCol}`;
}

/**
 * Which tile and which cell within it a point falls in, given its offset in metres
 * from the session anchor.
 *
 * The frontend does not need this to draw, because the backend sends corners. It is
 * here because it is the only executable statement of the orientation rules, and
 * the contract's worked fixtures are expressed in exactly these terms. If this
 * disagrees with the backend, the overlay is wrong in a way review will not catch.
 *
 * Note the flooring. A point 1 m north of the anchor is in the row ABOVE row 0, not
 * in row 0, so negative offsets must floor away from zero rather than truncate
 * toward it, and the local row must be a true modulo rather than a remainder.
 */
/** Turns -0 into 0 and leaves everything else alone. */
function zeroed(value: number): number {
  return value === 0 ? 0 : value;
}

export function cellAtOffset(
  northM: number,
  eastM: number,
  cellSizeM: number,
): { tileRow: number; tileCol: number; row: number; col: number; index: number } {
  // Rows increase SOUTH, so a northward offset is a negative row. Flooring a
  // negative zero yields -0, which is equal to 0 under === but is a different
  // object key and a different value to a deep comparison, so it is normalized at
  // the source rather than at each of the five values derived from it.
  const globalRow = zeroed(Math.floor(-northM / cellSizeM));
  const globalCol = zeroed(Math.floor(eastM / cellSizeM));
  const tileRow = zeroed(Math.floor(globalRow / TILE_SIZE));
  const tileCol = zeroed(Math.floor(globalCol / TILE_SIZE));
  const row = globalRow - tileRow * TILE_SIZE;
  const col = globalCol - tileCol * TILE_SIZE;
  return { tileRow, tileCol, row, col, index: cellIndex(row, col) };
}

/**
 * Decode a tile's observed bitmap. Returns null rather than throwing on anything
 * that is not exactly BITMAP_BYTES of valid base64, so one malformed tile cannot
 * take down the payload it arrived in.
 */
export function decodeObservedBitmap(base64: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  if (binary.length !== BITMAP_BYTES) return null;
  const bytes = new Uint8Array(BITMAP_BYTES);
  for (let i = 0; i < BITMAP_BYTES; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Whether a cell is set in a decoded bitmap.
 * Least significant bit first within each byte: cell 0 is bit 0 of byte 0, cell 8 is
 * bit 0 of byte 1. Reading these in the other order produces an overlay that looks
 * entirely reasonable and is scrambled, so the bit order is asserted in the tests.
 */
export function isCellObserved(bytes: Uint8Array, index: number): boolean {
  if (index < 0 || index >= CELLS_PER_TILE) return false;
  return (bytes[index >> 3] & (1 << (index & 7))) !== 0;
}

/** Every observed cell index in a decoded bitmap, ascending. */
export function observedIndices(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (let byte = 0; byte < BITMAP_BYTES; byte += 1) {
    const value = bytes[byte];
    if (value === 0) continue;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((value & (1 << bit)) !== 0) out.push(byte * 8 + bit);
    }
  }
  return out;
}

/** True when an index could name a cell in a tile. */
export function isValidCellIndex(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < CELLS_PER_TILE
  );
}

function sameLonLat(a: LonLat, b: LonLat): boolean {
  // Exact comparison on purpose. The contract says a tile's corners are immutable,
  // so any difference at all means the backend changed geometry under an existing
  // tile, which must be rejected rather than tolerated within a fudge factor.
  return a[0] === b[0] && a[1] === b[1];
}

/** Whether two corner tuples describe the same tile footprint. */
export function cornersEqual(a: TileCorners, b: TileCorners): boolean {
  for (let i = 0; i < 4; i += 1) {
    if (!sameLonLat(a[i], b[i])) return false;
  }
  return true;
}

/**
 * The geographic centre of one cell, by bilinear interpolation across the tile's
 * corners.
 *
 * Only used to check orientation against the contract's fixtures and for debugging.
 * Nothing in the render path needs it, because MapLibre does this interpolation
 * itself when it stretches the raster across the same four corners.
 */
export function cellCenterLonLat(corners: TileCorners, row: number, col: number): LonLat {
  const [nw, ne, se, sw] = corners;
  // Cell centres sit half a cell in from the edge the index counts from.
  const u = (col + 0.5) / TILE_SIZE;
  const v = (row + 0.5) / TILE_SIZE;
  const north: LonLat = [nw[0] + (ne[0] - nw[0]) * u, nw[1] + (ne[1] - nw[1]) * u];
  const south: LonLat = [sw[0] + (se[0] - sw[0]) * u, sw[1] + (se[1] - sw[1]) * u];
  return [north[0] + (south[0] - north[0]) * v, north[1] + (south[1] - north[1]) * v];
}

/** RGBA for the overlay fill, as 0-255 components. */
export interface CoverageRgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * Paint a tile's observed cells into an RGBA buffer, ready for an ImageData.
 *
 * Every observed cell gets exactly the same colour and alpha, including where
 * tiles meet. Compositing two semi-transparent layers would darken the seam and
 * make adjacent tiles read as more-covered ground, which is why coverage is drawn
 * as one flat value rather than accumulated per observation.
 */
export function rasterRgba(
  cells: ReadonlySet<number>,
  color: CoverageRgba,
): Uint8ClampedArray<ArrayBuffer> {
  // Explicitly over an ArrayBuffer, not any ArrayBufferLike: ImageData will not
  // accept a view that might be backed by a SharedArrayBuffer.
  const data = new Uint8ClampedArray(new ArrayBuffer(CELLS_PER_TILE * 4));
  for (const index of cells) {
    if (!isValidCellIndex(index)) continue;
    const at = index * 4;
    data[at] = color.r;
    data[at + 1] = color.g;
    data[at + 2] = color.b;
    data[at + 3] = color.a;
  }
  return data;
}
