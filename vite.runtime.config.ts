import { defineConfig } from 'vite';

// Assets only: authenticated loopback preview serves this independently of the
// fixture app. In particular it never falls back to fixture data or a v1 server.
export default defineConfig({
  root: 'web/v2/runtime',
  publicDir: '../public',
  build: { outDir: '../../../dist/runtime', emptyOutDir: true },
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
});
