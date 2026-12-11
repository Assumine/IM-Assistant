import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: resolve('src/renderer/demo'),
  publicDir: resolve('src/renderer/public'),
  base: './',
  resolve: { alias: { '@shared': resolve('src/shared') } },
  plugins: [react()],
  server: {
    port: 4175,
    proxy: {
      '/api': 'http://127.0.0.1:19422',
      '/health': 'http://127.0.0.1:19422',
    },
  },
  build: {
    // The public entry must boot on an iPhone still running iOS 14. Vite handles
    // syntax lowering; see src/renderer/demo/compat.ts for browser API polyfills.
    target: 'safari12',
    cssTarget: 'safari12',
    modulePreload: { polyfill: true },
    outDir: resolve('dist'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
})


