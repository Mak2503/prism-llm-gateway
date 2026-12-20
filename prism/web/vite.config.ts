import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  base: '/dashboard/',
  plugins: [react()],
  server: {
    proxy: {
      '/dashboard/api': loadEnv(mode, '.', 'PRISM_').PRISM_DEV_API ?? 'http://127.0.0.1:3000',
    },
  },
}));
