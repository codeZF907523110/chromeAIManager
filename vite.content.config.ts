import { defineConfig } from 'vite'
import { resolve } from 'path'
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * Content Script 独立构建配置。
 *
 * Chrome 注入 content script（manifest `content_scripts` 与 `chrome.scripting.executeScript`
 * 皆然）一律按**经典脚本**求值，不支持 ESM 静态 import——若与其它入口共享模块，单一多入口
 * 构建会把共享代码拆成 chunk 并生成 import 语句，注入即 SyntaxError、消息监听器注册不上
 * （真机事故，docs/perception-data-read.md §13）。故单入口构建为单文件 IIFE：
 * inlineDynamicImports 强制内联全部依赖，产物永远自包含。
 *
 * 由 package.json 的 build 脚本在主构建（vite.config.ts）之后串行调用。
 */
export default defineConfig({
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: false,
    rollupOptions: {
      input: { content: resolve(__dirname, 'src/content/index.ts') },
      output: {
        entryFileNames: '[name].js',
        format: 'iife',
        inlineDynamicImports: true,
      },
    },
  },
})
