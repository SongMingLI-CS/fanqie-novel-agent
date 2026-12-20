import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

const frontendDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, frontendDir, '')
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: { '@': path.resolve(frontendDir, 'src') },
    },
    server: {
      host: '127.0.0.1',
      port: 5190,
      strictPort: true,
      proxy: {
        '/api': env.VITE_API_TARGET || 'http://127.0.0.1:8787',
        '/healthz': env.VITE_API_TARGET || 'http://127.0.0.1:8787',
        '/readyz': env.VITE_API_TARGET || 'http://127.0.0.1:8787',
      },
    },
    build: {
      outDir: path.resolve(frontendDir, 'dist'),
      emptyOutDir: true,
      // Keep the shared React runtime stable across changes to the workbench.
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'react-runtime', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            ],
          },
        },
      },
    },
  }
})
