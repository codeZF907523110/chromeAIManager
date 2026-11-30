/**
 * 内容脚本产物门禁：校验 dist 中的内容脚本是合法的"经典脚本"。
 *
 * 背景（真机事故，docs/perception-data-read.md §13）：Chrome 注入 content script
 * （manifest `content_scripts` 与 `chrome.scripting.executeScript` 皆然）一律按经典
 * 脚本求值，不支持 ESM 静态 import/export 与顶层 await；若打包器把共享模块拆成 chunk
 * 并生成 import 语句，注入会直接 SyntaxError、消息监听器注册不上，且求值错误不会回传
 * executeScript 调用方——构建绿、类型绿但扩展全灭。此脚本把该类回退挡在 build 阶段。
 *
 * 实现用 vm.Script 仅做语法编译（不执行任何代码），等价于 `node --check` 的经典脚本
 * 模式：含静态 import/export 或顶层 await 的产物会编译失败并令本脚本 exit 1。
 *
 * @throws 不抛出——校验失败通过非零退出码表达
 */
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// manifest.json content_scripts 引用的全部产物（新增内容脚本时在此登记）
const files = ['dist/content.js', 'dist/dialog-guard.js']

let failed = false
for (const rel of files) {
  const abs = resolve(root, rel)
  let code
  try {
    code = readFileSync(abs, 'utf-8')
  } catch {
    console.error(`[check-dist] 缺少内容脚本产物: ${rel}`)
    failed = true
    continue
  }
  try {
    // 仅编译（解析）不执行：经典脚本模式下 ESM 语法 / 顶层 await 会抛 SyntaxError
    new vm.Script(code, { filename: rel })
    console.log(`[check-dist] 经典脚本语法通过: ${rel}`)
  } catch (e) {
    console.error(
      `[check-dist] ${rel} 不是合法经典脚本（content script 注入会失败）:`,
      e instanceof Error ? e.message : e
    )
    failed = true
  }
}

process.exit(failed ? 1 : 0)
