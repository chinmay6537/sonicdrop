import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const here = fileURLToPath(new URL('.', import.meta.url));

/**
 * Emits sw.js listing every built file, so the first visit caches the whole
 * app and it then works with no network (the point of a sound-only link).
 */
function offline(): Plugin {
  return {
    name: 'sonicdrop-offline',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const files = ['/', ...Object.keys(bundle).map((f) => '/' + f), '/manifest.webmanifest', '/icon.svg', '/icon-180.png', '/icon-192.png', '/icon-512.png'];
      const version = Date.now().toString(36);
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `// Generated at build time.
const CACHE = 'sonicdrop-${version}';
const FILES = ${JSON.stringify(files)};
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (req.mode === 'navigate') {
    // Fresh page when online, cached page when offline.
    e.respondWith(fetch(req).catch(() => caches.match('/')));
    return;
  }
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
`,
      });
    },
  };
}

export default defineConfig({
  root: 'web',
  plugins: [offline()],
  server: { port: 5178, strictPort: true },
  build: { outDir: '../dist', emptyOutDir: true },
  // The page lives in web/, the tests in test/.
  test: { root: here },
});
