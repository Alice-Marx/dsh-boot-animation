// The two halves of "installing a Desktop update with this plugin present":
//
//  1. DSH 0.2.2-rc.3 removed connection.requestRejection. A route handler now
//     receives the admitted peer as its third argument, and the WebServer's
//     default auth is 'required'. The fence must pass that admitted request
//     through instead of failing closed with 503 on every DSH 0.3.x.
//  2. DSH Desktop waits for admitted requests to settle before installing.
//     The injected update gate watches dshDesktop.updates and releases every
//     clip/BGM response (attached or detached) when phase becomes 'installing'.
//
// Run from the package root:  node verify/verify-update-gate.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { rejected } from '../src/trust-fence.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const ENTRY = readFileSync(join(root, 'entry.js'), 'utf8')
const SCREEN = readFileSync(join(root, 'src', 'boot-screen.js'), 'utf8')
const SPLASH = readFileSync(join(root, 'assets', 'splash', 'splash.js'), 'utf8')

let failures = 0
let checks = 0
function check(label, condition, detail) {
  checks++
  console.log((condition ? '  ok   ' : '  FAIL ') + label
    + (detail === undefined || detail === '' ? '' : '   [' + detail + ']'))
  if (!condition) failures++
}

console.log('\n[1] DSH 0.3.x route admission')
{
  const res = { status: null, body: null, writeHead(status) { this.status = status }, end(body) { this.body = String(body ?? '') } }
  const peer = { kind: 'browser' }
  check('an authenticated peer is let through without the removed connection guard',
    rejected({ headers: {} }, res, null, peer) === false && res.status === null)
  check('a request with neither peer nor an old connection guard still fails closed',
    rejected({ headers: {} }, res, null) === true && res.status === 503 && res.body.includes('guard-unavailable'),
    'status=' + String(res.status))
  check('the legacy connection.requestRejection path is still honoured',
    rejected({ headers: {} }, { writeHead() {}, end() {} }, { connection: { requestRejection: () => undefined } }) === false)
  const code = (ENTRY.match(/rejected\(req, res, fence, peer\)/g) || []).length
  check('all sixteen fenced routes pass the peer into the fence', code === 16, 'count=' + String(code))
  check('all sixteen fenced handlers accept the peer argument',
    (ENTRY.match(/handler: \(req, res, peer\) => \{/g) || []).length === 16,
    'count=' + String((ENTRY.match(/handler: \(req, res, peer\) => \{/g) || []).length))
  check('the old fence call shape is gone', !ENTRY.includes('rejected(req, res, fence)'))
}

console.log('\n[2] the injected desktop-update gate')
const gateMatch = ENTRY.match(/const UPDATE_WATCH = `([\s\S]*?)`\n/)
check('UPDATE_WATCH is a template string in entry.js', gateMatch !== null)
const GATE = gateMatch ? gateMatch[1] : ''
check('the gate is opt-in on dshDesktop protocolVersion 1',
  GATE.includes('dshDesktop') && GATE.includes('protocolVersion') && GATE.includes('subscribe'))
check('the gate acts on phase === installing', GATE.includes("'installing'"))
check('the gate calls both scopes releaseMedia',
  GATE.includes('__DSH_BOOT_ANIM__') && GATE.includes('__DSH_BOOT_ANIM_TPL_API__') && GATE.includes('releaseMedia'))
check('the gate is injected for the clip form', ENTRY.includes("table.push({ kind: 'script', placement: 'head', text: UPDATE_WATCH })"))
check('the gate is injected for the template form', /rows\.push\([\s\S]{0,800}UPDATE_WATCH/.test(ENTRY))
check('the boot screen exposes releaseMedia', SCREEN.includes('namespace.releaseMedia = function'))
check('the template runtime exposes releaseMedia', SPLASH.includes('releaseMedia: function'))
check('the template runtime records every created media element', SPLASH.includes('MEDIA.push(vnode)') && SPLASH.includes('MEDIA.push(a)'))

{
  let listener = null
  let statusCalls = 0
  const fakeVideo = {
    paused: false,
    removed: [],
    loads: 0,
    pause() { this.paused = true },
    removeAttribute(name) { this.removed.push(name) },
    load() { this.loads++ },
  }
  let bootReleased = 0
  let tplReleased = 0
  const sandbox = {
    dshDesktop: {
      protocolVersion: 1,
      updates: {
        subscribe(fn) { listener = fn; return () => {} },
        status() { statusCalls++; return Promise.resolve({ phase: 'ready' }) },
      },
    },
    document: { querySelectorAll() { return [fakeVideo] } },
    __DSH_BOOT_ANIM__: { releaseMedia() { bootReleased++ } },
    __DSH_BOOT_ANIM_TPL_API__: { releaseMedia() { tplReleased++ } },
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(GATE, sandbox, { filename: 'update-watch.js' })
  await Promise.resolve(); await Promise.resolve()
  check('the gate subscribes and asks for the current state', listener !== null && statusCalls === 1)
  check('a ready state releases nothing', fakeVideo.loads === 0 && bootReleased === 0 && tplReleased === 0)
  listener({ phase: 'installing' })
  check('installing pauses every media element, clears src and calls load()',
    fakeVideo.paused === true && fakeVideo.removed.includes('src') && fakeVideo.loads === 1)
  check('installing releases both the clip and template scopes', bootReleased === 1 && tplReleased === 1,
    'clip=' + String(bootReleased) + ' tpl=' + String(tplReleased))
  listener({ phase: 'installing' })
  check('a repeated installing notification does not repeat the release', fakeVideo.loads === 1)
}

{
  // A web page has no dshDesktop.updates: the gate must do nothing and never throw.
  const sandbox = { console }
  vm.createContext(sandbox)
  let threw = false
  try { vm.runInContext(GATE, sandbox, { filename: 'update-watch.js' }) } catch { threw = true }
  check('a web page without dshDesktop is left alone', !threw)
  const sandbox2 = { dshDesktop: { protocolVersion: 1 }, console }
  vm.createContext(sandbox2)
  threw = false
  try { vm.runInContext(GATE, sandbox2, { filename: 'update-watch.js' }) } catch { threw = true }
  check('a desktop page without the updates API is left alone', !threw)
}

console.log('\n[3] the clip screen tracks every media element it ever made')
{
  // A retry replaces the <video> and detaches the old one; a detached element
  // still holds its Range response. releaseMedia must reach all of them, not
  // only the element that happens to be current.
  check('boot-screen keeps a registry of created media', SCREEN.includes('var ALL_MEDIA = []') && SCREEN.includes('function trackMedia('))
  check('both the first video and each retry video are registered',
    (SCREEN.match(/trackMedia\(document\.createElement\('video'\)\)/g) || []).length === 2)
  check('releaseMedia releases the current element first, then the rest',
    /if \(current\) releaseVideo\(current\)[\s\S]*ALL_MEDIA\[i\] === current/.test(SCREEN))
}

console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL') + ' — ' + (checks - failures) + '/' + checks + ' checks')
process.exit(failures === 0 ? 0 : 1)
