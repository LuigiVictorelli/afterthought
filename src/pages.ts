import { $ } from './ui'

type Page = 'drill' | 'choose' | 'imports'
type Hook = { enter?: () => void; leave?: () => void }
const sections = { choose: 'chooser', imports: 'imports' }
const hooks: Partial<Record<Page, Hook>> = {}
let current: Page = 'drill'

export const page = () => current
export const onPage = (name: Page, hook: Hook) => { hooks[name] = hook }

export function go(name: Page) {
  const left = hooks[current]
  current = name
  left?.leave?.()
  document.body.classList.toggle('away', name !== 'drill')
  for (const [key, id] of Object.entries(sections)) $(id).hidden = key !== name
  $('openImports').setAttribute('aria-expanded', String(name === 'imports'))
  if (name === 'choose') $('library').setAttribute('aria-current', 'page')
  else $('library').removeAttribute('aria-current')
  hooks[name]?.enter?.()
}
