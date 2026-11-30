import type { Feature, FeatureCollection } from 'geojson';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, MapMouseEvent } from 'maplibre-gl';
// MapLibre 6 locates its worker relative to its own file, which breaks once Vite bundles it.
// Let Vite build the worker (with its shared chunk) and hand MapLibre the resulting URL.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import type { DetectionCandidate } from '../../types/detections';
import type { Route } from '../../types/routes';
import type { EditMode } from '../planning/planningState';
import { canAppendVertex, canClose, type LatLon } from '../searchArea/geometry';
import type { RouteProgress } from '../../types/coverage';
import { CoverageLayers } from '../coverage/coverageLayer';
import type { CoverageTile } from '../coverage/coverageState';
import { DetectionMarkerLayer, REVISIT_CLOSED, type RevisitPolicy } from './detectionMarkerLayer';
import { progressAppliesTo, routeSegments } from './routeProgress';
import { headingSegment, type DronePose } from './headingIndicator';
import { INITIAL_ZOOM, MAP_COLORS, SNAP_PX, initialCenter, mapStyle } from './mapConfig';

export interface MapViewProps {
  vertices: LatLon[];
  closed: boolean;
  mode: EditMode;
  selectedIndex: number | null;
  /** Closed polygon currently fails a local check (e.g. a drag made edges cross). */
  shapeInvalid: boolean;
  /** Read-only. Fed from planning state's currentRoute, never edited here. */
  route: Route | null;
  drone: DronePose | null;
  /** Reviewed and pending detections; the marker layer decides which are drawn. */
  detections: DetectionCandidate[];
  /** Selecting a marker moves the review queue; it never records a decision. */
  onSelectDetection?: (candidateId: string) => void;
  /** PHASE 2. Mission-side permission for the popup's Revisit action. */
  revisitPolicy?: RevisitPolicy;
  /** PHASE 2. Receives a candidate id only; never a coordinate. */
  onRevisitDetection?: (candidateId: string) => void;
  /** PHASE 3. Observed ground, keyed by tile. Drawn under every other layer. */
  coverageTiles?: ReadonlyMap<string, CoverageTile>;
  /** PHASE 3. Backend-reported progress through the planned route. */
  routeProgress?: RouteProgress | null;
  /** PHASE 3. The plan the running mission belongs to, for matching progress. */
  missionPlanId?: string | null;
  /** PHASE 3. The plan currently drawn, for matching progress. */
  displayedPlanId?: string | null;
  /** Bump to re-center on the drone. */
  centerOnDroneRequest: number;
  /** Where "Show on map" asked to centre. nonce changes even for the same point. */
  focus: MapFocus | null;
  onAddVertex: (point: LatLon) => void;
  onClose: () => void;
  onMoveVertex: (index: number, point: LatLon) => void;
  onSelectVertex: (index: number | null) => void;
}

/** A request to centre the map, carried as data so the same point can be re-requested. */
export interface MapFocus {
  latitudeDeg: number;
  longitudeDeg: number;
  nonce: number;
}

type FC = FeatureCollection;
const EMPTY: FC = { type: 'FeatureCollection', features: [] };
maplibregl.setWorkerUrl(maplibreWorkerUrl);

const toLatLon = (l: maplibregl.LngLat): LatLon => ({ latitudeDeg: l.lat, longitudeDeg: l.lng });
const toCoord = (p: LatLon): [number, number] => [p.longitudeDeg, p.latitudeDeg];

/** Each concern is its own source + layers so later coverage/trail layers slot in beside them. */
const SOURCES = [
  'search-area', 'route', 'draw-preview', 'vertices', 'drone-heading', 'drone', 'detections',
] as const;

function addLayers(map: maplibregl.Map) {
  for (const id of SOURCES) map.addSource(id, { type: 'geojson', data: EMPTY });
  const areaColor: maplibregl.ExpressionSpecification = [
    'case', ['get', 'invalid'], MAP_COLORS.areaError, MAP_COLORS.area,
  ];

  map.addLayer({
    id: 'search-area-fill', type: 'fill', source: 'search-area',
    filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-color': areaColor, 'fill-opacity': 0.12 },
  });
  map.addLayer({
    id: 'search-area-line', type: 'line', source: 'search-area',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': areaColor, 'line-width': 2.5 },
  });
  // Route sits above the search area, with a white casing so it reads on any basemap.
  map.addLayer({
    id: 'route-casing', type: 'line', source: 'route',
    filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': MAP_COLORS.casing, 'line-width': 6 },
  });
  // PHASE 3. Completed legs go green, the active leg is widened, and everything
  // else keeps the ordinary route blue. With no progress reported every segment
  // falls through to that blue, which is exactly how the route looked before.
  map.addLayer({
    id: 'route-line', type: 'line', source: 'route',
    filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': [
        'case', ['==', ['get', 'completed'], true], MAP_COLORS.routeFlown, MAP_COLORS.route,
      ],
      'line-width': ['case', ['==', ['get', 'active'], true], 5, 3],
    },
  });
  map.addLayer({
    id: 'route-start', type: 'circle', source: 'route',
    filter: ['==', ['geometry-type'], 'Point'],
    paint: {
      'circle-radius': 6, 'circle-color': MAP_COLORS.routeStart,
      'circle-stroke-color': MAP_COLORS.casing, 'circle-stroke-width': 2,
    },
  });
  // Legal next segment: thin dashed orange. Illegal crossing: thick solid red with a casing,
  // so it reads as "blocked" at a glance rather than as a slightly different orange.
  map.addLayer({
    id: 'draw-preview', type: 'line', source: 'draw-preview',
    filter: ['==', ['get', 'valid'], true],
    layout: { 'line-cap': 'round' },
    paint: { 'line-color': MAP_COLORS.area, 'line-width': 2.5, 'line-dasharray': [2, 1.5] },
  });
  map.addLayer({
    id: 'draw-preview-blocked-casing', type: 'line', source: 'draw-preview',
    filter: ['==', ['get', 'valid'], false],
    layout: { 'line-cap': 'round' },
    paint: { 'line-color': MAP_COLORS.casing, 'line-width': 7 },
  });
  map.addLayer({
    id: 'draw-preview-blocked', type: 'line', source: 'draw-preview',
    filter: ['==', ['get', 'valid'], false],
    layout: { 'line-cap': 'round' },
    paint: { 'line-color': MAP_COLORS.blocked, 'line-width': 4 },
  });
  map.addLayer({
    id: 'vertex-handles', type: 'circle', source: 'vertices',
    paint: {
      'circle-radius': ['case', ['get', 'selected'], 8, ['get', 'snapTarget'], 9, 6],
      'circle-color': ['case', ['get', 'selected'], MAP_COLORS.area, MAP_COLORS.casing],
      'circle-stroke-color': MAP_COLORS.area,
      'circle-stroke-width': 2.5,
    },
  });
  // Heading stick, drawn under the marker so the circle stays the position of record.
  map.addLayer({
    id: 'drone-heading-casing', type: 'line', source: 'drone-heading',
    layout: { 'line-cap': 'round' },
    paint: { 'line-color': MAP_COLORS.casing, 'line-width': 6 },
  });
  map.addLayer({
    id: 'drone-heading', type: 'line', source: 'drone-heading',
    layout: { 'line-cap': 'round' },
    paint: { 'line-color': MAP_COLORS.droneHeading, 'line-width': 3 },
  });
  map.addLayer({
    id: 'drone', type: 'circle', source: 'drone',
    paint: {
      'circle-radius': 7, 'circle-color': MAP_COLORS.drone,
      'circle-stroke-color': MAP_COLORS.casing, 'circle-stroke-width': 2.5,
    },
  });
}

function setData(map: maplibregl.Map, id: (typeof SOURCES)[number], data: FC) {
  (map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
}

export function MapView(props: MapViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const propsRef = useRef(props);
  const dragIndexRef = useRef<number | null>(null);
  const cursorRef = useRef<{ point: maplibregl.Point; lngLat: maplibregl.LngLat } | null>(null);
  const snappingRef = useRef(false);
  const userMovedRef = useRef(false);
  const centeredOnDroneRef = useRef(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    propsRef.current = props;
  });

  /** Live segment from the newest vertex to the cursor, red when it can't be committed. */
  function updatePreview() {
    const map = mapRef.current;
    const { mode, vertices } = propsRef.current;
    const cursor = cursorRef.current;
    snappingRef.current = false;
    if (!map || mode !== 'drawing' || vertices.length === 0 || !cursor) {
      if (map?.getSource('draw-preview')) setData(map, 'draw-preview', EMPTY);
      updateVertices();
      return;
    }
    const last = vertices[vertices.length - 1];
    let end = toLatLon(cursor.lngLat);
    let valid = canAppendVertex(vertices, end);
    if (vertices.length >= 3) {
      const firstPx = map.project(toCoord(vertices[0]));
      if (Math.hypot(firstPx.x - cursor.point.x, firstPx.y - cursor.point.y) <= SNAP_PX) {
        snappingRef.current = true;
        end = vertices[0];
        valid = canClose(vertices);
      }
    }
    setData(map, 'draw-preview', {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature', properties: { valid },
        geometry: { type: 'LineString', coordinates: [toCoord(last), toCoord(end)] },
      }],
    });
    map.getCanvas().style.cursor = snappingRef.current ? 'pointer' : valid ? 'crosshair' : 'not-allowed';
    updateVertices();
  }

  function updateVertices() {
    const map = mapRef.current;
    if (!map?.getSource('vertices')) return;
    const { mode, vertices, selectedIndex } = propsRef.current;
    const show = mode === 'drawing' || mode === 'editing';
    setData(map, 'vertices', {
      type: 'FeatureCollection',
      features: show
        ? vertices.map((v, index) => ({
            type: 'Feature',
            properties: {
              index,
              selected: index === selectedIndex,
              snapTarget: index === 0 && snappingRef.current,
            },
            geometry: { type: 'Point', coordinates: toCoord(v) },
          }))
        : [],
    });
  }

  function vertexAt(point: maplibregl.Point): number | null {
    const map = mapRef.current;
    if (!map) return null;
    const hit = map.queryRenderedFeatures(point, { layers: ['vertex-handles'] })[0];
    const index = hit?.properties?.index;
    return typeof index === 'number' ? index : null;
  }

  // Create the map once.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const map = new maplibregl.Map({
      container,
      style: mapStyle(),
      center: initialCenter(),
      zoom: INITIAL_ZOOM,
      attributionControl: { compact: true },
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

    // style.load fires once the style is parsed, without waiting for basemap tiles. With no
    // internet (or a slow tile server) 'load' can be delayed indefinitely, and the operator must
    // still be able to draw.
    map.once('style.load', () => {
      addLayers(map);
      setReady(true);
    });

    const markUserMoved = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) userMovedRef.current = true;
    };
    map.on('dragstart', markUserMoved);
    map.on('zoomstart', markUserMoved);

    map.on('mousemove', (e: MapMouseEvent) => {
      cursorRef.current = { point: e.point, lngLat: e.lngLat };
      const { mode, onMoveVertex } = propsRef.current;
      if (dragIndexRef.current !== null) {
        onMoveVertex(dragIndexRef.current, toLatLon(e.lngLat));
        return;
      }
      if (mode === 'drawing') {
        updatePreview();
      } else if (mode === 'editing') {
        map.getCanvas().style.cursor = vertexAt(e.point) !== null ? 'grab' : '';
      } else {
        map.getCanvas().style.cursor = '';
      }
    });

    map.getCanvas().addEventListener('mouseleave', () => {
      cursorRef.current = null;
      updatePreview();
    });

    // MapLibre does not fire click after a drag-pan, which gives us click-to-place / drag-to-pan.
    map.on('click', (e: MapMouseEvent) => {
      const { mode, vertices, onAddVertex, onClose, onSelectVertex } = propsRef.current;
      if (mode === 'drawing') {
        cursorRef.current = { point: e.point, lngLat: e.lngLat };
        updatePreview();
        if (snappingRef.current) {
          if (canClose(vertices)) onClose();
          return;
        }
        const point = toLatLon(e.lngLat);
        if (canAppendVertex(vertices, point)) onAddVertex(point);
      } else if (mode === 'editing') {
        onSelectVertex(vertexAt(e.point));
      }
    });

    map.on('mousedown', (e: MapMouseEvent) => {
      if (propsRef.current.mode !== 'editing') return;
      const index = vertexAt(e.point);
      if (index === null) return;
      e.preventDefault(); // stop the map from panning while a vertex is dragged
      dragIndexRef.current = index;
      map.dragPan.disable();
      map.getCanvas().style.cursor = 'grabbing';
      propsRef.current.onSelectVertex(index);
    });

    const endDrag = () => {
      if (dragIndexRef.current === null) return;
      dragIndexRef.current = null;
      map.dragPan.enable();
      map.getCanvas().style.cursor = '';
    };
    window.addEventListener('mouseup', endDrag);

    const resize = new ResizeObserver(() => map.resize());
    resize.observe(container);

    return () => {
      window.removeEventListener('mouseup', endDrag);
      resize.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  const {
    vertices, closed, mode, selectedIndex, shapeInvalid, route, drone, detections,
    centerOnDroneRequest, focus, revisitPolicy,
    coverageTiles, routeProgress, missionPlanId, displayedPlanId,
  } =
    props;

  // Search-area polygon (closed) or polyline (still drawing).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const coords = vertices.map(toCoord);
    let features: Feature[] = [];
    if (closed && coords.length >= 3) {
      features = [{
        type: 'Feature', properties: { invalid: shapeInvalid },
        geometry: { type: 'Polygon', coordinates: [[...coords, coords[0]]] },
      }];
    } else if (coords.length >= 2) {
      features = [{
        type: 'Feature', properties: { invalid: false },
        geometry: { type: 'LineString', coordinates: coords },
      }];
    }
    setData(map, 'search-area', { type: 'FeatureCollection', features });
    updatePreview();
    // Panning to draw on a map that can't be double-click zoomed avoids accidental zooms mid-polygon.
    if (mode === 'drawing') map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
    if (mode !== 'drawing' && mode !== 'editing') map.getCanvas().style.cursor = '';
    // updatePreview reads refs; listing it would recreate the effect every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, vertices, closed, mode, selectedIndex, shapeInvalid]);

  // Route layer: renders whatever currentRoute holds (preview now, live route_update later).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    if (!route || route.waypoints.length === 0) {
      setData(map, 'route', EMPTY);
      return;
    }
    const coords = route.waypoints.map(toCoord);
    // Progress only styles the route it was measured against. A mismatch falls
    // back to null, which draws the ordinary route rather than marking legs of one
    // plan as flown on another plan's geometry.
    const applies = progressAppliesTo(
      routeProgress ?? null, missionPlanId ?? null, displayedPlanId ?? null, coords.length,
    );
    const segments = routeSegments(coords, applies ? (routeProgress ?? null) : null);
    setData(map, 'route', {
      type: 'FeatureCollection',
      features: [
        ...segments.map((segment) => ({
          type: 'Feature' as const,
          properties: {
            index: segment.index, completed: segment.completed, active: segment.active,
          },
          geometry: { type: 'LineString' as const, coordinates: segment.coordinates },
        })),
        { type: 'Feature', properties: { role: 'start' }, geometry: { type: 'Point', coordinates: coords[0] } },
      ],
    });
  }, [ready, route, routeProgress, missionPlanId, displayedPlanId]);

  // Drone marker from telemetry_update.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    setData(map, 'drone', drone
      ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: toCoord(drone) } }] }
      : EMPTY);
    // Unknown heading leaves this empty rather than pointing the operator an arbitrary way.
    const segment = drone ? headingSegment(drone) : null;
    setData(map, 'drone-heading', segment
      ? {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature', properties: {},
            geometry: { type: 'LineString', coordinates: segment.map(toCoord) },
          }],
        }
      : EMPTY);
    // First fix: bring the drone into view, but never move the map under an operator who has
    // already panned or is planning (a jump mid-drawing would shift every vertex on screen).
    const planning = propsRef.current.mode !== 'none';
    if (drone && !centeredOnDroneRef.current && !userMovedRef.current && !planning) {
      centeredOnDroneRef.current = true;
      map.jumpTo({ center: toCoord(drone) });
    }
  }, [ready, drone]);

  // PHASE 3. Coverage is one image source per tile, rebuilt only for tiles whose
  // observed set actually changed. Held in a ref so the same instance survives
  // re-renders and can clean its own sources up.
  const coverageLayers = useRef<CoverageLayers | null>(null);
  useEffect(() => {
    if (!ready) return;
    const layers = new CoverageLayers();
    coverageLayers.current = layers;
    return () => {
      const map = mapRef.current;
      // The map may already be torn down, in which case its sources went with it.
      if (map !== null) layers.clear(map);
      coverageLayers.current = null;
    };
  }, [ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    coverageLayers.current?.sync(map, coverageTiles ?? new Map());
  }, [ready, coverageTiles]);

  // Detection markers are DOM overlays, not a layer: they carry a visible number and
  // need a real hover target, neither of which a glyph-less symbol layer can give.
  const markerLayer = useRef<DetectionMarkerLayer | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const layer = new DetectionMarkerLayer(map, {
      onSelect: (candidateId) => propsRef.current.onSelectDetection?.(candidateId),
      onRevisit: (candidateId) => propsRef.current.onRevisitDetection?.(candidateId),
    });
    markerLayer.current = layer;
    layer.setRevisitPolicy(propsRef.current.revisitPolicy ?? REVISIT_CLOSED);
    layer.sync(propsRef.current.detections);
    return () => {
      layer.destroy();
      markerLayer.current = null;
    };
  }, [ready]);

  useEffect(() => {
    markerLayer.current?.sync(detections);
  }, [detections]);

  // Mission permission changes on its own schedule, so it is pushed separately
  // rather than waiting for the next candidate update.
  const revisitAllows = revisitPolicy?.missionAllows ?? false;
  const revisitReason = revisitPolicy?.missionReason ?? null;
  useEffect(() => {
    markerLayer.current?.setRevisitPolicy({
      missionAllows: revisitAllows,
      missionReason: revisitReason,
    });
  }, [revisitAllows, revisitReason]);

  // "Show on map": centre on a candidate without changing anything about it.
  const focusNonce = focus?.nonce ?? 0;
  useEffect(() => {
    const map = mapRef.current;
    const target = propsRef.current.focus;
    if (!map || focusNonce === 0 || !target) return;
    map.easeTo({ center: [target.longitudeDeg, target.latitudeDeg], zoom: 18, duration: 400 });
  }, [focusNonce]);

  useEffect(() => {
    const map = mapRef.current;
    const target = propsRef.current.drone;
    if (!map || centerOnDroneRequest === 0 || !target) return;
    map.easeTo({ center: toCoord(target), duration: 400 });
  }, [centerOnDroneRequest]);

  return <div ref={containerRef} className="map-view" data-testid="map-view" />;
}
