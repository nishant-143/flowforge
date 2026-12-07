import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * In development the browser talks ONLY to Vite (localhost:5173). Vite forwards /api to the API server.
 * So, to the browser, the SPA and the API are the SAME ORIGIN:
 *   - no CORS preflights,
 *   - the SameSite=Strict, path=/api/auth refresh cookie just works,
 * which mirrors production, where one reverse proxy (nginx / a load balancer) serves both.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://localhost:4000', changeOrigin: false } },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
