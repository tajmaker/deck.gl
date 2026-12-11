// Diagnostic-only test for deck.gl #11609, pinned master 0a9af29.
import {test, expect} from 'vitest';
import {Deck, MapView, OrbitView} from '@deck.gl/core';
import {TerrainLayer} from '@deck.gl/geo-layers';
import {parse} from '@loaders.gl/core';
import type {Device} from '@luma.gl/core';
import {TerrainLoader} from '@loaders.gl/raster/terrain/bundled';

const SIZE = 256;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function constantPng(): Promise<ArrayBuffer> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgb(0,0,0)';
  ctx.fillRect(0, 0, SIZE, SIZE);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encode failed')), 'image/png')
  );
  expect(blob.type).toBe('image/png');
  return blob.arrayBuffer();
}

async function run(order: string[], png: ArrayBuffer) {
  const requests: {url: string; viewport: string; bounds: number[]; draws: number}[] = [];
  const settled: string[] = [];
  const tileErrors: string[] = [];
  const deckErrors: string[] = [];
  let ownedDevice: Device | undefined;
  let draws = 0;
  let green = 0;
  let readError = 0;
  let sample = false;
  let sampled = false;
  const pixels = new Uint8Array(SIZE * SIZE * 4);
  const map = new MapView({id: 'map', width: SIZE, height: SIZE});
  const orbit = new OrbitView({id: 'orbit', x: SIZE, width: SIZE, height: SIZE});
  const layer = new TerrainLayer({
    id: 'terrain',
    elevationData: 'local-dem/{z}/{x}/{y}.png',
    minZoom: 2,
    maxZoom: 2,
    maxRequests: 1,
    color: [0, 255, 0],
    material: false,
    elevationDecoder: {rScaler: 1, gScaler: 0, bScaler: 0, offset: 0},
    fetch: async (url, {layer: source, loadOptions}) => {
      const bounds = loadOptions.terrain.bounds as number[];
      requests.push({url, viewport: source.context.viewport.id, bounds, draws});
      // Keep scheduler slots occupied so subsequent request starts span screen frames.
      await sleep(50);
      // Production terrain decoder, no worker/CDN or network; actual encoded PNG bytes.
      return parse(png.slice(0), TerrainLoader, {
        ...loadOptions,
        core: {...loadOptions.core, worker: false}
      });
    },
    onTileLoad: tile => settled.push(tile.id),
    onTileError: (error: unknown) => tileErrors.push(String(error))
  });
  const canvas = document.createElement('canvas');
  canvas.width = SIZE * 2;
  canvas.height = SIZE;
  canvas.style.width = `${SIZE * 2}px`;
  canvas.style.height = `${SIZE}px`;
  document.body.append(canvas);
  const deck = new Deck({
    canvas,
    width: SIZE * 2,
    height: SIZE,
    useDevicePixels: false,
    deviceProps: {type: 'webgl'},
    normalizedColors: false,
    views: order.map(id => id === 'map' ? map : orbit),
    initialViewState: {map: {longitude: 0, latitude: 0, zoom: 2}, orbit: {target: [0, 0, 0], zoom: 0}},
    layers: [],
    layerFilter: ({viewport}) => viewport.id === 'map',
    onDeviceInitialized: device => {ownedDevice = device;},
    onError: error => deckErrors.push(String(error)),
    onAfterRender: ({gl}) => {
      draws++;
      if (!sample || !gl) return;
      // Read in the same draw callback, before the default framebuffer is discarded.
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      readError = gl.getError();
      green = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 1] > 100 && pixels[i] < 40 && pixels[i + 2] < 40) green++;
      }
      sampled = true;
    }
  });
  try {
    for (let i = 0; i < 200 && !draws && !deckErrors.length; i++) await sleep(25);
    expect(draws, 'empty scene rendered before starting requests').toBeGreaterThan(0);
    // Queued layer update occurs in Deck's frame update, before its synchronous screen draw.
    deck.setProps({layers: [layer]});
    for (let i = 0; i < 400 && settled.length + tileErrors.length < 4 && !deckErrors.length; i++) await sleep(25);
    // Allow the async onTileLoad updates to materialize their mesh sublayers.
    for (let i = 0; i < 100 && !layer.isLoaded && !deckErrors.length; i++) await sleep(25);
    await sleep(150);
    sample = true;
    deck.redraw('terrain11609 sample');
    expect(sampled, 'WebGL framebuffer read executed').toBe(true);
    const result = {order, green, draws, readError, requests, settled, tileErrors, deckErrors,
      loaded: layer.isLoaded, nonFiniteBounds: requests.filter(r => r.bounds.some(n => !Number.isFinite(n))).length};
    console.log('TERRAIN11609 ' + JSON.stringify(result));
    return result;
  } finally {
    deck.finalize();
    ownedDevice?.loseDevice();
    ownedDevice?.destroy();
    canvas.remove();
  }
}

test('map-only terrain has equivalent rendered coverage in either view order', async () => {
  const png = await constantPng();
  const single = await run(['map'], png);
  const swapped = await run(['orbit', 'map'], png);
  const dual = await run(['map', 'orbit'], png);
  // Positive controls: all four tiles decode, and actual visible terrain fills most of the map.
  for (const control of [single, swapped]) {
    expect(control.deckErrors).toEqual([]);
    expect(control.tileErrors).toEqual([]);
    expect(control.settled).toHaveLength(4);
    expect(control.nonFiniteBounds).toBe(0);
    expect(control.readError).toBe(0);
    expect(control.green).toBeGreaterThan(SIZE * SIZE * 0.5);
  }
  expect(swapped.green).toBeGreaterThan(single.green * 0.95);
  expect(dual.readError).toBe(0);
  // Regression oracle: the other view is filtered and cannot affect terrain coverage.
  expect(dual.green, 'Map→Orbit should preserve Map-only visible terrain').toBeGreaterThan(single.green * 0.95);
  expect(dual.tileErrors).toEqual([]);
  expect(dual.deckErrors).toEqual([]);
  expect(dual.nonFiniteBounds).toBe(0);
}, 60000);
