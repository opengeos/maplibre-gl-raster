// Named imports, not a default one: MapLibre v6 is ESM-only and dropped its
// default export.
import {
  addProtocol,
  removeProtocol,
  type Map as MapLibreMap,
} from "maplibre-gl";
import type { CogSource, RenderOptions } from "cog-tiler-wasm";
import type { GeographicBounds, RasterLayerState } from "../core/types";
import type { MosaicAsset } from "../raster/mosaic";
import { resolveZoomRange } from "./RasterLayer";
import { moveLayersIntoOrder, type LayerMove } from "./layer-order";
import { autoRangeFor, statsForBand } from "../raster/render-pipeline";
import type { AutoStats } from "../raster/stats";
import { PALETTE_COLORMAP } from "../ui/ColormapPicker";

/**
 * MapLibre's internal "style JSON applied" flag for the map's current style:
 * `Style._loaded` flips true as soon as the style is parsed, which is exactly
 * when `addSource`/`addLayer` become safe. Undefined when the flag is absent
 * (it is internal, so a MapLibre build may not expose it).
 *
 * @param map - The MapLibre map.
 * @returns The flag, or undefined when the map does not expose it.
 */
function styleParsedFlag(map: MapLibreMap): boolean | undefined {
  const loaded = (map as unknown as { style?: { _loaded?: unknown } }).style?._loaded;
  return typeof loaded === "boolean" ? loaded : undefined;
}

/**
 * Whether the map's current style accepts `addSource`/`addLayer`.
 *
 * `isStyleLoaded()` is stricter: it also waits for every source's tiles and the
 * sprite, so it stays false for a while after `style.load` and can dip false
 * again whenever a source reloads. A `style.load` event is trusted unless the
 * current style is known to be unparsed, which happens when an earlier
 * `style.load` listener already started another replacement.
 *
 * @param map - The MapLibre map.
 * @param eventType - The map event being handled, if any.
 * @returns True when custom sources and layers can be added.
 */
function styleAcceptsLayers(map: MapLibreMap, eventType?: string): boolean {
  if (map.isStyleLoaded()) return true;
  const parsed = styleParsedFlag(map);
  if (parsed !== undefined) return parsed;
  return eventType === "style.load";
}

/** The lazily-imported `cog-tiler-wasm` module surface the engine relies on. */
export type CogTilerModule = typeof import("cog-tiler-wasm");

/**
 * Adapts a layer's render options to the source about to draw them.
 *
 * With nodata off (NaN), cog-tiler falls back to the GDAL convention that index
 * 0 of a paletted COG is background, and hides it. A nodata value that no sample
 * can equal turns that fallback off, so every index draws: the palette path
 * skips non-finite samples before it compares against nodata.
 *
 * Decided per source because a mosaic renders all its assets with one set of
 * options, and only the paletted ones need this.
 */
function renderOptionsForSource(
  source: CogSource,
  render: RenderOptions,
): RenderOptions {
  return source.hasPalette && Number.isNaN(render.nodata)
    ? { ...render, nodata: -Infinity }
    : render;
}

/** A layer the engine should render, projected from a managed RasterLayer. */
export interface CogEngineLayer {
  id: string;
  /** Remote COG URL, or a local File for in-memory reads. For a mosaic layer
   * this is the manifest URL, used only as the cache identity — the pixels come
   * from {@link assets}. */
  source: string | File;
  /** The mosaic's member COGs (URL + WGS84 bbox) when this layer came from a
   * MosaicJSON or STAC manifest, else null. Present means the tile handler
   * composites the covering assets per tile instead of reading one COG. */
  assets?: MosaicAsset[] | null;
  /** Zoom below which a large mosaic is hidden, mirroring the deck.gl engine so
   * a world view never opens every asset at once. */
  minzoom?: number | null;
  state: RasterLayerState;
  autoStats: AutoStats | null;
  /** Style layer id to insert the raster beneath, when present. */
  beforeId: string | null;
  /** Fit the map to the source bounds once opened (consumed once). */
  zoomTo: boolean;
}

/** Injectable collaborators so the engine can be driven without a real wasm
 * module or a live map under tests. */
export interface CogTilerEngineDeps {
  /** Loads the optional `cog-tiler-wasm` package (default: a dynamic import). */
  loadModule: () => Promise<CogTilerModule>;
  /** Reports a source's WGS84 bounds once it opens. */
  onBounds: (
    layerId: string,
    bounds: GeographicBounds,
    zoomTo: boolean,
  ) => void;
  /** Reports statistics decoded by the same COG source that renders the layer. */
  onStats?: (layerId: string, stats: AutoStats) => void;
  /** Reports an open / module-load failure (layerId omitted for global ones). */
  onError: (layerId: string | undefined, error: Error) => void;
  /** Fires once the wasm module has loaded. Until then the engine can only
   * assume a baseline colormap set, so the owner re-renders the panel here to
   * pick up {@link CogTilerEngine.supportedColormaps}. */
  onReady?: () => void;
}

type CogBandStats = {
  min?: number;
  max?: number;
  histogram?: [number[], number[]];
};

/** Resample histogram buckets by their covered interval, preserving the total.
 * Point-mapping a short histogram leaves artificial empty gaps between bars. */
function resampleHistogram(counts: number[], targetBins = 128): number[] {
  const output = new Array<number>(targetBins).fill(0);
  if (counts.length === 0) return output;
  if (counts.length === targetBins) return counts.slice();

  const sourceWidth = 1 / counts.length;
  const targetWidth = 1 / targetBins;
  for (let source = 0; source < counts.length; source++) {
    const count = counts[source] ?? 0;
    if (!Number.isFinite(count) || count === 0) continue;
    const sourceStart = source * sourceWidth;
    const sourceEnd = (source + 1) * sourceWidth;
    const firstTarget = Math.floor(sourceStart * targetBins);
    const lastTarget = Math.min(
      targetBins - 1,
      Math.ceil(sourceEnd * targetBins) - 1,
    );
    for (let target = firstTarget; target <= lastTarget; target++) {
      const overlap = Math.max(
        0,
        Math.min(sourceEnd, (target + 1) * targetWidth) -
          Math.max(sourceStart, target * targetWidth),
      );
      output[target] += count * (overlap / sourceWidth);
    }
  }
  return output;
}

/** Convert cog-tiler's TiTiler-style statistics into the panel's 128-bin shape. */
function fromCogStatistics(raw: Record<string, CogBandStats>): AutoStats {
  const perBand = new Map<
    number,
    { min: number; max: number; histogram: number[] }
  >();
  for (const [key, stats] of Object.entries(raw)) {
    const band = Number(key.replace(/^b/, ""));
    if (
      !Number.isInteger(band) ||
      !Number.isFinite(stats.min) ||
      !Number.isFinite(stats.max)
    ) {
      continue;
    }
    const counts = stats.histogram?.[0] ?? [];
    const histogram = resampleHistogram(counts);
    perBand.set(band, { min: stats.min!, max: stats.max!, histogram });
  }
  const values = [...perBand.values()];
  if (values.length === 0) return { perBand: null, global: null };
  const global = {
    min: values.reduce((sum, s) => sum + s.min, 0) / values.length,
    max: values.reduce((sum, s) => sum + s.max, 0) / values.length,
    histogram: values[0].histogram.map((_, i) =>
      values.reduce((sum, s) => sum + (s.histogram[i] ?? 0), 0),
    ),
  };
  return { perBand, global };
}

/**
 * The colormaps assumed renderable before the wasm module has loaded.
 *
 * This is only a starting guess: once the module is in memory the engine
 * reports its real set from `colormaps()` (see
 * {@link CogTilerEngine.supportedColormaps}), so a package that ships more
 * ramps widens the picker on its own with no change here. The conservative
 * subset below is what every published version has always known, so the picker
 * never offers a ramp the tiler cannot draw during that first moment.
 *
 * Rendering an unknown name is a soft failure, not a hard one: the tiler falls
 * back to its `gray` ramp (asserted upstream by
 * `colormap::tests::unknown_name_falls_back_to_gray`), so a mismatch looks like
 * a greyscale image rather than a blank tile.
 */
export const COG_TILER_COLORMAPS: readonly string[] = [
  "viridis",
  "magma",
  "plasma",
  "inferno",
  "cividis",
  "turbo",
  "terrain",
  "blues",
  "greens",
  "reds",
  "rdylgn",
  "spectral",
  "gray",
];

/** A blank tile: cog-tiler returns an empty buffer for tiles outside the COG. */
const EMPTY_TILE = new Uint8Array(0);

/** Upper bound on how many mosaic assets one tile will composite.
 *
 * Deliberately high: this is a runaway guard for a pathological manifest, not a
 * routine limit. A zoomed-out tile legitimately spans every asset of a modest
 * mosaic (all 45 of the NAIP sample at z3), and truncating there would drop
 * real imagery from the picture. Cost stays bounded because low zoom has very
 * few tiles, high zoom exits early once a tile is opaque, and
 * {@link ASSET_CONCURRENCY} caps decodes in flight. Passing it is logged rather
 * than silently truncating. */
const MAX_TILE_ASSETS = 512;

/** How many assets a single tile opens/renders at once. Each is a CPU decode in
 * wasm, so a burst of tiles times a burst of assets would otherwise saturate the
 * main thread and stall the map. */
const ASSET_CONCURRENCY = 4;

/** The WGS84 bounds of an XYZ tile, as `[west, south, east, north]`. */
function tileBBox(
  z: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const n = 2 ** z;
  const lng = (i: number) => (i / n) * 360 - 180;
  const lat = (j: number) => {
    const t = Math.PI * (1 - (2 * j) / n);
    return (Math.atan(Math.sinh(t)) * 180) / Math.PI;
  };
  return [lng(x), lat(y + 1), lng(x + 1), lat(y)];
}

/** True when two `[west, south, east, north]` boxes overlap (edges included). */
function bboxIntersects(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/**
 * Paints `src` under whatever `dst` already holds, in place.
 *
 * "Under", not over: assets are composited in manifest order and the first one
 * covering a pixel keeps it, which matches how the pixel inspector picks the
 * asset it reports (see `assetsAt`). A mosaic's assets are drawn in whatever
 * order its spatial index yields, so no order is authoritative — being
 * self-consistent with the inspector is what matters, so the value shown on
 * click is the value drawn.
 *
 * Only fully transparent destination pixels are filled. Mosaic assets are
 * opaque inside their footprint and transparent outside it (verified against
 * `renderTileRGBA`, which returns null for a tile entirely outside a COG), so
 * partial alpha never arises in practice and true blending is not needed.
 *
 * @returns Whether `dst` is now fully opaque, so remaining assets can be skipped
 */
function paintUnder(
  dst: Uint8ClampedArray,
  src: Uint8Array | Uint8ClampedArray,
): boolean {
  let complete = true;
  for (let i = 3; i < dst.length; i += 4) {
    if (dst[i] !== 0) continue;
    if (src[i] === 0) {
      complete = false;
      continue;
    }
    dst[i - 3] = src[i - 3];
    dst[i - 2] = src[i - 2];
    dst[i - 1] = src[i - 1];
    dst[i] = src[i];
  }
  return complete;
}

/** Per-instance protocol scheme counter so multiple controls never collide on a
 * single global MapLibre protocol registration. */
let protocolSeq = 0;

interface SourceEntry {
  /** Identity of the opened resource; a change re-opens it. */
  key: string;
  source: CogSource | null;
}

/**
 * The `cog-tiler-wasm` rendering backend: a serverless CPU/WASM XYZ tiler wired
 * to a MapLibre custom protocol. For each visible layer it opens a
 * {@link CogSource} and adds a native MapLibre raster source/layer whose tiles
 * resolve through `<scheme>://<layerId>/{z}/{x}/{y}`; the protocol handler
 * renders each tile with the layer's current settings.
 *
 * The deck.gl path remains the default; this engine is constructed and synced
 * by {@link import('./LayerManager').LayerManager} only while the
 * `cog-tiler-wasm` engine is selected. The heavy wasm module and its peer deps
 * load lazily on first {@link sync}.
 */
export class CogTilerEngine {
  private _map: MapLibreMap;
  private _deps: CogTilerEngineDeps;
  private _protocol = `mlrcog${protocolSeq++}`;
  private _protocolRegistered = false;
  private _module: CogTilerModule | null = null;
  private _modulePromise: Promise<CogTilerModule> | null = null;
  private _destroyed = false;
  /** The most recent desired layer set; re-applied after async work settles. */
  private _layers: CogEngineLayer[] = [];
  private _sources = new Map<string, SourceEntry>();
  /** Render settings the protocol handler reads per tile, by layer id. A mosaic
   * layer carries `assets` instead of a single opened `source`. */
  private _registry = new Map<
    string,
    {
      source: CogSource | null;
      assets: MosaicAsset[] | null;
      render: RenderOptions;
    }
  >();
  /** Opened mosaic assets by COG URL, shared across layers and tiles, for as long
   * as a synced layer reads them. A failed open resolves null and is evicted so a
   * later tile can retry. */
  private _assetSources = new Map<string, Promise<CogSource | null>>();
  /** URLs of the assets the synced layers read. */
  private _assetUrls = new Set<string>();
  /** Last applied render key per layer, to know when to bust the tile cache. */
  private _applied = new Map<string, string>();
  /** Monotonic tile-URL version per layer, bumped to refetch on settings edits. */
  private _versions = new Map<string, number>();
  private _onStyleReady: ((event?: { type?: string }) => void) | null = null;
  private _onStyleLoading: (() => void) | null = null;
  /** Latches true once the style has loaded. After that, `isStyleLoaded()` may
   * dip false again while sources load - which must NOT re-gate later syncs, or
   * stats-driven re-renders would be lost. */
  private _styleReady = false;

  constructor(map: MapLibreMap, deps: CogTilerEngineDeps) {
    this._map = map;
    this._deps = deps;
  }

  /**
   * The colormap names this build of `cog-tiler-wasm` can actually render.
   *
   * Read from the module's own `colormaps()` once it has loaded, so upgrading
   * the package widens the picker without a change here; until then the
   * conservative {@link COG_TILER_COLORMAPS} baseline stands in. A module too
   * old to expose `colormaps()` also falls back to the baseline.
   */
  get supportedColormaps(): ReadonlySet<string> {
    let names: string[] | undefined;
    try {
      names = this._module?.colormaps?.();
    } catch {
      // A malformed module must not break the panel; fall back to the baseline.
      names = undefined;
    }
    return new Set(names?.length ? names : COG_TILER_COLORMAPS);
  }

  /** Renders the given layers (in draw order, first = bottom), adding, updating,
   * reordering, and removing native MapLibre raster layers to match. */
  sync(layers: CogEngineLayer[]): void {
    this._layers = layers;
    this._releaseAssets();
    this._apply();
  }

  /** Drops the opened mosaic assets no synced layer reads any more, so a layer
   * that comes back opens them again. */
  private _releaseAssets(): void {
    this._assetUrls = new Set(
      this._layers.flatMap((layer) => layer.assets?.map((a) => a.url) ?? []),
    );
    for (const url of this._assetSources.keys()) {
      if (!this._assetUrls.has(url)) this._assetSources.delete(url);
    }
  }

  /** Removes all MapLibre raster layers/sources this engine added, keeping the
   * opened-source cache and protocol so switching back is cheap. */
  clear(): void {
    for (const id of [...this._registry.keys()]) this._removeMapLayer(id);
    this._registry.clear();
    this._applied.clear();
  }

  /** Tears the engine down: removes its layers, the protocol, and all caches. */
  destroy(): void {
    this._destroyed = true;
    if (this._onStyleReady) {
      this._map.off("styledata", this._onStyleReady);
      this._map.off("style.load", this._onStyleReady);
      this._onStyleReady = null;
    }
    if (this._onStyleLoading) {
      this._map.off("styledataloading", this._onStyleLoading);
      this._onStyleLoading = null;
    }
    this.clear();
    if (this._protocolRegistered) {
      try {
        removeProtocol(this._protocol);
      } catch {
        // best-effort
      }
      this._protocolRegistered = false;
    }
    this._sources.clear();
    this._assetSources.clear();
    this._versions.clear();
  }

  /** Reconciles the map with {@link _layers}. COGs open as soon as the wasm
   * module is ready so their bounds are available even while the map style is
   * loading; only MapLibre source/layer mutations wait for the style. */
  private _apply(): void {
    if (this._destroyed) return;
    // Keep listening after the first successful apply. setStyle() removes all
    // custom sources/layers; a later styledata is the only signal that they
    // need to be reconciled back onto the map. The handler is idempotent:
    // ordinary styledata events simply run the same existence checks below.
    if (!this._onStyleReady) {
      this._onStyleReady = (event?: { type?: string }) => {
        if (this._destroyed) return;
        // style.load means the replacement style is parsed and accepts
        // addSource/addLayer, even though isStyleLoaded() is still false while
        // the basemap's own sources and sprite load. Requiring isStyleLoaded()
        // here stranded every raster added during a setStyle() swap (opening a
        // project with a different basemap): no later styledata re-ran it.
        if (!styleAcceptsLayers(this._map, event?.type)) return;
        this._styleReady = true;
        this._apply();
      };
      this._map.on("styledata", this._onStyleReady);
      // styledata can fire while a style swap is still loading and is not
      // guaranteed to fire again after isStyleLoaded() becomes true. MapLibre
      // emits style.load when the replacement style is ready, so listen to it
      // as the authoritative release for the initial gate. Keeping styledata
      // too restores custom layers after later style mutations that do not
      // replace the whole style.
      this._map.on("style.load", this._onStyleReady);
      // A completed style is only a latch until setStyle() begins another
      // replacement. Source requests emit sourcedataloading instead, so this
      // does not re-gate ordinary raster tile or statistics loading.
      this._onStyleLoading = () => {
        this._styleReady = false;
      };
      this._map.on("styledataloading", this._onStyleLoading);
    }

    const desired = this._layers;
    const desiredIds = new Set(desired.map((layer) => layer.id));
    // Cancel the identity check for pending opens as soon as a layer is
    // removed. Map artifacts are still cleaned below after the style gate.
    for (const id of this._sources.keys()) {
      if (!desiredIds.has(id)) this._sources.delete(id);
    }

    // Loading a COG and discovering its bounds does not depend on MapLibre's
    // style. Start that work before the style gate so consumers can fit the
    // camera even when sync() races a setStyle() call. The source completion
    // re-enters _apply(), by which time the style will usually be ready too.
    const mod = this._ensureModule();
    if (!mod) return; // loading; _apply re-runs when it resolves
    for (const layer of desired) {
      // Mosaic bounds come from the manifest, and its member COGs intentionally
      // open only when MapLibre requests a covering tile.
      if (!layer.assets) this._ensureSource(layer, mod);
    }

    // addSource/addLayer throw before the style first loads, so defer the very
    // first apply until then. Once loaded, proceed unconditionally: a later
    // isStyleLoaded() === false only means sources are still loading (adding is
    // still safe), and re-deferring would strand every subsequent sync (e.g. the
    // rescale update once auto-stats arrive).
    //
    // The wait is on 'styledata', NOT 'load': MapLibre fires 'load' exactly once
    // per map, so an engine whose first apply happens after the map has loaded --
    // while a setStyle swap is in flight, which is what opening a saved project
    // does -- would attach a one-shot 'load' handler that never fires again and
    // never add its layers at all. 'styledata' fires on every style load, so
    // re-checking isStyleLoaded() on each one latches as soon as it settles.
    if (!this._styleReady) {
      if (styleAcceptsLayers(this._map)) {
        this._styleReady = true;
      } else {
        return;
      }
    }
    this._ensureProtocol();

    // Drop layers no longer desired (hidden / removed).
    for (const id of [...this._registry.keys()]) {
      if (!desiredIds.has(id)) this._dropLayer(id);
    }
    for (const layer of desired) this._applyLayer(layer, mod);
    this._reorder(desired);
  }

  /** Returns the loaded module, or null while it loads (kicking off the load
   * and a re-apply on the first call). */
  private _ensureModule(): CogTilerModule | null {
    if (this._module) return this._module;
    if (!this._modulePromise) {
      this._modulePromise = this._deps
        .loadModule()
        .then(async (m) => {
          await m.init();
          if (!this._destroyed) this._module = m;
          return m;
        })
        .catch((err) => {
          this._modulePromise = null;
          this._deps.onError(
            undefined,
            err instanceof Error ? err : new Error(String(err)),
          );
          throw err;
        });
      this._modulePromise.then(
        () => {
          if (this._destroyed) return;
          this._apply();
          // The real colormap set is only knowable now, so let the owner
          // refresh anything derived from it.
          this._deps.onReady?.();
        },
        () => {},
      );
    }
    return null;
  }

  private _ensureProtocol(): void {
    if (this._protocolRegistered) return;
    addProtocol(
      this._protocol,
      // MapLibre's typed handler is broader than the {url}->{data} shape used
      // here; narrow it locally.
      (async (params: { url: string }) => ({
        data: await this._handleTile(params.url),
      })) as Parameters<typeof addProtocol>[1],
    );
    this._protocolRegistered = true;
  }

  /** Protocol handler: parse `<scheme>://<layerId>/<z>/<x>/<y>` and render the
   * tile with the layer's current settings. */
  private _handleTile = async (url: string): Promise<Uint8Array> => {
    try {
      const rest = url.slice(url.indexOf("://") + 3);
      const [path] = rest.split("?");
      const [layerId, zs, xs, ys] = path.split("/");
      const z = Number(zs);
      const x = Number(xs);
      const y = Number(ys);
      const entry = this._registry.get(layerId);
      if (!entry || ![z, x, y].every(Number.isFinite)) return EMPTY_TILE;
      if (entry.assets) {
        return await this._renderMosaicTile(
          entry.assets,
          entry.render,
          z,
          x,
          y,
        );
      }
      if (!entry.source) return EMPTY_TILE;
      return await entry.source.renderTilePNG(
        z,
        x,
        y,
        renderOptionsForSource(entry.source, entry.render),
      );
    } catch {
      // A failed tile renders blank rather than breaking the whole map.
      return EMPTY_TILE;
    }
  };

  /**
   * Renders one mosaic tile by compositing every asset that covers it.
   *
   * Unlike a plain layer — one open COG, one `renderTilePNG` — a mosaic has no
   * single image, so the tile is assembled here: pick the assets whose bbox
   * meets the tile, render each to RGBA, and paint them into one buffer. Assets
   * are opened lazily and cached by URL, so panning across a large mosaic only
   * ever opens what the viewport actually touched.
   *
   * Work stops as soon as the tile is fully opaque, which is the common case
   * after the first asset: mosaic assets tile the plane, so most tiles fall
   * inside exactly one.
   */
  private async _renderMosaicTile(
    assets: MosaicAsset[],
    render: RenderOptions,
    z: number,
    x: number,
    y: number,
  ): Promise<Uint8Array> {
    const mod = this._module;
    if (!mod) return EMPTY_TILE;
    const tile = tileBBox(z, x, y);
    const covering = assets.filter((a) => bboxIntersects(tile, a.bbox));
    if (covering.length === 0) return EMPTY_TILE;
    if (covering.length > MAX_TILE_ASSETS) {
      // Never silently truncate: say what was dropped, so a mosaic that renders
      // incomplete is diagnosable rather than mysterious.
      console.warn(
        `[maplibre-gl-raster] tile ${z}/${x}/${y} covered by ${covering.length} ` +
          `mosaic assets; compositing the first ${MAX_TILE_ASSETS}`,
      );
    }
    const candidates = covering.slice(0, MAX_TILE_ASSETS);

    let dst: Uint8ClampedArray | null = null;
    for (let i = 0; i < candidates.length; ) {
      // The first candidate is tried alone: mosaic assets tile the plane, so it
      // usually fills the tile and the common case costs a single decode. Only
      // once it leaves holes (an edge tile, or assets that merely touch at a
      // shared boundary) is it worth fanning out over the rest.
      const width = i === 0 ? 1 : ASSET_CONCURRENCY;
      const batch = candidates.slice(i, i + width);
      i += width;
      const rendered = await Promise.all(
        batch.map(async (asset) => {
          const source = await this._openAsset(asset.url, mod);
          if (!source || this._destroyed) return null;
          try {
            return await source.renderTileRGBA(
              z,
              x,
              y,
              renderOptionsForSource(source, render),
            );
          } catch {
            // One unreadable asset must not blank the whole tile.
            return null;
          }
        }),
      );
      for (const rgba of rendered) {
        if (!rgba) continue;
        if (!dst) dst = new Uint8ClampedArray(rgba.length);
        else if (rgba.length !== dst.length) continue;
        if (paintUnder(dst, rgba)) return mod.rgbaToPng(dst);
      }
    }
    if (!dst) return EMPTY_TILE;
    return mod.rgbaToPng(dst);
  }

  /** Opens (or reuses) a mosaic asset's COG. Resolves null on failure and drops
   * the cache entry so a later tile can retry a transient error. Also null for a
   * tile still rendering for a layer that is gone, which would open it for good. */
  private _openAsset(
    url: string,
    mod: CogTilerModule,
  ): Promise<CogSource | null> {
    const cached = this._assetSources.get(url);
    if (cached) return cached;
    if (!this._assetUrls.has(url)) return Promise.resolve(null);
    const opened: Promise<CogSource | null> = mod.openCog(url).catch(() => {
      // A layer removed and added again may have opened the asset anew meanwhile.
      if (this._assetSources.get(url) === opened) {
        this._assetSources.delete(url);
      }
      return null;
    });
    this._assetSources.set(url, opened);
    return opened;
  }

  /** Opens (or reuses) the layer's source and adds/updates its raster layer. */
  private _applyLayer(layer: CogEngineLayer, mod: CogTilerModule): void {
    // A mosaic opens nothing up front: its extent comes from the manifest (the
    // manager already has it) and its assets open per tile, on demand.
    const entry = layer.assets ? null : this._ensureSource(layer, mod);
    if (entry && !entry.source) return; // still opening; _apply re-runs on resolve
    const render = this._renderOptionsFor(layer);
    const renderKey = JSON.stringify(render);

    const srcId = this._srcId(layer.id);
    const lyrId = this._lyrId(layer.id);
    const exists = !!this._map.getSource(srcId);
    const registration = {
      source: entry?.source ?? null,
      assets: layer.assets ?? null,
      render,
    };
    if (!exists) {
      // WebKit can dispatch a custom-protocol request synchronously from
      // addLayer(). Publish the renderer first so that initial request cannot
      // observe a missing entry and cache an empty tile.
      this._registry.set(layer.id, registration);
      this._addMapLayer(layer, renderKey);
    } else if (this._applied.get(layer.id) !== renderKey) {
      // RasterTileSource has no live tiles setter, so re-add with a bumped
      // version to make MapLibre refetch with the new settings.
      this._removeMapLayer(layer.id);
      this._registry.set(layer.id, registration);
      this._addMapLayer(layer, renderKey);
    } else {
      this._registry.set(layer.id, registration);
    }
    // Opacity and the zoom range are cheap layer updates that never need a tile
    // refetch, so keep them in sync without re-adding the layer.
    if (this._map.getLayer(lyrId)) {
      this._map.setPaintProperty(lyrId, "raster-opacity", layer.state.opacity);
      const { minZoom, maxZoom } = resolveZoomRange(layer.state);
      this._map.setLayerZoomRange(lyrId, minZoom, maxZoom);
    }
  }

  private _addMapLayer(layer: CogEngineLayer, renderKey: string): void {
    const srcId = this._srcId(layer.id);
    const lyrId = this._lyrId(layer.id);
    // Clear any stale layer/source under these ids first - e.g. the deck.gl
    // custom layer keyed by the same raster id, left over from a just-switched
    // engine - so addLayer/addSource cannot throw "already exists".
    try {
      if (this._map.getLayer(lyrId)) this._map.removeLayer(lyrId);
      if (this._map.getSource(srcId)) this._map.removeSource(srcId);
    } catch {
      // best-effort
    }
    const version = (this._versions.get(layer.id) ?? 0) + 1;
    this._versions.set(layer.id, version);
    this._map.addSource(srcId, {
      type: "raster",
      tiles: [`${this._protocol}://${layer.id}/{z}/{x}/{y}?v=${version}`],
      tileSize: 256,
      // A large mosaic hides below the zoom where a single tile would span most
      // of it, so a zoomed-out view never composites every asset at once. Same
      // guard the deck.gl engine applies via MosaicLayer's minZoom.
      ...(layer.minzoom != null ? { minzoom: Math.floor(layer.minzoom) } : {}),
    });
    this._map.addLayer(
      {
        id: lyrId,
        type: "raster",
        source: srcId,
        paint: { "raster-opacity": layer.state.opacity },
      },
      this._beforeMapId(layer),
    );
    this._applied.set(layer.id, renderKey);
  }

  /** Enforces the draw order (first = bottom), honoring each layer's style
   * beforeId when present. */
  private _reorder(desired: CogEngineLayer[]): void {
    const moves: LayerMove[] = [];
    for (const layer of desired) {
      const lyrId = this._lyrId(layer.id);
      if (!this._map.getLayer(lyrId)) continue;
      moves.push({ id: lyrId, before: this._beforeMapId(layer) });
    }
    // Skipped when already in order: an in-place moveLayer still fires
    // styledata, which re-enters _apply() and would loop every frame.
    moveLayersIntoOrder(this._map, moves);
  }

  /** Opens the layer's COG (or reuses the open one), re-opening when the source
   * identity changed. */
  private _ensureSource(
    layer: CogEngineLayer,
    mod: CogTilerModule,
  ): SourceEntry {
    const key = this._sourceKey(layer.source);
    const existing = this._sources.get(layer.id);
    if (existing && existing.key === key) return existing;
    if (existing) this._dropLayer(layer.id);

    const entry: SourceEntry = { key, source: null };
    this._sources.set(layer.id, entry);
    mod.openCog(layer.source).then(
      (source) => {
        // Bail if the layer was removed or its source replaced meanwhile.
        if (this._destroyed || this._sources.get(layer.id) !== entry) return;
        entry.source = source;
        const b = source.boundsLonLat;
        if (b && b.length === 4 && b.every(Number.isFinite)) {
          this._deps.onBounds(
            layer.id,
            { west: b[0], south: b[1], east: b[2], north: b[3] },
            layer.zoomTo,
          );
        }
        if (typeof source.statistics === "function") {
          void source.statistics().then(
            (stats) => {
              if (this._destroyed || this._sources.get(layer.id) !== entry)
                return;
              this._deps.onStats?.(
                layer.id,
                fromCogStatistics(stats as Record<string, CogBandStats>),
              );
            },
            () => {
              // Statistics are an enhancement; rendering keeps its fallback range.
            },
          );
        }
        this._apply();
      },
      (err) => {
        if (this._destroyed || this._sources.get(layer.id) !== entry) return;
        this._deps.onError(
          layer.id,
          err instanceof Error ? err : new Error(String(err)),
        );
      },
    );
    return entry;
  }

  /** Maps a layer's visualization state onto cog-tiler render options. Opacity
   * is intentionally excluded (applied as a paint property instead). */
  private _renderOptionsFor(layer: CogEngineLayer): RenderOptions {
    const s = layer.state;
    // cog-tiler-wasm has no band-math endpoint, so index mode can't compute
    // (A - B) / (A + B) here. Degrade to a colormapped view of operand A —
    // the default 'maplibre-gl-raster' engine renders the real index. The
    // panel notes this limitation when the CPU engine is active.
    const colormapped = s.mode === "single" || s.mode === "index";
    const bidx = colormapped
      ? [s.bands[0] ?? 1]
      : s.bands.slice(0, 3).map((b) => b || 1);
    const opts: RenderOptions = { bidx, stretch: s.stretch, gamma: s.gamma };
    if (colormapped) {
      opts.reversed = s.reversed;
      // The embedded palette renders categorically; cog-tiler picks it up from
      // the COG, so leave colormap unset in that case.
      if (s.colormap && s.colormap !== PALETTE_COLORMAP) {
        opts.colormap = s.colormap;
      }
    }
    if (s.rescale) {
      opts.rescale = s.rescale;
    } else {
      // Mirror the panel's auto range (2-98% percentile) per band.
      const ranges = bidx.map((b) => {
        const st = statsForBand(layer.autoStats, b);
        return st ? autoRangeFor(st) : null;
      });
      if (ranges.every((r): r is [number, number] => r !== null)) {
        opts.rescale = ranges;
      }
    }
    // A numeric override maps directly and 'auto' uses the COG's declared
    // nodata (omit). 'off' passes NaN: cog-tiler takes any non-null `nodata`
    // over the file's own, and treats NaN as "no nodata value", so every pixel
    // renders. Omitting it instead would leave the declared value masking.
    // Paletted sources need more than that; see renderOptionsForSource.
    if (typeof s.nodata === "number") opts.nodata = s.nodata;
    else if (s.nodata === "off") opts.nodata = Number.NaN;
    return opts;
  }

  /** Removes a layer's MapLibre layer + source and forgets its open source. */
  private _dropLayer(id: string): void {
    this._removeMapLayer(id);
    this._sources.delete(id);
  }

  /** Removes a layer's MapLibre layer + source and per-layer render bookkeeping
   * (keeping its opened source cached). */
  private _removeMapLayer(id: string): void {
    const lyrId = this._lyrId(id);
    const srcId = this._srcId(id);
    try {
      if (this._map.getLayer(lyrId)) this._map.removeLayer(lyrId);
      if (this._map.getSource(srcId)) this._map.removeSource(srcId);
    } catch {
      // best-effort during teardown / style churn
    }
    this._registry.delete(id);
    this._applied.delete(id);
  }

  /** Resolves a layer's style beforeId only when that layer exists. */
  private _beforeMapId(layer: CogEngineLayer): string | undefined {
    if (!layer.beforeId) return undefined;
    try {
      return this._map.getLayer(layer.beforeId) ? layer.beforeId : undefined;
    } catch {
      return undefined;
    }
  }

  private _sourceKey(source: string | File): string {
    return typeof source === "string"
      ? source
      : `file:${source.name}:${source.size}:${source.lastModified}`;
  }

  private _srcId(id: string): string {
    return `${this._protocol}-src-${id}`;
  }

  // The MapLibre style-layer id is the raster layer id itself. This matches the
  // deck.gl engine (whose interleaved custom layer is keyed by the raster id),
  // so hosts that track raster layers by id - e.g. GeoLibre's layer panel and
  // on-map ordering, which expect the native layer under `info.id` - resolve the
  // same native layer for both engines.
  private _lyrId(id: string): string {
    return id;
  }
}
