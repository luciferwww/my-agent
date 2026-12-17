import { fileURLToPath, URL } from 'node:url';

import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

import { CLIENT_CONFIG_TOKEN } from './client-assets.js';
import { LOCAL_IMAGE_PREVIEW_PATH } from './websocket-constants.js';

const websocketTarget = 'http://127.0.0.1:8787';
const webSocketPath = '/ws';

export default defineConfig({
  base: './',
  root: fileURLToPath(new URL('./client', import.meta.url)),
  plugins: [
    vue(),
    {
      name: 'my-agent-client-dev-config',
      apply: 'serve',
      transformIndexHtml(html) {
        if (html.split(CLIENT_CONFIG_TOKEN).length - 1 !== 1) {
          throw new Error('WebSocket Client HTML must contain exactly one config token.');
        }
        return html.replace(
          CLIENT_CONFIG_TOKEN,
          JSON.stringify({ webSocketPath }),
        );
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      [webSocketPath]: { target: websocketTarget, ws: true },
      [LOCAL_IMAGE_PREVIEW_PATH]: { target: websocketTarget },
    },
  },
  build: {
    outDir: fileURLToPath(new URL('./client/dist', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
  },
});
