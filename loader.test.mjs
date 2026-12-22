// Checks the built file against the P1's own rules, read from p1-source so they cannot drift:
// the import rules in runtime-loader.ts and the patterns in plugin_validate_desktop.py.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const built = read('dist/herd-panel/plugin.js')
const source = '../p1-source/'
const skip = !existsSync(new URL(source, import.meta.url)) && 'p1-source is not here'

function loaderRules() {
  const loader = read(source + 'apps/desktop/src/contrib/runtime-loader.ts')
  const part = loader.slice(loader.indexOf('const importSpecifierRe'), loader.indexOf('export function unloadRuntimePlugin'))
  const runtime = read(source + 'apps/desktop/src/sdk/runtime.ts')
  const map = runtime.slice(runtime.indexOf('cached ??= {'), runtime.indexOf('return cached'))
  const allowed = [...map.matchAll(/^\s*'?([@\w/-]+)'?: shimUrl/gm)].map(match => match[1])
  const unsupported = new Function('sdkImportMap', stripTypeScriptTypes(part) + '\nreturn unsupportedImports')(
    () => Object.fromEntries(allowed.map(name => [name, 'blob:x'])))
  return { allowed, unsupported }
}

/** The Python regexes, translated: raw strings joined, no Python-only syntax is used in them. */
function validatorRules(table) {
  const python = read(source + 'hermes_cli/plugin_validate_desktop.py')
  const start = python.indexOf(table + ':')
  const body = python.slice(start, python.indexOf('\n)\n', start)).replace(/^\s*#.*$/gm, '')
  return body.split(/\n    \((?=")/).slice(1).map(entry => {
    const name = entry.match(/^"([^"]+)"/)[1]
    const pattern = [...entry.slice(entry.indexOf('re.compile(')).matchAll(/r"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]).join('')
    return [name, new RegExp(pattern, 'g')]
  })
}

const stripComments = text => text.replace(
  /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*.*?\*\/|(?<![:\w])\/\/[^\n]*/gs, (_, literal) => literal ?? '')

test('the loader accepts every import, and its rule does refuse others', { skip }, () => {
  const { allowed, unsupported } = loaderRules()
  assert.deepEqual(allowed, ['@hermes/plugin-sdk', 'react/jsx-dev-runtime', 'react/jsx-runtime', 'react'])
  assert.deepEqual(unsupported(built), [])
  assert.deepEqual(unsupported("import x from 'lodash'"), ['lodash'])
})

test('no forbidden pattern matches, and the patterns do catch what they are for', { skip }, () => {
  const rules = validatorRules('_FORBIDDEN')
  assert.equal(rules.length, 7)
  const hits = text => rules.filter(([, pattern]) => stripComments(text).match(pattern)).map(([name]) => name)
  assert.deepEqual(hits(built), [])
  assert.deepEqual(hits("eval('1')"), ['dynamic code evaluation'])
  assert.deepEqual(hits("import('https://x.test/a.js')"), ['dynamic import outside the SDK'])
  assert.deepEqual(hits('document.querySelector("[data-slot=x]")'), ['app DOM reach'])
})

test('the only review cue is the raw bridge the brief already accepts', { skip }, () => {
  const cues = validatorRules('_REVIEW').filter(([, pattern]) => stripComments(built).match(pattern)).map(([name]) => name)
  assert.deepEqual(cues, ['raw bridge window.hermesDesktop'])
})

test('every SDK member and React hook the plugin names exists in the P1 source', { skip }, () => {
  const index = read(source + 'apps/desktop/src/sdk/index.ts') + read(source + 'apps/desktop/src/sdk/areas.ts')
  for (const [, name] of built.matchAll(/\bsdk\.([A-Za-z_]\w*)/g)) assert.match(index, new RegExp('\\b' + name + '\\b'), name)
  for (const [, name] of built.matchAll(/\bsdk\.host\.([a-z]\w*)/g)) assert.match(index, new RegExp('^  (?:' + name + '\\b)', 'm'), name)
  for (const [, name] of built.matchAll(/\bstate\.([a-z]\w*)\??\.(?:get|subscribe)/g)) {
    assert.match(index, new RegExp('^    ' + name + ': readonlyAtom', 'm'), name)
  }
})

test('the build is current, and the self-test is off', () => {
  const logic = read('logic.mjs').replace(/^export /gm, '').trimEnd()
  assert.equal(built, read('plugin.mjs').replace('// Inline logic here', () => logic))
  assert.match(built, /const SELFTEST = \{ runId: '',/)
})
