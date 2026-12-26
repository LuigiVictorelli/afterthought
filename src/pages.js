import { $ } from './ui.js'

const sections = { choose: 'chooser', imports: 'imports' }
const hooks = {}
let current = 'drill'

export const page = () => current
export const onPage = (name, hook) => { hooks[name] = hook }

export function go(name) {
  const left = hooks[current]
  current = name
  left?.leave?.()
  document.body.classList.toggle('away', name !== 'drill')
  for (const [key, id] of Object.entries(sections)) $(id).hidden = key !== name
  $('openImports').setAttribute('aria-expanded', name === 'imports')
  if (name === 'choose') $('library').setAttribute('aria-current', 'page')
  else $('library').removeAttribute('aria-current')
  hooks[name]?.enter?.()
}
