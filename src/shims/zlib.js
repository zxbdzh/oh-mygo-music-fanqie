// node:zlib 的最小替身：只用 pako 的 gzip/ungzip。
import { gzip, ungzip } from 'pako';
import { Buffer } from 'buffer';

export function gzipSync(data, options = {}) {
  return Buffer.from(gzip(data, { level: options.level ?? 6 }));
}

export function gunzipSync(data) {
  return Buffer.from(ungzip(data));
}
