import { defineConfig } from 'vite'
import { resolve } from 'path'
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * MAIN world 页面守卫独立构建配置（document_start 注入：对话框拦截 + console 钩子，
 * 见 docs/browser-capability-p0p1.md §5）。
 *
 * 与 vite.content.config.ts 同理：经典脚本注入要求产物为自包含单文件 IIFE
 * （inlineDynamicImports 内联全部依赖），不参与主构建的多入口 chunk 拆分。
 *
 * 由 package.json 的 build 脚本在主构建与 content 构建之后串行调用。
 */
export default defineConfig({
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: false,
    rollupOptions: {
      input: { 'dialog-guard': resolve(__dirname, 'src/content/dialog-guard.ts') },
      output: {
        entryFileNames: '[name].js',
        format: 'iife',
        inlineDynamicImports: true,
      },
    },
  },
})
