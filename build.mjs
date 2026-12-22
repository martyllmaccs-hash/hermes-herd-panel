import { mkdir, readFile, writeFile } from 'node:fs/promises'

const here = path => new URL(path, import.meta.url)
const [logic, renderer] = await Promise.all(
  ['logic.mjs', 'plugin.mjs'].map(path => readFile(here(path), 'utf8'))
)
const marker = '// Inline logic here'
if (!renderer.includes(marker)) throw new Error('Missing inline logic marker')

await mkdir(here('dist/herd-panel/'), { recursive: true })
await writeFile(
  here('dist/herd-panel/plugin.js'),
  renderer.replace(marker, () => logic.replace(/^export /gm, '').trimEnd())
)
console.log('Built dist/herd-panel/plugin.js')
