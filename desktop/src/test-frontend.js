'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg'
};

function loadTestFrontend(session, origin, directory) {
  const index = path.join(directory, 'index.html');
  if (!fs.existsSync(index)) return;
  const assetDir = path.join(directory, 'assets');
  const assets = new Map();
  for (const file of fs.readdirSync(assetDir, { withFileTypes: true })) {
    const type = TYPES[path.extname(file.name)];
    if (file.isFile() && type) assets.set('/assets/' + file.name, { type, file: path.join(assetDir, file.name) });
  }

  // Keep the site's origin, authentication and API for the test room. Only
  // the HTML and assets from this build come from the local package.
  const scheme = new URL(origin).protocol.slice(0, -1);
  const forward = request => session.fetch(request, { bypassCustomProtocolHandlers: true });
  session.protocol.handle(scheme, async request => {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== origin) return forward(request);

    const asset = assets.get(url.pathname);
    if (asset) {
      return new Response(await fs.promises.readFile(asset.file), {
        headers: { 'Content-Type': asset.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
      });
    }
    if (url.pathname !== '/' && url.pathname !== '/index.html') return forward(request);

    const remote = await forward(request);
    if (remote.status !== 200 || remote.redirected || !remote.headers.get('content-type')?.includes('text/html')) return remote;
    const headers = new Headers(remote.headers);
    for (const name of ['content-encoding', 'content-length', 'etag', 'last-modified']) headers.delete(name);
    headers.set('Cache-Control', 'no-store');
    await remote.body?.cancel().catch(() => {});
    return new Response(await fs.promises.readFile(index), { headers });
  });
}

module.exports = { loadTestFrontend };
