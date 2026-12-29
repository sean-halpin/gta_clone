import { defineConfig } from 'vite';

export default defineConfig({
  optimizeDeps: {
    exclude: ['jolt-physics'],
  },
  server: {
    open: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
