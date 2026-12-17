import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8443',
        changeOrigin: true,
        ws: true,
      },
      '/mcp': {
        target: 'http://127.0.0.1:8443',
        changeOrigin: true,
      },
      '/git': {
        target: 'http://127.0.0.1:8443',
        changeOrigin: true,
      },
      '/ws/yjs': {
        target: 'ws://127.0.0.1:8443',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          // Keep katex dynamically split via import('katex') in markdownLivePreview.ts
          if (id.includes('/node_modules/katex/')) return undefined;
          if (id.includes('/node_modules/@xterm/')) return 'vendor-xterm';
          if (id.includes('/node_modules/pdfjs-dist/')) return 'vendor-pdfjs';
          if (
            id.includes('/node_modules/@codemirror/') ||
            id.includes('/node_modules/codemirror/') ||
            id.includes('/node_modules/@lezer/') ||
            id.includes('/node_modules/y-codemirror.next/')
          ) {
            return 'vendor-codemirror';
          }
          if (
            id.includes('/node_modules/yjs/') ||
            id.includes('/node_modules/y-indexeddb/') ||
            id.includes('/node_modules/@hocuspocus/') ||
            id.includes('/node_modules/lib0/') ||
            id.includes('/node_modules/y-protocols/')
          ) {
            return 'vendor-yjs';
          }
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/') ||
            id.includes('/node_modules/@tanstack/') ||
            id.includes('/node_modules/zustand/')
          ) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
});
