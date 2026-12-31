// Forced colors replace every fill and shadow, so whatever they show needs a second way to show it.
const decorations = ['--bg', '--panel', '--well', '--quiet', '--stripe', '--dim']
const fills = /^(background(-color|-image)?|box-shadow)$/
const edges = /^border(-(top|right|bottom|left))?$/
const visible = /^(border|outline|background|text-decoration)/
const states = /^\[(aria|data)-|^:(checked|disabled|enabled|has\(:checked\))/
// The pointer and the focus ring already show these.
const pointed = /^:(hover|focus-visible)$/

const listOf = node => node?.children ?? []
const inForcedColors = (node, source) => {
  for (let up = source.getParent(node); up; up = source.getParent(up)) {
    if (up.type === 'Atrule' && /forced-colors:\s*active/.test(source.getText(up.prelude ?? up))) return true
  }
  return false
}

// Each selector becomes its elements, outermost first, and each element its simple selectors. `:is()` splits into its choices.
function elementsOf(selector, source) {
  let found = [[{ parts: [] }]]
  for (const node of listOf(selector)) {
    if (node.type === 'Combinator') {
      const beside = /[+~]/.test(node.name)
      found = found.map(elements => [...elements.slice(0, -1), { ...elements.at(-1), beside }, { parts: [] }])
      continue
    }
    const choices = node.type === 'PseudoClassSelector' && node.name === 'is'
      ? listOf(node.children[0]).flatMap(choice => elementsOf(choice, source))
      : [[{ parts: [source.getText(node).replace(/^::?(?=(before|after)$)/, '::')] }]]
    found = found.flatMap(elements => choices.map(choice => [
      ...elements.slice(0, -1), ...choice.slice(0, -1), { parts: [...elements.at(-1).parts, ...choice.at(-1).parts] }
    ]))
  }
  return found
}

const nameOf = elements => elements.map(({ parts, beside }) => [...parts].sort().join('') + (beside ? ' ~' : '')).join(' ')

// `forced-color-adjust` is inherited, so it also covers what is inside the element.
function keepsColors(outer, inner) {
  const around = inner.filter(({ beside }) => !beside)
  let at = 0
  for (const { parts } of around) {
    if (at < outer.length && outer[at].parts.every(part => parts.includes(part))) at++
  }
  return at === outer.length
}

export default {
  meta: {
    type: 'problem',
    messages: {
      lost: '{{selector}} shows this with a fill or a shadow alone, which high contrast replaces. Give the same selector a border, an outline or system colors under `@media (forced-colors: active)` in src/style.css. If the fill only decorates, use {{decorations}}.'
    }
  },
  create({ sourceCode: source, report }) {
    const painted = []
    const answered = new Set()
    const kept = []

    // A decoration can have only these colors.
    function hasMeaning(node) {
      if (node.type === 'Function' && node.name === 'var') return !decorations.includes(node.children[0]?.name)
      if (['Hash', 'Identifier', 'Function'].includes(node.type)) {
        const text = source.getText(node)
        if (text !== 'transparent' && !source.lexer.match('<color>', text).error) return true
      }
      return listOf(node).some(hasMeaning)
    }

    return {
      Rule(rule) {
        if (rule.prelude.type !== 'SelectorList') return
        const selectors = listOf(rule.prelude).flatMap(selector => elementsOf(selector, source))
        const declarations = listOf(rule.block).filter(({ type }) => type === 'Declaration')
        const valueOf = declaration => source.getText(declaration.value).trim()
        const keeps = declarations.some(declaration => declaration.property === 'forced-color-adjust' && valueOf(declaration) === 'none')
        if (keeps) kept.push(...selectors)
        if (inForcedColors(rule, source)) {
          if (declarations.some(({ property }) => visible.test(property))) for (const elements of selectors) answered.add(nameOf(elements))
          return
        }
        const fill = declarations.find(({ property, value }) => fills.test(property) && listOf(value).length && hasMeaning(value))
        const plain = declarations.find(declaration => fills.test(declaration.property) && !/^(none|transparent)$/.test(valueOf(declaration)))
        const edged = declarations.some(declaration => edges.test(declaration.property) && !/^(0|none)\b/.test(valueOf(declaration)))
        for (const elements of selectors) {
          const parts = elements.flatMap(({ parts }) => parts)
          if (parts.some(part => pointed.test(part))) continue
          const state = parts.some(part => states.test(part))
          const shown = state ? plain : !edged && fill
          if (shown) painted.push({ elements, shown })
        }
      },
      'StyleSheet:exit'() {
        for (const { elements, shown } of painted) {
          if (answered.has(nameOf(elements)) || kept.some(outer => keepsColors(outer, elements))) continue
          const selector = elements.map(({ parts, beside }) => parts.join('') + (beside ? ' ~' : '')).join(' ')
          report({ loc: shown.loc, messageId: 'lost', data: { selector, decorations: decorations.join(', ') } })
        }
      }
    }
  }
}
