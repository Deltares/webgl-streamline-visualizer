// scripts/download-tiff.js

import { writeFile } from 'node:fs/promises';

function sanitizeForLog(value) {
  return String(value).replaceAll(/[\r\n]/g, ' ');
}

const url =
  'https://rwsos-dataservices-ont.avi.deltares.nl/wqps/FewsWebServices//wms' +
  '?request=GetMap' +
  '&version=1.3' +
  '&layers=oceanographic_currents_d3d' +
  '&crs=EPSG%3A3857' +
  '&time=2026-09-30T10%3A00%3A00Z' +
  '&width=1027' +
  '&height=1353' +
  '&bbox=4250403.731846679%2C1054376.7660210587%2C6213628.40669648%2C3640786.6833255566' +
  '&format=image%2Ftiff' +
  '&convertVectortoRG=true' +
  '&styles=class_currents_kts' +
  '&useDisplayUnits=true';

console.log('[FEWS] requesting:');
console.log(url);

const response = await fetch(url, {
  method: 'GET',
  headers: {
    Accept: 'image/tiff',
  },
});

console.log('[FEWS] status:', response.status);
console.log('[FEWS] content-type:', sanitizeForLog(response.headers.get('content-type')));
console.log('[FEWS] content-length:', sanitizeForLog(response.headers.get('content-length')));
console.log('[FEWS] transfer-encoding:', sanitizeForLog(response.headers.get('transfer-encoding')));

if (!response.ok) {
  // FEWS often returns XML for WMS errors.
  const errorBody = await response.text();

  console.error('[FEWS] error response:');
  console.error(sanitizeForLog(errorBody));

  throw new Error(`FEWS WMS HTTP ${response.status}`);
}

// fetch() handles HTTP chunked transfer encoding for us.
// arrayBuffer() returns the complete reconstructed response body.
const buffer = await response.arrayBuffer();
const byteLengthText = sanitizeForLog(buffer.byteLength);

console.log('[FEWS] downloaded bytes:', byteLengthText);

// Check TIFF magic bytes.
const bytes = new Uint8Array(buffer);

const header = Array.from(bytes.slice(0, 8))
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join(' ');

console.log('[FEWS] first bytes:', header);

const isClassicTiff =
  (bytes[0] === 0x49 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x2a &&
    bytes[3] === 0x00) ||
  (bytes[0] === 0x4d &&
    bytes[1] === 0x4d &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x2a);

if (!isClassicTiff) {
  console.warn('[FEWS] WARNING: response does not start with a classic TIFF header');
}

// Save the complete response.
const output = 'fews-response.tiff';

await writeFile(output, Buffer.from(buffer));

console.log(`[FEWS] saved: ${output}`);
console.log(`[FEWS] size: ${byteLengthText} bytes`);