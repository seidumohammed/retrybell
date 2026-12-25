import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    // Our safety headers refuse files that are written into the page itself.
    assetsInlineLimit: 0,
  },
  server: {
    port: 5700,
    strictPort: true,
    proxy: { '/v1': 'http://127.0.0.1:8110' },
  },
});
