import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web/v2',
  build: { outDir: '../../dist/mock', emptyOutDir: true },
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
});
