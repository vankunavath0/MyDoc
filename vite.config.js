import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'





export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const apiTarget = (env.VITE_API_URL || 'https://mydoc-dkah.onrender.com')
    .replace(/\/+$/, '')

  return {
    plugins: [react()],
    server: {
      allowedHosts: ["mydoc-k6h0.onrender.com", "mydoc-frontend.onrender.com"],
      host: "0.0.0.0",
      proxy: {
        "/api/health": {
          target: apiTarget,
          changeOrigin: true,
          rewrite: () => "/health",
        },
        "/api": {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
  }
})

