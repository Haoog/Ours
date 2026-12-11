import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/@cloudbase/')) return 'cloudbase'
          if (/\/node_modules\/(?:react(?:-dom)?|scheduler)\//.test(id)) return 'react-vendor'
        },
      },
    },
  },
})
