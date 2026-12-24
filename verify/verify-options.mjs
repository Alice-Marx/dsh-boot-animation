// Behavioural verification of the three interaction switches — `sound`,
// `clickToEnter`, `showHint` — plus the sound button's label state and the client
// bundle's freshness.
//
// The other two suites stop at the Host half: they prove the schema and the
// injected row carry the values. That is necessary and not sufficient, because
// the values then have to MEAN something inside `src/boot-screen.js`, which is a
// script text evaluated in a browser and cannot be imported by a test. A grep
// for `cfg.sound` would pass on a file that greps it and then ignores it.
//
// So this suite runs the real screen against a minimal DOM: enough of an element,
// document and media element for the overlay to mount, pick a clip, start it, and
// answer a pointer press. Timers are captured and never fired, which is what makes
// it deterministic — every assertion below is about state the screen reaches
// synchronously or in a microtask, and none of it depends on wall time.
//
// Run from the package root:  node verify/verify-options.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const SCREEN = readFileSync(join(root, 'src', 'boot-screen.js'), 'utf8')
const CLIENT = readFileSync(join(root, 'src', 'client.js'), 'utf8')
const BUNDLE = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
// The screen's own comments quote the bugs they explain — including a broken CSS
// selector and the old per-click label writes — so the static checks run against
// the code with comments stripped, which is what the browser sees.
const screenCode = SCREEN.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

let failures = 0
let checks = 0
function check(label, condition, detail) {
  checks++
  console.log((condition ? '  ok   ' : '  FAIL ') + label
    + (detail === undefined || detail === '' ? '' : '   [' + detail + ']'))
  if (!condition) failures++
}
function equal(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(label, a === e, a === e ? a : 'actual ' + a + ' != expected ' + e)
}

// ---------------------------------------------------------------------------
// The DOM the screen needs, and nothing more.
//
// `document.querySelector` finds nothing for the kernel's selectors
// (`[data-dsh-boot]`), which is the documented degraded path: the progress and
// failure observers bail out and the screen still mounts.
// ---------------------------------------------------------------------------

function matches(element, selector) {
  if (selector.startsWith('.')) return element.className.split(/\s+/).includes(selector.slice(1))
  if (selector.startsWith('[')) return element.attrs[selector.slice(1, -1)] !== undefined
  return element.tagName === selector.toUpperCase()
}

function find(element, selector) {
  if (element === null || element === undefined) return null
  if (element.matches(selector)) return element
  for (const child of element.children) {
    const hit = find(child, selector)
    if (hit !== null) return hit
  }
  return null
}

class Element {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.parentNode = null
    this.attrs = {}
    this.listeners = {}
    this.style = {}
    this.className = ''
    this.textContent = ''
    // Media element state the screen reads.
    this.muted = false
    this.readyState = 0
    this.currentTime = 0
    this.duration = 8
    this.paused = true
    this.ended = false
    this.loop = false
    this.playsInline = false
    this.preload = ''
    this.src = ''
    this.error = null
    /** Every play() this element was asked for, by the `muted` it was asked with. */
    this.playCalls = []
    /**
     * The document's autoplay state, shared by every element it creates: the
     * browser's rule plus whether the page has seen a user gesture yet. See play().
     */
    this.activation = { policy: 'allow', gesture: false }
  }

  setAttribute(name, value) { this.attrs[name] = String(value) }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null }
  removeAttribute(name) { delete this.attrs[name]; if (name === 'src') this.src = '' }
  load() { this.loadCalls = (this.loadCalls ?? 0) + 1 }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node }
  replaceChild(next, old) {
    const index = this.children.indexOf(old)
    if (index >= 0) this.children[index] = next
    next.parentNode = this
    old.parentNode = null
    return old
  }
  removeChild(node) {
    const index = this.children.indexOf(node)
    if (index >= 0) this.children.splice(index, 1)
    node.parentNode = null
    return node
  }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler) }
  removeEventListener() {}
  dispatch(type, event) {
    // A pointer press is the user gesture Chromium records before it runs any
    // handler, which is exactly why the screen's retry can succeed where the
    // unattended unmuted attempt could not.
    if (type === 'pointerdown') this.activation.gesture = true
    for (const handler of this.listeners[type] ?? []) handler(event ?? {})
  }
  matches(selector) { return matches(this, selector) }
  closest(selector) {
    let node = this
    while (node !== null && node !== undefined) {
      if (node.matches(selector)) return node
      node = node.parentNode
    }
    return null
  }
  querySelector(selector) { return find(this, selector) }
  getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 } }
  play() {
    this.playCalls.push(this.muted)
    // 'refuse-unmuted' is Chromium on an origin it has not seen a gesture from:
    // the unattended unmuted attempt is refused, and the press that follows is the
    // activation that lets the very same call through. 'refuse-always' is the
    // stubborn policy that keeps saying no — the only way to reach the refusal
    // note on the button.
    const { policy, gesture } = this.activation
    const refused = this.muted === false
      && (policy === 'refuse-always' || (policy === 'refuse-unmuted' && !gesture))
    if (refused) {
      return Promise.reject(Object.assign(new Error('play() failed'), { name: 'NotAllowedError' }))
    }
    this.paused = false
    return Promise.resolve()
  }
  pause() { this.paused = true }
  requestVideoFrameCallback(handler) { this.frameHandler = handler }
}

function makeDocument(playPolicy) {
  // One activation record per document: the gesture the page has seen belongs to
  // the page, not to the element that happened to be pressed.
  const activation = { policy: playPolicy ?? 'allow', gesture: false }
  const make = (tag) => {
    const element = new Element(tag)
    element.activation = activation
    return element
  }
  const doc = {
    head: make('head'),
    body: make('body'),
    documentElement: make('html'),
    createElement: (tag) => make(tag),
    querySelector: (selector) => find(doc.body, selector),
    getElementById: () => null,
    addEventListener: () => {},
  }
  return doc
}

/**
 * Mount one instance of the screen with a given config.
 *
 * `playPolicy` models the browser: 'refuse-unmuted' is Chromium on an origin
 * without media engagement, which is the case the two-step press exists for.
 */
function mount(cfg, options = {}) {
  const doc = makeDocument(options.playPolicy)
  const timers = []
  const sandbox = {
    __DSH_BOOT_ANIM_CFG__: { manifest: '/clips.json', holdMs: 15000, ...cfg },
    document: doc,
    location: { search: options.search ?? '' },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    fetch: () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        clips: options.clips || [{ name: 'clip.mp4', src: '/clip/clip.mp4', enabled: true }],
      }),
    }),
    // Captured, never fired: the hold window, the tail loop, the fade and the
    // skip-advance watchdog are all wall-clock behaviour, and the assertions here
    // are about decisions the screen makes before any of them could run.
    setTimeout: (handler, ms) => { timers.push({ handler, ms }); return timers.length },
    clearTimeout: () => {},
    setInterval: (handler, ms) => { timers.push({ handler, ms }); return timers.length },
    clearInterval: () => {},
    addEventListener: () => {},
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(SCREEN, sandbox, { filename: 'boot-screen.js' })
  return { sandbox, doc, timers }
}

/** Let the manifest fetch, the clip pick and the play() chain settle. */
async function settle() {
  for (let turn = 0; turn < 40; turn++) await Promise.resolve()
}

const video = (bundle) => find(bundle.doc.body, 'video')
const overlay = (bundle) => bundle.sandbox.__DSH_BOOT_ANIM__
const state = (bundle) => overlay(bundle).el.getAttribute('data-state')
const press = (bundle) => video(bundle).parentNode.dispatch('pointerdown', { target: overlay(bundle).el })

// ---------------------------------------------------------------------------
console.log('\n[1] defaults: sound on, two-step press, hint shown')
// ---------------------------------------------------------------------------
const base = mount({ sound: true, clickToEnter: false, showHint: true },
  { playPolicy: 'refuse-unmuted' })
await settle()
equal('the overlay mounted', base.doc.body.children.length, 1)
equal('hint is drawn by default', overlay(base).el.getAttribute('data-hint'), '1')
check('the sound control is built when sound is on', find(base.doc.body, '.dshba-sound') !== null)
equal('the unmuted attempt is refused, so the muted fallback starts it',
  video(base).playCalls, [false, true])
equal('...and the refusal is recorded for the hint', overlay(base).audioBlocked, 'refused')
press(base)
check('the first press unlocks audio instead of entering', state(base) !== 'leaving',
  'state=' + String(state(base)))
equal('...and the hint now promises the entry', find(base.doc.body, '.dshba-hint').textContent,
  '播完自动进入 · 点一下提前进')
equal('audio is not reported as blocked any more', overlay(base).audioBlocked, null)
press(base)
equal('the second press enters', state(base), 'leaving')

// ---------------------------------------------------------------------------
console.log('\n[2] sound off: no audio path at all')
// ---------------------------------------------------------------------------
const silent = mount({ sound: false })
await settle()
equal('no sound control is built', find(silent.doc.body, '.dshba-sound'), null)
equal('the clip is started muted and never unmuted', video(silent).playCalls, [true])
check('the element is muted', video(silent).muted === true, 'muted=' + String(video(silent).muted))
equal('the silent reason is recorded for the diagnostics line',
  overlay(silent).audioBlocked, 'disabled')
equal('the hint does not advertise an unlock', find(silent.doc.body, '.dshba-hint').textContent,
  '播完自动进入 · 点一下提前进')
press(silent)
equal('one press is enough to enter', state(silent), 'leaving')

// `click` mode is the only mode where the clip loops, and the sound-off hint
// there must not mention sound either.
const silentClick = mount({ sound: false, enterMode: 'click' })
await settle()
equal('click mode with sound off says exactly what a press does',
  find(silentClick.doc.body, '.dshba-hint').textContent, '点击进入')

// ---------------------------------------------------------------------------
console.log('\n[3] clickToEnter: the first press is the entry')
// ---------------------------------------------------------------------------
const direct = mount({ sound: true, clickToEnter: true }, { playPolicy: 'refuse-unmuted' })
await settle()
equal('the play attempts are unchanged (an unmuted try, then the muted fallback)',
  video(direct).playCalls, [false, true])
equal('the hint promises a direct entry', find(direct.doc.body, '.dshba-hint').textContent,
  '点一下直接进入')
press(direct)
equal('one press enters', state(direct), 'leaving')
equal('...without spending a play() on the audio retry', video(direct).playCalls, [false, true])

// ---------------------------------------------------------------------------
console.log('\n[4] the sound button describes the clip, not the last click')
// ---------------------------------------------------------------------------
// The reported bug: nothing refuses the unmuted start on a desktop build, so the
// clip plays with sound while the button still shows the muted glyph it was born
// with. The glyph has to come out of the audio state at every transition, because
// the two attempts that make a clip audible are not clicks on this button.
const audible = mount({ sound: true }, { playPolicy: 'allow' })
await settle()
const audibleButton = find(audible.doc.body, '.dshba-sound')
const clickButton = (button) => button.dispatch('click', { preventDefault: () => {}, stopPropagation: () => {} })
const WORDS = /[\u4e00-\u9fa5]/
equal('a clip the policy allows starts with sound', video(audible).playCalls, [false])
equal('...and the button shows the unmuted glyph, not the muted one it was born with',
  audibleButton.textContent, '🔊')
check('...with no wording on its face at all', WORDS.test(audibleButton.textContent) === false,
  'text=' + audibleButton.textContent)
equal('...and the words moved to the tooltip', audibleButton.title, '点一下关闭声音')
equal('...behind a stable accessible name', audibleButton.getAttribute('aria-label'), '影片声音')
equal('...and reports itself pressed', audibleButton.getAttribute('aria-pressed'), 'true')
clickButton(audibleButton)
equal('clicking the button mutes the clip', video(audible).muted, true)
equal('...and the glyph goes back to the muted one', audibleButton.textContent, '🔇')
equal('...with the tooltip now offering the sound', audibleButton.title, '点一下打开声音')
equal('...and stops reporting itself pressed', audibleButton.getAttribute('aria-pressed'), 'false')
clickButton(audibleButton)
equal('clicking it again unmutes the clip', video(audible).muted, false)
equal('...and the glyph follows', audibleButton.textContent, '🔊')

// The two-step case: a refused unmuted start leaves the clip silent and the button
// offering the sound, and the press that unlocks it is not a click on the button —
// so the glyph has to be written by the retry as well.
const unlock = mount({ sound: true }, { playPolicy: 'refuse-unmuted' })
await settle()
const unlockButton = find(unlock.doc.body, '.dshba-sound')
equal('a refused unmuted start falls back to a muted clip', video(unlock).playCalls, [false, true])
equal('...and the button offers the sound', unlockButton.textContent, '🔇')
press(unlock)
await settle()
equal('the press reaches the unmuted retry', video(unlock).playCalls, [false, true, false])
equal('...and the button follows the clip, not the click', unlockButton.textContent, '🔊')
equal('...with the reason cleared', overlay(unlock).audioBlocked, null)

// A policy that refuses even behind the gesture: the button must go back to saying
// the clip is silent rather than keep the optimistic glyph the press wrote.
const stubborn = mount({ sound: true }, { playPolicy: 'refuse-always' })
await settle()
const stubbornButton = find(stubborn.doc.body, '.dshba-sound')
press(stubborn)
await settle()
equal('a retry that is refused anyway leaves the clip silent',
  video(stubborn).playCalls, [false, true, false])
equal('...the element goes back to muted', video(stubborn).muted, true)
equal('...and the button shows the silent glyph again', stubbornButton.textContent, '🔇')
equal('...with the refusal spelled out in the tooltip instead',
  stubbornButton.title, '浏览器拒绝了声音，点一下重试')
equal('...with the reason recorded for the diagnostics line',
  overlay(stubborn).audioBlocked, 'refused')

// The glyph has exactly two writers — the initial state and renderSound — which is
// what keeps a click handler from inventing a state of its own.
const labelWrites = screenCode.match(/(?:parts\.)?sound\.textContent\s*=/g) ?? []
equal('the sound glyph is written from one place', labelWrites.length, 2)

// ---------------------------------------------------------------------------
console.log('\n[5] showHint off: only the sentence goes')
// ---------------------------------------------------------------------------
const noHint = mount({ showHint: false })
await settle()
equal('the hint switch is on the overlay', overlay(noHint).el.getAttribute('data-hint'), '0')
check('the hint element still exists for the state machine to write to',
  find(noHint.doc.body, '.dshba-hint') !== null)
equal('the title is untouched',
  find(noHint.doc.body, '.dshba-title').textContent, 'DeepSeek Harness')
check('the progress bar is untouched', find(noHint.doc.body, '.dshba-bar') !== null)
check('the stylesheet carries the rule that hides it',
  SCREEN.includes('.dshba[data-hint="0"] .dshba-hint{display:none}'))
// `[data-hint=0]` and `[data-attention=1]` look fine and are invalid CSS: an
// unquoted value must be an identifier, and one starting with a digit is not.
// Chrome drops the entire rule without a word, which is why this is asserted
// rather than trusted to review.
const unquotedNumeric = /\[[A-Za-z-]+=\d[^\]]*\]/
check('no attribute selector leaves a numeric value unquoted',
  unquotedNumeric.test(screenCode) === false,
  (screenCode.match(unquotedNumeric) ?? ['none'])[0])

// ---------------------------------------------------------------------------
console.log('\n[6] the card edits exactly these three fields')
const customBoot = mount({ sound: false }, { clips: [{ name: 'custom/test.mp4', src: '/private/test.mp4?v=1', enabled: true }] })
await settle()
equal('custom clip identity reaches the actual boot player', video(customBoot).src, '/private/test.mp4?v=1')
equal('custom boot obeys the sound switch', video(customBoot).muted, true)
// ---------------------------------------------------------------------------
const cardCode = CLIENT.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
for (const field of ['sound', 'clickToEnter', 'showHint']) {
  check('the card writes "' + field + '"', cardCode.includes("'" + field + "'"))
}
check('the card offers the three switches', cardCode.includes('const BEHAVIOUR = ['))
check('the card defaults match the Host defaults (absent means on/default)',
  cardCode.includes("stored.sound !== false")
  && cardCode.includes("stored.clickToEnter === true")
  && cardCode.includes("stored.showHint !== false"))

// ---------------------------------------------------------------------------
console.log('\n[7] the settings card renders the three switches and writes them')
// ---------------------------------------------------------------------------
// The card is React, and this package ships no React. But the card must be
// reachable exactly the way the shell reaches it: evaluate `lib/client.js` in a
// stub `window.__ModuleLoader__`, call the captured factory with a stub
// `require('react')`, then call the `apply` it exports. Anything less would test
// the source rather than the artifact the browser actually loads.
//
// The React stub is the minimum the card's hook order needs. It is deliberately
// strict about that order: `useState`/`useCallback`/`useEffect`/
// `useSyncExternalStore` each take the next slot from one cursor, so a card that
// starts calling hooks conditionally corrupts its own state here rather than
// silently in the settings page.
function mountCard(snapshot, options = {}) {
  const states = []
  let cursor = 0
  let tree = null
  const writes = []
  const React = {
    createElement: (type, props, ...children) => ({
      type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined),
    }),
    useState: (initial) => {
      const index = cursor++
      if (states.length <= index) states[index] = index === 1 && options.pool !== undefined
        ? options.pool : (typeof initial === 'function' ? initial() : initial)
      return [states[index], (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
        draw()
      }]
    },
    useRef: (initial) => {
      const index = cursor++
      if (states.length <= index) states[index] = { current: initial }
      return states[index]
    },
    useCallback: (fn) => { cursor++; return fn },
    useEffect: () => { cursor++ },
    useSyncExternalStore: (subscribe, getSnapshot) => { cursor++; return getSnapshot() },
  }
  const doc = options.document ?? makeDocument()
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    mutate: (ops, revision) => {
      writes.push({ ops, revision })
      if (options.rejectWrite) return false
      snapshot = { ...snapshot, value: { ...snapshot.value } }
      for (const op of ops) snapshot.value[op.path[0]] = op.value
      draw()
      return true
    },
  }
  let load = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (definition) => { load = definition } } },
    document: doc,
    location: { search: '' },
    fetch: options.fetch,
    confirm: options.confirm || (() => true),
    __DSH_BOOT_ANIM__: options.overlay,
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(BUNDLE, sandbox, { filename: 'lib/client.js' })
  const registered = []
  // Every registration's own options, in order: which slot, and the id or key
  // the page looks it up with. The card's reachability is exactly this list.
  const entries = []
  const scopeStub = { subscribe: () => () => {}, getSnapshot: () => ({}), mutate: () => true }
  const services = {
    slots: {
      // A slot this build does not declare never runs its callback, which is the
      // whole reason the card can name three slots and register into whichever
      // ones exist. `options.slots` narrows the declaration set for the legacy
      // build's case.
      inject: (key, register) => {
        if (options.slots !== undefined && !options.slots.includes(key)) return () => {}
        return register()
      },
      register: (entry, component) => { entries.push({ entry, component }); registered.push(component); return () => {} },
    },
    locale: { register: () => {}, bind: () => (key) => key },
    configForms: {
      get: () => scopeStub,
      whileServed: (namespaces, callback) => { callback(); return () => {} },
    },
  }
  const moduleExports = load.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  const ctx = { inject: (deps, callback) => callback({ get: (name) => services[name], effect: (fn) => fn() }) }
  moduleExports.apply(ctx)

  const draw = () => {
    cursor = 0
    const component = registered[0]
    // The list entry of an older build is registered one microtask after the
    // page's declarations; until then there is nothing to draw.
    if (component === undefined) return tree
    tree = component({ view: 'page', runtime: React, form })
    return tree
  }
  draw()

  const nodes = []
  const collect = (node) => {
    if (node === null || typeof node !== 'object') return
    nodes.push(node)
    for (const child of node.children ?? []) collect(child)
  }
  const textOf = (node) => (typeof node === 'string'
    ? node
    : (node.children ?? []).map(textOf).join(''))
  const click = (node) => { node.props.onClick() }
  /** Re-read the tree after a state update — the elements are new objects. */
  const refresh = () => { nodes.length = 0; collect(tree); return nodes }

  refresh()
  return {
    React, writes, doc, textOf, click, draw, refresh, entries, scopeStub,
    get nodes() { return nodes },
    get tree() { return tree },
  }
}

const card = mountCard({
  status: 'available', revision: 7, writable: true,
  value: { enabled: true, fadeMs: 2000, enterMode: 'tail', disabledClips: [], sound: false, clickToEnter: true, showHint: false },
})
const header = card.nodes.find((node) => node.type === 'button' && node.props.className === 'dshba-head')
check('the card renders a header that can be expanded', header !== undefined)
card.click(header)
card.refresh()
const inputs = card.nodes.filter((node) => node.type === 'input')

/** The switch whose label text is exactly `label`. */
function switchFor(label) {
  const input = inputs.find((node) => {
    const labelNode = card.nodes.find((candidate) => candidate.type === 'label'
      && (candidate.children ?? []).includes(node))
    return labelNode !== undefined && card.textOf(labelNode) === label
  })
  return input
}

for (const [label, field, initial] of [
  ['播放影片声音', 'sound', false],
  ['点鼠标直接进入', 'clickToEnter', true],
  ['显示底部提示文字', 'showHint', false],
]) {
  const input = switchFor(label)
  check('the card offers the switch "' + label + '"', input !== undefined)
  if (input === undefined) continue
  equal('...reflecting the stored value', input.props.checked, initial)
  input.props.onChange({ target: { checked: !initial } })
  const last = card.writes[card.writes.length - 1]
  equal('...and writes the field on change', last?.ops, [{ op: 'set', path: [field], value: !initial }])
}

// The switch defaults must survive a settings document written before these
// fields existed: absent means the documented default, not `undefined`.
const legacy = mountCard({ status: 'available', revision: 1, writable: true, value: { enabled: true, fadeMs: 2000 } })
legacy.click(legacy.nodes.find((node) => node.type === 'button' && node.props.className === 'dshba-head'))
legacy.refresh()
const legacyInputs = legacy.nodes.filter((node) => node.type === 'input' && node.props.type === 'checkbox')
equal('an old settings document renders the three switches at their defaults',
  legacyInputs.slice(1).map((node) => node.props.checked), [true, false, true])

// Exercise the rendered controls and transport together, including rejected saves.
console.log('\n[8] custom import, fixed selection, preview and removal')
const bundled = { name: 'bundled.mp4', src: '/builtin', bytes: 40 }
const imported = { name: 'custom/00000000-0000-0000-0000-000000000000_my intro.mp4', displayName: 'my intro.mp4', custom: true, src: '/custom', bytes: 24 }
const settings = { status: 'available', revision: 1, writable: true,
  value: { enabled: true, disabledClips: [], fadeMs: 4000, enterMode: 'click', sound: false, clickToEnter: true, showHint: false } }
const json = (value, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(value) })
let rows = [bundled]
const requests = [], previews = []
const importerOptions = {
  pool: rows,
  overlay: { preview: options => { previews.push(options); return true } },
  fetch: (url, options = {}) => {
    requests.push({ url, ...options })
    if (options.method === 'POST') { rows = [bundled, imported]; return json({ ok: true, clip: imported }) }
    if (options.method === 'DELETE') { rows = [bundled]; return json({ ok: true }) }
    return json({ clips: rows })
  },
}
const importer = mountCard(settings, importerOptions)
const expand = card => { card.click(card.nodes.find(node => node.props.className === 'dshba-head')); card.refresh() }
const button = (card, label) => card.refresh().find(node => node.type === 'button' && card.textOf(node) === label)
const fileInput = card => card.refresh().find(node => node.type === 'input' && node.props.type === 'file')
const checkedClips = card => card.refresh().filter(node => node.type === 'input' && node.props.type === 'checkbox')
  .slice(4).map(node => node.props.checked)
expand(importer)
check('import control is visible only in the expanded card', fileInput(importer) !== undefined)
const chosenFile = { name: 'my intro.mp4', size: 24, type: 'video/mp4' }
const event = { target: { files: [chosenFile], value: 'selected' } }
await fileInput(importer).props.onChange(event)
await settle()
equal('raw selected file is sent in one authenticated POST',
  [requests[0].url, requests[0].method, requests[0].credentials, requests[0].body === chosenFile],
  ['/plugins/dsh-boot-animation/upload?name=my%20intro.mp4', 'POST', 'same-origin', true])
equal('file input resets for selecting the same file again', event.target.value, '')
equal('import automatically enables only the new clip', importer.writes.at(-1).ops,
  [{ op: 'set', path: ['disabledClips'], value: [bundled.name] }])
equal('the selected checkbox reflects saved settings', checkedClips(importer), [false, true])
check('import success is shown after selection save', importer.textOf(importer.tree).includes('视频已导入并设为开屏'))
check('custom row displays its original filename', importer.textOf(importer.tree).includes('my intro.mp4'))
const customRow = importer.nodes.find(node => node.props.className === 'dshba-clip' && importer.textOf(node).includes('my intro.mp4'))
const previewButton = customRow.children.find(node => node?.type === 'button' && importer.textOf(node) === '预览')
importer.click(previewButton)
equal('custom preview receives current playback effects',
  [previews[0].name, previews[0].fadeMs, previews[0].enterMode, previews[0].sound, previews[0].clickToEnter, previews[0].showHint],
  [imported.name, 4000, 'click', false, true, false])
previews[0].onDone()
await button(importer, '设为开屏').props.onClick()
equal('fixed selection disables every other current clip', importer.writes.at(-1).ops,
  [{ op: 'set', path: ['disabledClips'], value: [imported.name] }])
check('only custom clips have removal controls', importer.refresh().filter(node => node.type === 'button' && importer.textOf(node) === '移除').length === 1)
await button(importer, '移除').props.onClick()
check('custom removal uses its encoded stored identity', requests.some(req => req.method === 'DELETE'
  && req.url.endsWith(encodeURIComponent(imported.name.slice(7)))))
check('removed clip disappears from rendered rows', !importer.textOf(importer.tree).includes('my intro.mp4'))

const failed = mountCard(settings, { pool: [bundled], rejectWrite: true,
  fetch: (url, options = {}) => options.method === 'POST' ? json({ ok: true, clip: imported }) : json({ clips: [bundled, imported] }) })
expand(failed)
await fileInput(failed).props.onChange({ target: { files: [chosenFile], value: 'selected' } })
check('a rejected settings save never claims video was selected', !failed.textOf(failed.tree).includes('视频已导入并设为开屏')
  && failed.textOf(failed.tree).includes('选择设置未保存'))

let invalidRequests = 0
const invalid = mountCard(settings, { pool: [bundled], fetch: () => { invalidRequests++; throw new Error('must not send') } })
expand(invalid)
await fileInput(invalid).props.onChange({ target: { files: [{ name: 'bad.txt', size: 12 }], value: 'selected' } })
await fileInput(invalid).props.onChange({ target: { files: [{ name: 'large.mp4', size: 256 * 1024 * 1024 + 1 }], value: 'selected' } })
equal('invalid or oversized file is rejected before upload', invalidRequests, 0)

const stale = mountCard({ ...settings, value: { ...settings.value, disabledClips: ['missing.mp4'] } }, { pool: [bundled, imported] })
expand(stale)
const staleClipInputs = stale.nodes.filter(node => node.type === 'input' && node.props.type === 'checkbox').slice(4)
staleClipInputs[0].props.onChange({ target: { checked: false } })
equal('old removed names do not block pool selection', stale.writes.at(-1).ops,
  [{ op: 'set', path: ['disabledClips'], value: ['missing.mp4', bundled.name] }])

const canceled = mountCard(settings, { pool: [bundled, imported], confirm: () => false,
  fetch: () => { throw new Error('canceled removal must not send') } })
expand(canceled)
await button(canceled, '移除').props.onClick()
equal('canceling removal does not change settings', canceled.writes.length, 0)

// The slot contract. 0.2.2-rc.1 repurposed `plugins.item` for the kernel's own
// feature group and moved a third-party bundle's configuration to two keyed
// slots the package page renders. A card that only registers the old slot still
// shows up — in the WRONG section — while the plugin's own page, which is where
// anyone opens the plugin to configure it, shows nothing at all. These checks
// are that sentence turned into assertions.
console.log('\n[9] the card reaches the page the running build renders it on')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const pkgName = pkg.name
const rowKey = pkgName + '#boot-animation'

const modern = mountCard(settings)
// The list entry is decided one microtask after the page's declarations land,
// so the assertions read the ledger the way the page would: after that turn.
await Promise.resolve()
await Promise.resolve()
const byName = (card, name) => card.entries.filter((entry) => entry.entry.name === name)

const bundleSection = byName(modern, 'plugins.bundle.config')
check('the bundle section is registered once', bundleSection.length === 1, String(bundleSection.length))
equal('...keyed by the package name the page looks it up with',
  bundleSection[0]?.entry.key, pkgName)
const rowSection = byName(modern, 'plugins.row.config')
check('the row page is registered once', rowSection.length === 1, String(rowSection.length))
equal('...keyed <package>#<row id>', rowSection[0]?.entry.key, rowKey)
check('a build with the keyed slots does NOT also list the card under 内置插件配置',
  byName(modern, 'plugins.item').length === 0,
  modern.entries.map((entry) => entry.entry.name).join(', '))
equal('both registrations share the one card component',
  bundleSection[0]?.component === rowSection[0]?.component, true)

// The bundle section is rendered with owner props only — no `form` — so the
// form has to come from the entry's own inject face. Without it the card would
// render its defaults and write nowhere.
const injected = bundleSection[0]?.entry.inject()
equal('the bundle section supplies its own settings scope', injected?.scope, modern.scopeStub)
equal('...and the React it builds with', typeof injected?.runtime?.createElement, 'function')

// The build this card was originally written for: only `plugins.item` exists.
const legacySlots = mountCard(settings, { slots: ['plugins.item'] })
await Promise.resolve()
await Promise.resolve()
const legacyEntry = byName(legacySlots, 'plugins.item')
check('an older build still gets its list entry', legacyEntry.length === 1, String(legacyEntry.length))
equal('...under the settings namespace id', legacyEntry[0]?.entry.id, 'boot-animation')
check('...and no entry for a slot that build never declares',
  legacySlots.entries.length === 1, legacySlots.entries.map((entry) => entry.entry.name).join(', '))

// The bundle name in the source is the key, and the build is what keeps it true.
const sourceName = /const BUNDLE_NAME = '([^']+)'/.exec(CLIENT)?.[1]
equal('BUNDLE_NAME in the source is this package\'s name', sourceName, pkgName)

// The editor entry. A `target="_blank"` link is swallowed by the desktop shell
// (a new-window request for the app's own scheme goes nowhere), which is how the
// button came to look dead: "点了没反应". The control therefore opens the editor in
// a same-origin iframe overlay the Host already serves.
console.log('\n[10] the template editor opens in the card, not in a new window')
const editorCard = mountCard({ ...settings, value: { ...settings.value, form: 'template', template: 'archive-warm' } }, {
  fetch: () => json({ templates: [{ id: 'archive-warm', name: '档案暖白' }] }),
})
await settle()
const editorExpand = editorCard.refresh().find((node) => node.type === 'button' && node.props.className === 'dshba-head')
editorCard.click(editorExpand)
editorCard.refresh()
const findIframe = () => editorCard.refresh().find((node) => node.type === 'iframe')
check('no editor iframe until the button is pressed', findIframe() === undefined)
const editorButton = editorCard.refresh().find((node) => node.type === 'button'
  && editorCard.textOf(node) === '打开模板编辑器')
check('the card offers a button, not only a link', editorButton !== undefined)
editorButton?.props.onClick()
const frame = findIframe()
equal('the editor opens as a same-origin iframe overlay',
  frame?.props.src, '/plugins/dsh-boot-animation/tpl/editor')
equal('...inside a dialog layer the card owns',
  editorCard.refresh().find((node) => node.props.className === 'dshba-editorshell')?.props.role, 'dialog')
// The dialog must NOT sit at the very top: the desktop shell paints its own
// window controls over that strip, and a bar there put this card's 关闭 button
// underneath them ("退出按钮和 DSH 的关闭重合了").
const cssText = CLIENT.replace(/\/\*[\s\S]*?\*\//g, '')
const shellAt = cssText.indexOf('.dshba-editorshell{')
const shellCss = shellAt < 0 ? '' : cssText.slice(shellAt, shellAt + 420)
check('the editor dialog keeps clear of the shell\'s window controls',
  shellCss.includes('padding:46px'), shellCss.slice(0, 110))
const panelAt = cssText.indexOf('.dshba-editor{')
const panelCss = panelAt < 0 ? '' : cssText.slice(panelAt, panelAt + 420)
check('...as a centred panel with its own rounded frame',
  panelCss.includes('border-radius:14px') && panelCss.includes('max-width:1560px'),
  panelCss.slice(0, 110))

// A stylesheet that is only installed when its id is absent pins the FIRST
// version of the card's CSS into the document for the life of the page. After a
// plugin update the shell can swap the client module under a live page, so the
// new markup would render against the OLD rules — which is how a shipped fix
// produced "还是没有改进". The node is reused; its text is refreshed.
console.log('\n[11] a live page picks up a new stylesheet, not the stale one')
const staleDocument = makeDocument()
const staleStyle = new Element('style')
staleStyle.id = 'dsh-boot-animation-card-style'
staleStyle.textContent = '.dshba-old{color:red}'
staleDocument.getElementById = (id) => (id === 'dsh-boot-animation-card-style' ? staleStyle : null)
mountCard(settings, { document: staleDocument, fetch: () => json({ clips: [bundled] }) })
const styleNodes = staleDocument.head.children.filter((node) => node.tagName === 'STYLE')
equal('the stale stylesheet node is reused, not duplicated', styleNodes.length, 0)
check('...and its text is replaced with the current rules',
  staleStyle.textContent.includes('.dshba-editorshell') && staleStyle.textContent.includes('padding:46px'),
  staleStyle.textContent.slice(0, 60))
check('...so the old rule is gone', !staleStyle.textContent.includes('.dshba-old'),
  String(staleStyle.textContent.length) + ' chars')
const editorLink = editorCard.refresh().find((node) => node.type === 'a'
  && String(node.props.href).endsWith('/tpl/editor'))
equal('a real tab is still offered as the secondary control',
  [editorLink?.props.target, editorLink?.props.rel], ['_blank', 'noopener noreferrer'])
const closeButton = editorCard.refresh().find((node) => node.type === 'button'
  && editorCard.textOf(node) === '关闭')
check('the overlay can be closed', closeButton !== undefined)
closeButton?.props.onClick()
check('...and closing drops it', findIframe() === undefined)

// The desktop update gate and the exit both release the clip's network
// response, not just its clock: a paused or detached <video> otherwise keeps
// its Range response (and that connection outlives the boot screen).
{
  const bundle = mount({ sound: true }, { playPolicy: 'allow' })
  await settle()
  const v = video(bundle)
  check('the clip is mounted with a source', v.src !== '' && v.src !== undefined, String(v.src))
  overlay(bundle).releaseMedia()
  check('releaseMedia clears the source, stops the clock and calls load()',
    v.src === '' && v.paused === true && v.loadCalls === 1,
    'src=' + JSON.stringify(v.src) + ' paused=' + String(v.paused) + ' loads=' + String(v.loadCalls))
}

// A bundle that is not the current build of the source is the one artifact
// failure this package cannot detect at runtime: the shell serves lib/, the
// repository reads src/, and a stale lib/ looks like "my change did nothing".
const head = 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(pkg.name)
  + ', factory: (require) => {\n'
  + 'var module = { exports: {} }; var exports = module.exports;\n'
const tail = '\nreturn module.exports; } });\n'
check('lib/client.js is the current build of src/client.js', BUNDLE === head + CLIENT + tail,
  BUNDLE.length + ' vs ' + (head.length + CLIENT.length + tail.length) + ' bytes')

console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL') + ' — ' + (checks - failures) + '/' + checks + ' checks')
process.exit(failures === 0 ? 0 : 1)
