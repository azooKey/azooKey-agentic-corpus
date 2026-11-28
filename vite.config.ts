import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  plugins: [vue()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        home: fileURLToPath(new URL('./web/index.html', import.meta.url)),
        corrections: fileURLToPath(new URL('./web/corrections/index.html', import.meta.url)),
        publication: fileURLToPath(new URL('./web/publication/index.html', import.meta.url)),
        readingGuide: fileURLToPath(new URL('./web/reading-guide/index.html', import.meta.url)),
        participation: fileURLToPath(new URL('./web/participation/index.html', import.meta.url)),
      },
    },
  },
})
