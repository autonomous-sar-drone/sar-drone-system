import { describe, expect, it, vi } from 'vitest';
import type { TileCorners } from '../../types/coverage';
import {
  COVERAGE_OPACITY,
  CoverageLayers,
  type CoverageRasterLayer,
  layerIdFor,
  sourceIdFor,
  type CoverageMapLike,
} from './coverageLayer';
import type { CoverageTile } from './coverageState';
import { tileKey } from './coverageTiles';

const CORNERS: TileCorners = [
  [-98.452180000, 31.005840000],
  [-98.449499328, 31.005839972],
  [-98.449499393, 31.003530952],
  [-98.452180000, 31.003530980],
];

interface FakeSource {
  type: string;
  url: string;
  coordinates: number[][];
  updateImage: (options: { url: string }) => void;
}

function fakeMap(existingLayers: string[] = ['search-area-fill']) {
  const sources = new Map<string, FakeSource>();
  // The map's own layers are placeholders that only need an id; coverage layers
  // are the real thing. Typed as the union rather than cast, so reading paint off
  // a placeholder is a type error instead of a crash.
  const layers = new Map<string, CoverageRasterLayer | { id: string }>();
  const order: string[] = [...existingLayers];
  for (const id of existingLayers) layers.set(id, { id });

  const map: CoverageMapLike = {
    getSource: (id) => sources.get(id),
    addSource: (id, source) => {
      const entry = {
        ...source,
        updateImage: ({ url }: { url: string }) => {
          entry.url = url;
        },
      } as unknown as FakeSource;
      sources.set(id, entry);
    },
    removeSource: (id) => {
      sources.delete(id);
    },
    getLayer: (id) => layers.get(id),
    addLayer: (layer, beforeId) => {
      const id = layer.id;
      layers.set(id, layer);
      const at = beforeId === undefined ? order.length : order.indexOf(beforeId);
      order.splice(at === -1 ? order.length : at, 0, id);
    },
    removeLayer: (id) => {
      layers.delete(id);
      const at = order.indexOf(id);
      if (at !== -1) order.splice(at, 1);
    },
  };
  return { map, sources, layers, order };
}

function tile(tileRow: number, tileCol: number, cells: number[]): CoverageTile {
  return { tileRow, tileCol, cornersLonLat: CORNERS, cells: new Set(cells) };
}

function tileMap(...tiles: CoverageTile[]): Map<string, CoverageTile> {
  return new Map(tiles.map((t) => [tileKey(t.tileRow, t.tileCol), t]));
}

/** Counts encodes so re-rendering can be observed without a real canvas. */
function stubEncoder() {
  let n = 0;
  return vi.fn(() => `data:image/png;base64,stub-${(n += 1)}`);
}

describe('adding tiles', () => {
  it('creates one image source and raster layer per tile', () => {
    const { map, sources, layers } = fakeMap();
    new CoverageLayers(stubEncoder()).sync(map, tileMap(tile(0, 0, [1]), tile(-1, 2, [2])));

    expect(sources.has(sourceIdFor('0,0'))).toBe(true);
    expect(sources.has(sourceIdFor('-1,2'))).toBe(true);
    expect(layers.has(layerIdFor('0,0'))).toBe(true);
    expect(layers.has(layerIdFor('-1,2'))).toBe(true);
  });

  it('passes the corners through untouched, in MapLibre order', () => {
    // The backend sends NW, NE, SE, SW, which is exactly what an image source
    // wants. Reordering here would rotate or mirror every tile on the map.
    const { map, sources } = fakeMap();
    new CoverageLayers(stubEncoder()).sync(map, tileMap(tile(0, 0, [1])));
    expect(sources.get(sourceIdFor('0,0'))!.coordinates).toEqual([
      [-98.452180000, 31.005840000],
      [-98.449499328, 31.005839972],
      [-98.449499393, 31.003530952],
      [-98.452180000, 31.003530980],
    ]);
  });

  it('draws coverage underneath everything else on the map', () => {
    // Coverage under the route, the aircraft and the detection markers, so it can
    // never hide a sighting or the track the operator is following.
    const { map, order } = fakeMap(['search-area-fill', 'route-line', 'drone']);
    new CoverageLayers(stubEncoder()).sync(map, tileMap(tile(0, 0, [1])));
    expect(order.indexOf(layerIdFor('0,0'))).toBeLessThan(order.indexOf('search-area-fill'));
  });

  it('still adds the layer when the reference layer does not exist yet', () => {
    // A beforeId MapLibre does not know throws, and coverage arriving before the
    // other layers are built must not take the map down with it.
    const { map, layers } = fakeMap([]);
    expect(() =>
      new CoverageLayers(stubEncoder()).sync(map, tileMap(tile(0, 0, [1]))),
    ).not.toThrow();
    expect(layers.has(layerIdFor('0,0'))).toBe(true);
  });

  it('gives every tile the same opacity', () => {
    const { map, layers } = fakeMap();
    new CoverageLayers(stubEncoder()).sync(map, tileMap(tile(0, 0, [1]), tile(0, 1, [2])));
    for (const key of ['0,0', '0,1']) {
      const layer = layers.get(layerIdFor(key))!;
      expect('paint' in layer && layer.paint['raster-opacity']).toBe(COVERAGE_OPACITY);
    }
  });

  it('keeps cell edges crisp instead of smoothing them', () => {
    // A smoothed edge fades coverage out across neighbouring ground and implies a
    // partial observation that the backend never reported.
    const { map, layers } = fakeMap();
    new CoverageLayers(stubEncoder()).sync(map, tileMap(tile(0, 0, [1])));
    const layer = layers.get(layerIdFor('0,0'))!;
    expect('paint' in layer && layer.paint['raster-resampling']).toBe('nearest');
  });
});

describe('updating tiles', () => {
  it('updates the image in place rather than recreating the source', () => {
    const { map, sources } = fakeMap();
    const layers = new CoverageLayers(stubEncoder());
    const first = tile(0, 0, [1]);
    layers.sync(map, tileMap(first));
    const before = sources.get(sourceIdFor('0,0'))!.url;

    layers.sync(map, tileMap(tile(0, 0, [1, 2])));
    const after = sources.get(sourceIdFor('0,0'))!;
    expect(after.url).not.toBe(before);
    // Same source object: recreating it would make the tile flash on every update.
    expect(sources.size).toBe(1);
  });

  it('does not re-encode a tile whose cells did not change', () => {
    // At 2 Hz with several tiles on screen, re-encoding all of them on every
    // status heartbeat is wasted work on the main thread.
    const encode = stubEncoder();
    const { map } = fakeMap();
    const layers = new CoverageLayers(encode);
    const unchanged = tile(0, 1, [5]);

    layers.sync(map, tileMap(tile(0, 0, [1]), unchanged));
    expect(encode).toHaveBeenCalledTimes(2);

    // The state reuses a tile's Set when an update does not touch it.
    layers.sync(map, tileMap(tile(0, 0, [1, 2]), unchanged));
    expect(encode).toHaveBeenCalledTimes(3);
  });

  it('re-encodes a tile whose set was rebuilt, even at the same size', () => {
    // A snapshot replaces every set. Comparing sizes rather than identity would
    // leave the old image on screen after a clear and refill.
    const encode = stubEncoder();
    const { map } = fakeMap();
    const layers = new CoverageLayers(encode);
    layers.sync(map, tileMap(tile(0, 0, [1])));
    layers.sync(map, tileMap(tile(0, 0, [9])));
    expect(encode).toHaveBeenCalledTimes(2);
  });
});

describe('removing tiles', () => {
  it('removes the layer and source for a tile the state dropped', () => {
    const { map, sources, layers: mapLayers } = fakeMap();
    const layers = new CoverageLayers(stubEncoder());
    layers.sync(map, tileMap(tile(0, 0, [1]), tile(0, 1, [2])));

    layers.sync(map, tileMap(tile(0, 0, [1])));
    expect(sources.has(sourceIdFor('0,1'))).toBe(false);
    expect(mapLayers.has(layerIdFor('0,1'))).toBe(false);
    expect(sources.has(sourceIdFor('0,0'))).toBe(true);
  });

  it('removes everything when coverage is reset', () => {
    // A clear or a backend reset empties the state. Leaving the layers up would
    // keep showing ground the backend has discarded.
    const { map, sources, layers: mapLayers } = fakeMap();
    const layers = new CoverageLayers(stubEncoder());
    layers.sync(map, tileMap(tile(0, 0, [1]), tile(0, 1, [2])));

    layers.sync(map, new Map());
    expect(sources.size).toBe(0);
    expect([...mapLayers.keys()]).toEqual(['search-area-fill']);
  });

  it('re-adds a tile that comes back after a reset', () => {
    const { map, sources } = fakeMap();
    const layers = new CoverageLayers(stubEncoder());
    layers.sync(map, tileMap(tile(0, 0, [1])));
    layers.sync(map, new Map());
    layers.sync(map, tileMap(tile(0, 0, [4])));
    expect(sources.has(sourceIdFor('0,0'))).toBe(true);
  });

  it('clears everything on teardown and leaves the map own layers alone', () => {
    const { map, sources, layers: mapLayers } = fakeMap();
    const layers = new CoverageLayers(stubEncoder());
    layers.sync(map, tileMap(tile(0, 0, [1])));

    layers.clear(map);
    expect(sources.size).toBe(0);
    expect(mapLayers.has('search-area-fill')).toBe(true);
  });
});
