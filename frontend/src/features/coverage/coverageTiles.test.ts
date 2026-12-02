import { describe, expect, it } from 'vitest';
import type { TileCorners } from '../../types/coverage';
import {
  BITMAP_BYTES,
  CELLS_PER_TILE,
  TILE_SIZE,
  cellAtOffset,
  cellCenterLonLat,
  cellCol,
  cellIndex,
  cellRow,
  cornersEqual,
  decodeObservedBitmap,
  isCellObserved,
  isValidCellIndex,
  observedIndices,
  rasterRgba,
  tileKey,
} from './coverageTiles';

/** The tile (0, 0) corners from the contract reply, NW, NE, SE, SW. */
const CORNERS: TileCorners = [
  [-98.452180000, 31.005840000],
  [-98.449499328, 31.005839972],
  [-98.449499393, 31.003530952],
  [-98.452180000, 31.003530980],
];

function bitmapOf(indices: number[]): string {
  const bytes = new Uint8Array(BITMAP_BYTES);
  for (const i of indices) bytes[i >> 3] |= 1 << (i & 7);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

describe('tile geometry', () => {
  it('is a 128 by 128 raster of 16384 cells in 2048 bytes', () => {
    expect(TILE_SIZE).toBe(128);
    expect(CELLS_PER_TILE).toBe(16384);
    expect(BITMAP_BYTES).toBe(2048);
  });

  it('is row-major with row 0 north and column 0 west', () => {
    expect(cellIndex(0, 0)).toBe(0);
    expect(cellIndex(0, 1)).toBe(1); // one cell EAST
    expect(cellIndex(1, 0)).toBe(128); // one cell SOUTH
    expect(cellRow(643)).toBe(5);
    expect(cellCol(643)).toBe(3);
  });

  it('round-trips every corner index', () => {
    for (const index of [0, 1, 127, 128, 643, 15740, CELLS_PER_TILE - 1]) {
      expect(cellIndex(cellRow(index), cellCol(index))).toBe(index);
    }
  });

  it('keeps the sign in a tile key, because tile ids are signed', () => {
    expect(tileKey(0, 0)).toBe('0,0');
    expect(tileKey(-1, -1)).toBe('-1,-1');
    expect(tileKey(-1, 1)).not.toBe(tileKey(1, -1));
  });

  it('rejects an index outside the tile', () => {
    expect(isValidCellIndex(-1)).toBe(false);
    expect(isValidCellIndex(CELLS_PER_TILE)).toBe(false);
    expect(isValidCellIndex(643.5)).toBe(false);
    expect(isValidCellIndex('643')).toBe(false);
    expect(isValidCellIndex(0)).toBe(true);
    expect(isValidCellIndex(CELLS_PER_TILE - 1)).toBe(true);
  });
});

describe('the contract orientation fixtures', () => {
  // Both fixtures come from Q-01 of the 25 November contract reply. They exist
  // because a mirrored or transposed overlay still looks like a plausible overlay.
  const CELL_SIZE_M = 2;

  it('places 11 m south and 7 m east of the anchor at tile (0, 0) index 643', () => {
    const cell = cellAtOffset(-11, 7, CELL_SIZE_M);
    expect(cell).toEqual({ tileRow: 0, tileCol: 0, row: 5, col: 3, index: 643 });
  });

  it('places 11 m north and 7 m west of the anchor at tile (-1, -1) index 15740', () => {
    // The negative case is the one that goes wrong: truncating toward zero instead
    // of flooring would put this in tile (0, 0) at row 5, col 3, the same cell as
    // the fixture above, and the overlay would fold the map onto itself.
    const cell = cellAtOffset(11, -7, CELL_SIZE_M);
    expect(cell).toEqual({ tileRow: -1, tileCol: -1, row: 122, col: 124, index: 15740 });
  });

  it('puts a point just north or west of the anchor in the previous tile, not row 0', () => {
    expect(cellAtOffset(0.5, 0, CELL_SIZE_M).tileRow).toBe(-1);
    expect(cellAtOffset(0.5, 0, CELL_SIZE_M).row).toBe(TILE_SIZE - 1);
    expect(cellAtOffset(0, -0.5, CELL_SIZE_M).tileCol).toBe(-1);
    expect(cellAtOffset(0, -0.5, CELL_SIZE_M).col).toBe(TILE_SIZE - 1);
  });

  it('puts the anchor itself in tile (0, 0) cell 0', () => {
    expect(cellAtOffset(0, 0, CELL_SIZE_M)).toEqual({
      tileRow: 0, tileCol: 0, row: 0, col: 0, index: 0,
    });
  });

  it('agrees with the fixture latitude and longitude through the tile corners', () => {
    // Independent check of the corner order: interpolating index 643 across the
    // NW/NE/SE/SW corners must land on the coordinates the contract quotes, within
    // half a cell. If the corners were listed in another order this misses badly.
    const [lon, lat] = cellCenterLonLat(CORNERS, 5, 3);
    expect(lat).toBeCloseTo(31.005740784, 4);
    expect(lon).toBeCloseTo(-98.452106700, 4);
  });

  it('interpolates north to south and west to east across the corners', () => {
    const [, northLat] = cellCenterLonLat(CORNERS, 0, 0);
    const [, southLat] = cellCenterLonLat(CORNERS, TILE_SIZE - 1, 0);
    expect(northLat).toBeGreaterThan(southLat);

    const [westLon] = cellCenterLonLat(CORNERS, 0, 0);
    const [eastLon] = cellCenterLonLat(CORNERS, 0, TILE_SIZE - 1);
    expect(eastLon).toBeGreaterThan(westLon);
  });
});

describe('bitmap decoding', () => {
  it('reads bits least significant first within each byte', () => {
    // Byte 0 = 0b00000101 sets cells 0 and 2. Reading most significant first would
    // report cells 5 and 7 instead, and the overlay would be silently scrambled.
    const bytes = decodeObservedBitmap(bitmapOf([0, 2]));
    expect(bytes).not.toBeNull();
    expect(bytes![0]).toBe(0b00000101);
    expect(isCellObserved(bytes!, 0)).toBe(true);
    expect(isCellObserved(bytes!, 1)).toBe(false);
    expect(isCellObserved(bytes!, 2)).toBe(true);
    expect(isCellObserved(bytes!, 5)).toBe(false);
    expect(isCellObserved(bytes!, 7)).toBe(false);
  });

  it('crosses byte boundaries in the same direction', () => {
    const bytes = decodeObservedBitmap(bitmapOf([7, 8]))!;
    expect(isCellObserved(bytes, 7)).toBe(true);
    expect(isCellObserved(bytes, 8)).toBe(true);
    expect(isCellObserved(bytes, 6)).toBe(false);
    expect(isCellObserved(bytes, 9)).toBe(false);
  });

  it('round-trips the fixture cells', () => {
    const bytes = decodeObservedBitmap(bitmapOf([643, 15740]))!;
    expect(observedIndices(bytes)).toEqual([643, 15740]);
  });

  it('handles an empty and a full bitmap', () => {
    expect(observedIndices(decodeObservedBitmap(bitmapOf([]))!)).toEqual([]);
    const all = Array.from({ length: CELLS_PER_TILE }, (_, i) => i);
    expect(observedIndices(decodeObservedBitmap(bitmapOf(all))!)).toHaveLength(CELLS_PER_TILE);
  });

  it('reports a wrong-sized bitmap rather than decoding part of it', () => {
    // A short bitmap would otherwise decode into a tile with its lower rows blank,
    // which reads as real uncovered ground.
    expect(decodeObservedBitmap(btoa('too short'))).toBeNull();
    expect(decodeObservedBitmap('')).toBeNull();
  });

  it('reports invalid base64 rather than throwing', () => {
    expect(decodeObservedBitmap('not base64 at all !!!')).toBeNull();
  });

  it('treats an out-of-range index as unobserved rather than reading past the buffer', () => {
    const bytes = decodeObservedBitmap(bitmapOf([0]))!;
    expect(isCellObserved(bytes, -1)).toBe(false);
    expect(isCellObserved(bytes, CELLS_PER_TILE)).toBe(false);
  });
});

describe('corner immutability', () => {
  it('matches identical corners', () => {
    expect(cornersEqual(CORNERS, [...CORNERS] as unknown as TileCorners)).toBe(true);
  });

  it('rejects any change at all, however small', () => {
    // The contract says corners are immutable for a tile. A tolerance here would
    // let a shifted frame slide in and move historical coverage off the ground it
    // was observed on.
    const moved: TileCorners = [
      [-98.452180001, 31.005840000],
      CORNERS[1], CORNERS[2], CORNERS[3],
    ];
    expect(cornersEqual(CORNERS, moved)).toBe(false);
  });

  it('rejects corners given in a different order', () => {
    const reordered: TileCorners = [CORNERS[3], CORNERS[2], CORNERS[1], CORNERS[0]];
    expect(cornersEqual(CORNERS, reordered)).toBe(false);
  });
});

describe('rasterRgba', () => {
  const PAINT = { r: 90, g: 190, b: 160, a: 110 };

  it('paints observed cells at their index and leaves the rest transparent', () => {
    const data = rasterRgba(new Set([0, 643]), PAINT);
    expect(data).toHaveLength(CELLS_PER_TILE * 4);
    expect([...data.slice(0, 4)]).toEqual([90, 190, 160, 110]);
    expect([...data.slice(643 * 4, 643 * 4 + 4)]).toEqual([90, 190, 160, 110]);
    expect([...data.slice(4, 8)]).toEqual([0, 0, 0, 0]);
  });

  it('gives every observed cell the same alpha', () => {
    // One flat value, so tiles meeting at a seam do not composite into a darker
    // band that reads as better-covered ground.
    const data = rasterRgba(new Set([0, 1, 2]), PAINT);
    expect([...data.slice(0, 12)].filter((_, i) => i % 4 === 3)).toEqual([110, 110, 110]);
  });

  it('skips an index outside the tile instead of writing past the buffer', () => {
    const data = rasterRgba(new Set([CELLS_PER_TILE, -5, 0]), PAINT);
    expect(data).toHaveLength(CELLS_PER_TILE * 4);
    expect(data[3]).toBe(110);
  });
});
