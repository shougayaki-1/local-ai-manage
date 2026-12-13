import { defineConfig } from 'vite';

// Separate bundle, no fixture data, no dev-server action proxy.
export default defineConfig({
  root: 'web/v2/pilot',
  publicDir: '../public',
  build: { outDir: '../../../dist/pilot', emptyOutDir: true },
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
});
