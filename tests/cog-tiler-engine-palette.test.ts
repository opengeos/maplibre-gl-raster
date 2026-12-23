import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as cogTiler from 'cog-tiler-wasm';
import maplibregl, { type Map as MapLibreMap } from 'maplibre-gl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RasterNodata } from '../src/lib/core/types';
import { CogTilerEngine, type CogTilerModule } from '../src/lib/state/CogTilerEngine';
import { createLayerState } from '../src/lib/state/RasterLayer';

const SIZE = 256;
const INDEX_0 = [200, 10, 20, 255];
const INDEX_1 = [30, 210, 40, 255];
const TRANSPARENT = [0, 0, 0, 0];

/** A one-tile paletted GeoTIFF of the whole world in EPSG:4326: index 0 in the
 * western half, index 1 in the eastern. */
function palettedTiff(nodata?: number): ArrayBuffer {
  const colorMap = new Array<number>(768).fill(0);
  [INDEX_0, INDEX_1].forEach((color, index) => {
    for (let c = 0; c < 3; c++) colorMap[c * 256 + index] = color[c] * 257;
  });
  const pixels = Uint8Array.from({ length: SIZE * SIZE }, (_, i) =>
    i % SIZE < SIZE / 2 ? 0 : 1,
  );

  const [ASCII, SHORT, LONG, DOUBLE] = [2, 3, 4, 12];
  const bytesPer: Record<number, number> = { [ASCII]: 1, [SHORT]: 2, [LONG]: 4, [DOUBLE]: 8 };
  const pixelOffset = 8192;
  const tags: [tag: number, type: number, values: number[]][] = [
    [256, LONG, [SIZE]], // ImageWidth
    [257, LONG, [SIZE]], // ImageLength
    [258, SHORT, [8]], // BitsPerSample
    [259, SHORT, [1]], // Compression: none
    [262, SHORT, [3]], // PhotometricInterpretation: palette
    [277, SHORT, [1]], // SamplesPerPixel
    [320, SHORT, colorMap],
    [322, LONG, [SIZE]], // TileWidth
    [323, LONG, [SIZE]], // TileLength
    [324, LONG, [pixelOffset]], // TileOffsets
    [325, LONG, [pixels.length]], // TileByteCounts
    [33550, DOUBLE, [360 / SIZE, 180 / SIZE, 0]], // ModelPixelScale
    [33922, DOUBLE, [0, 0, 0, -180, 90, 0]], // ModelTiepoint
    [34735, SHORT, [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326]], // GeoKeys
  ];
  if (nodata !== undefined) {
    const text = [...`${nodata}\0`].map((ch) => ch.charCodeAt(0));
    tags.push([42113, ASCII, text]);
  }

  const buffer = new ArrayBuffer(pixelOffset + pixels.length);
  const view = new DataView(buffer);
  view.setUint16(0, 0x4949, true); // little-endian
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, tags.length, true);
  let extra = 8 + 2 + tags.length * 12 + 4;
  tags.forEach(([tag, type, values], i) => {
    const entry = 10 + i * 12;
    view.setUint16(entry, tag, true);
    view.setUint16(entry + 2, type, true);
    view.setUint32(entry + 4, values.length, true);
    const bytes = values.length * bytesPer[type];
    let at = entry + 8;
    if (bytes > 4) {
      extra = Math.ceil(extra / 8) * 8;
      view.setUint32(at, extra, true);
      at = extra;
      extra += bytes;
    }
    values.forEach((value, k) => {
      const offset = at + k * bytesPer[type];
      if (type === ASCII) view.setUint8(offset, value);
      else if (type === SHORT) view.setUint16(offset, value, true);
      else if (type === LONG) view.setUint32(offset, value, true);
      else view.setFloat64(offset, value, true);
    });
  });
  new Uint8Array(buffer).set(pixels, pixelOffset);
  return buffer;
}

function makeFakeMap() {
  const sources = new Map<string, unknown>();
  const layers = new Map<string, unknown>();
  const map = {
    isStyleLoaded: () => true,
    getSource: (id: string) => sources.get(id),
    getLayer: (id: string) => layers.get(id),
    addSource: (id: string, def: unknown) => sources.set(id, def),
    addLayer: (def: { id: string }) => layers.set(def.id, def),
    removeLayer: (id: string) => layers.delete(id),
    removeSource: (id: string) => sources.delete(id),
    setPaintProperty: vi.fn(),
    setLayerZoomRange: vi.fn(),
    moveLayer: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  };
  return { map: map as unknown as MapLibreMap, layers };
}

/** Renders the world tile through the engine and the real cog-tiler-wasm, and
 * returns a pixel from each half. PNG encoding needs a canvas, so the RGBA
 * buffer is captured in its place. */
async function renderHalves(asset: 'single' | 'mosaic', nodata: RasterNodata, declared?: number) {
  const addProtocol = vi.spyOn(maplibregl, 'addProtocol');
  const { map, layers } = makeFakeMap();
  let rgba: ArrayLike<number> = [];
  const capture = async (buffer: Uint8Array | Uint8ClampedArray | null) => {
    rgba = buffer ?? [];
    return new Uint8Array();
  };
  const onError = vi.fn();
  const engine = new CogTilerEngine(map, {
    loadModule: async () =>
      ({
        ...cogTiler,
        openCog: async () => {
          const source = await cogTiler.openCog(palettedTiff(declared));
          source.renderTilePNG = async (z, x, y, opts) =>
            capture(await source.renderTileRGBA(z, x, y, opts));
          return source;
        },
        rgbaToPng: capture,
      }) as CogTilerModule,
    onBounds: vi.fn(),
    onError,
  });
  engine.sync([
    {
      id: 'p',
      source: 'https://example.com/p.tif',
      assets:
        asset === 'mosaic'
          ? [{ url: 'https://example.com/p.tif', bbox: [-180, -90, 180, 90] }]
          : null,
      state: createLayerState({ mode: 'single', bands: [1], nodata }),
      autoStats: null,
      beforeId: null,
      zoomTo: false,
    },
  ]);
  await vi.waitFor(() => expect(layers.size).toBe(1));
  const [scheme, handler] = addProtocol.mock.calls.at(-1)!;
  await handler({ url: `${scheme}://p/0/0/0` } as never, new AbortController());
  engine.destroy();
  expect(onError).not.toHaveBeenCalled();

  const pixel = (x: number) => {
    const at = (128 * 256 + x) * 4;
    return Array.from(rgba).slice(at, at + 4);
  };
  return { west: pixel(64), east: pixel(192) };
}

describe('CogTilerEngine paletted COGs', () => {
  beforeAll(async () => {
    // The wasm loaders fetch their binaries by URL; read them from disk.
    vi.stubGlobal('fetch', async (url: URL | string) => {
      const file = String(url).split('/').at(-1)!;
      const pkg = file.startsWith('whitebox') ? 'whitebox-wasm' : 'cog-tiler-wasm';
      return readFile(resolve('node_modules', pkg, file));
    });
    try {
      await cogTiler.init();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(['single', 'mosaic'] as const)('%s', (asset) => {
    it('draws index 0 with nodata "off" (#84)', async () => {
      expect(await renderHalves(asset, 'off')).toEqual({ west: INDEX_0, east: INDEX_1 });
    });

    it('draws the declared nodata index with nodata "off"', async () => {
      expect(await renderHalves(asset, 'off', 0)).toEqual({ west: INDEX_0, east: INDEX_1 });
    });

    it('keeps masking in "auto": index 0, or the declared nodata', async () => {
      expect(await renderHalves(asset, 'auto')).toEqual({ west: TRANSPARENT, east: INDEX_1 });
      expect(await renderHalves(asset, 'auto', 1)).toEqual({ west: INDEX_0, east: TRANSPARENT });
    });
  });
});
