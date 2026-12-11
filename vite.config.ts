import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2020',
    cssCodeSplit: true,
    reportCompressedSize: true,
    modulePreload: false,
  },
  server: { port: 5173 },
  preview: { port: 4173 },
});
