/**
 * Keeps the map's coverage layers in step with the coverage state.
 *
 * One MapLibre image source per tile. The tile's four corners go straight into the
 * source's coordinates, because the backend already sends them in MapLibre's own
 * NW, NE, SE, SW order, and MapLibre then does the interpolation the frontend would
 * otherwise have had to implement.
 *
 * Written against a narrow interface rather than maplibregl.Map so the add, update
 * and remove rules can be tested without a WebGL context.
 */
import type { CoverageTile } from './coverageState';
import { TILE_SIZE, rasterRgba } from './coverageTiles';

/** The pastel fill. Opaque here; the layer's raster-opacity supplies the wash. */
export const COVERAGE_FILL = { r: 86, g: 180, b: 163, a: 255 } as const;

/**
 * One flat value for every observed cell.
 *
 * Carried by the layer rather than the pixels so that two tiles meeting at a seam
 * cannot composite into a darker band. A darker band would read as better-covered
 * ground, which is exactly the thing this overlay must not invent.
 */
export const COVERAGE_OPACITY = 0.42;

export const SOURCE_PREFIX = 'coverage-tile-';
export const LAYER_PREFIX = 'coverage-layer-';

export const sourceIdFor = (key: string): string => `${SOURCE_PREFIX}${key}`;
export const layerIdFor = (key: string): string => `${LAYER_PREFIX}${key}`;

/** The parts of maplibregl.Map this module uses. */
/** Something with an updateImage, which is what an image source has. */
interface ImageSourceLike {
  updateImage?: (options: { url: string }) => void;
}

/** Four [lon, lat] corners, as an image source's coordinates. */
export type ImageCoordinates = [
  [number, number], [number, number], [number, number], [number, number],
];

export interface CoverageImageSource {
  type: 'image';
  url: string;
  coordinates: ImageCoordinates;
}

export interface CoverageRasterLayer {
  id: string;
  type: 'raster';
  source: string;
  paint: {
    'raster-opacity': number;
    'raster-resampling': 'nearest';
    'raster-fade-duration': number;
  };
}

/**
 * The parts of maplibregl.Map this module uses.
 *
 * Deliberately exact rather than loose. Parameter types are contravariant, so a
 * Record<string, unknown> here would make the real Map fail to satisfy this
 * interface, and widening the return types to unknown is what lets the real
 * Source and StyleLayer through without importing them.
 */
export interface CoverageMapLike {
  getSource(id: string): unknown;
  addSource(id: string, source: CoverageImageSource): void;
  removeSource(id: string): void;
  getLayer(id: string): unknown;
  addLayer(layer: CoverageRasterLayer, beforeId?: string): void;
  removeLayer(id: string): void;
}

/** Turns a tile's pixels into something an image source can load. */
export type RasterEncoder = (
  pixels: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
) => string;

/**
 * Encode via a canvas. Separated out so tests can supply a stub: jsdom has no 2D
 * context, and the encoding is not what the layer rules need to prove.
 */
export const canvasEncoder: RasterEncoder = (pixels, width, height) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return '';
  ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  return canvas.toDataURL('image/png');
};

interface Rendered {
  /** The exact Set that was rendered, used as a cheap changed-or-not signal. */
  cells: ReadonlySet<number>;
}

/**
 * Tracks what is currently on the map, so a sync can tell added from changed from
 * removed without asking MapLibre to enumerate anything.
 */
export class CoverageLayers {
  private rendered = new Map<string, Rendered>();

  private readonly encode: RasterEncoder;
  /** Coverage is inserted before this layer, so it sits under everything drawn. */
  private readonly beforeId: string;

  constructor(encode: RasterEncoder = canvasEncoder, beforeId = 'search-area-fill') {
    // Declared as fields rather than constructor parameter properties, which
    // erasableSyntaxOnly forbids.
    this.encode = encode;
    this.beforeId = beforeId;
  }

  /**
   * Bring the map in line with these tiles.
   *
   * Tiles are re-encoded only when their observed set actually changed. The state
   * reuses a tile's Set object whenever an update does not touch that tile, so
   * identity is an exact "might have changed" test and a 2 Hz stream of updates
   * touching one tile does not re-encode all of them.
   */
  sync(map: CoverageMapLike, tiles: ReadonlyMap<string, CoverageTile>): void {
    for (const [key, tile] of tiles) {
      const previous = this.rendered.get(key);
      if (previous !== undefined && previous.cells === tile.cells) continue;

      const url = this.encode(rasterRgba(tile.cells, COVERAGE_FILL), TILE_SIZE, TILE_SIZE);
      const sourceId = sourceIdFor(key);
      const existing = map.getSource(sourceId) as ImageSourceLike | undefined;

      if (existing === undefined) {
        map.addSource(sourceId, {
          type: 'image',
          url,
          // Already NW, NE, SE, SW, which is the order MapLibre expects.
          coordinates: tile.cornersLonLat.map((c) => [c[0], c[1]]) as ImageCoordinates,
        });
        map.addLayer(
          {
            id: layerIdFor(key),
            type: 'raster',
            source: sourceId,
            paint: {
              'raster-opacity': COVERAGE_OPACITY,
              // Cells are real squares of ground, so their edges stay crisp rather
              // than being smoothed into a gradient that implies partial coverage.
              'raster-resampling': 'nearest',
              'raster-fade-duration': 0,
            },
          },
          // Under the search area, route, aircraft and detection markers. Passing a
          // beforeId that does not exist would throw, so it is only used when the
          // layer is actually there, which it is not during early initialization.
          map.getLayer(this.beforeId) === undefined ? undefined : this.beforeId,
        );
      } else {
        existing.updateImage?.({ url });
      }

      this.rendered.set(key, { cells: tile.cells });
    }

    // Anything the state no longer holds. A reset or a clear empties the map of
    // tiles, and leaving their layers behind would keep showing coverage the
    // backend has discarded.
    for (const key of [...this.rendered.keys()]) {
      if (tiles.has(key)) continue;
      this.removeOne(map, key);
    }
  }

  /** Drop every coverage layer, for teardown. */
  clear(map: CoverageMapLike): void {
    for (const key of [...this.rendered.keys()]) this.removeOne(map, key);
  }

  private removeOne(map: CoverageMapLike, key: string): void {
    const layerId = layerIdFor(key);
    const sourceId = sourceIdFor(key);
    if (map.getLayer(layerId) !== undefined) map.removeLayer(layerId);
    if (map.getSource(sourceId) !== undefined) map.removeSource(sourceId);
    this.rendered.delete(key);
  }
}
