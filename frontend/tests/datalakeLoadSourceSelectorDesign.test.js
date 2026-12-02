import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const component = readFileSync(new URL('../src/DatalakeLoadOperationsPage.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8')
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectorText, body]) => ({
  selectors: selectorText.split(',').map(selector => selector.trim()),
  declarations: Object.fromEntries(body.split(';').flatMap(declaration => {
    const separator = declaration.indexOf(':')
    return separator < 0 ? [] : [[declaration.slice(0, separator).trim(), declaration.slice(separator + 1).trim()]]
  })),
}))
const hasRule = (selector, expected) => rules.some(rule => rule.selectors.includes(selector) && Object.entries(expected).every(([key, value]) => rule.declarations[key] === value))

test('Datalake source selector reuses metadata selector row geometry and selected treatment', () => {
  assert.ok(hasRule('.load-operations-layout .load-source-list>button', { display: 'grid', 'min-height': '46px', 'grid-template-columns': '20px minmax(0,1fr) auto', 'border-bottom': '1px solid #eef1f5' }))
  assert.ok(hasRule('.load-operations-layout .load-source-list>button:first-of-type', { 'grid-template-columns': 'minmax(0,1fr) auto' }))
  assert.ok(hasRule('.load-operations-layout .load-source-list>button.selected', { background: '#eef1ff', color: '#3f5fe5' }))
  assert.match(component, /className=\{`load-source-row \$\{sourceFilter === 'all' \? 'selected' : ''\}`\}/)
})

test('Datalake source selector matches metadata panel width, heading, and search insets', () => {
  assert.ok(hasRule('.load-operations-layout', { 'grid-template-columns': 'minmax(260px,325px) minmax(0,1fr)', gap: '18px' }))
  assert.ok(hasRule('.load-source-list', { padding: '16px 0' }))
  assert.ok(hasRule('.load-source-list h3', { padding: '0 16px', 'margin-bottom': '12px' }))
  assert.ok(hasRule('.load-source-list>.search', { margin: '0 16px 10px' }))
})
