import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

/** Evaluate the built bundle with a stub React (same loader contract as name.test). */
function evaluateBundle(react) {
  const bundle = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let entry = null
  const win = { __ModuleLoader__: { load: value => { entry = value } } }
  new Function('window', bundle)(win)
  assert.ok(entry !== null)
  return entry.factory(name => {
    if (name === 'react') return react
    throw new Error(`unexpected module: ${name}`)
  })
}

function staleClient() {
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
  }
  return evaluateBundle(react)
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach(item => walk(item, visit)); return }
  visit(node)
  walk(node.children, visit)
}

function textsOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { for (const item of node) textsOf(item, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (typeof node === 'object') textsOf(node.children, out)
  return out
}

/** Evaluate a function component the way the stub would, when its props carry children. */
function expand(node, client) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(item => expand(item, client))
  if (typeof node.type === 'function' && node.type !== client.AssetRepoView) {
    return expand(node.type({ ...node.props, children: node.children }), client)
  }
  return { ...node, children: expand(node.children, client) }
}

function collect(node, predicate, out = []) {
  walk(node, item => { if (predicate(item)) out.push(item) })
  return out
}

/** Evaluate the view with `useState` slot 0 preloaded to a snapshot (useSnapshot has 3 slots first). */
function viewWithSnapshot(snapshot) {
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState(initial) {
      const slot = cursor
      cursor += 1
      if (slot === 0) return [snapshot, () => {}]
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect: () => {},
    useMemo: fn => fn(),
  }
  const client = evaluateBundle(react)
  const view = client.WecomBridgeView()
  return { client, view }
}

/** Stateful hook stub: rerender `WecomBridgeView` after an onClick changes state. */
function statefulView(snapshot) {
  let cursor = 0
  const state = [snapshot]
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState(initial) {
      const slot = cursor
      cursor += 1
      if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
      return [state[slot], next => { state[slot] = typeof next === 'function' ? next(state[slot]) : next }]
    },
    useEffect: () => {},
    useMemo: fn => fn(),
  }
  const client = evaluateBundle(react)
  return {
    client,
    state,
    render() {
      cursor = 0
      return client.WecomBridgeView()
    },
  }
}

const snapshot = {
  bridge: { online: true, beatAt: Date.now(), uptimeMs: 60_000 },
  rows: [
    { id: 'w1', platform: 'wecom', sessionId: 's-w', sessionTitle: '企微会话', sessionState: 'waiting', botState: 'online', bindingState: 'active', queueDepth: 0, displayName: '企微机器人', prompt: 'p' },
    { id: 'f1', platform: 'feishu', sessionId: 's-f', sessionTitle: '飞书会话', sessionState: 'waiting', botState: 'online', bindingState: 'active', queueDepth: 0, displayName: '飞书机器人', prompt: 'p' },
    { id: 'm1', platform: 'mail', email: 'box@example.test', sessionId: 's-m', sessionTitle: '邮箱会话', sessionState: 'waiting', botState: 'online', bindingState: 'active', queueDepth: 0, displayName: 'box', prompt: 'p' },
  ],
}

test('only one tab type is registered — 机器人桥 — with one guide entry', () => {
  const client = staleClient()
  const tabs = []
  const slots = []
  const ctx = {
    sidebarRightTabs: { register(spec) { tabs.push(spec); return () => {} } },
    sidebarRight: { openTab() {} },
    slots: {
      inject(name, fn) { return fn() },
      register(spec) { slots.push(spec); return () => {} },
    },
    effect(fn) { return fn() },
  }
  client.registerWecomBridgeView(ctx)
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].id, 'sun-botbridge')
  assert.equal(tabs[0].guide.length, 1)
  assert.equal(slots.filter(s => s.name === 'sidebar.right.pane.tab').length, 1)
  assert.equal(slots.filter(s => s.name === 'sidebar.right.pane.tab.title').length, 1)
  assert.equal(slots.some(s => /assets|ops/.test(String(s.key))), false)
})

test('the view has two top-level drawers (综合运维 is gone) and one flat binding table', () => {
  const { client, view } = viewWithSnapshot(snapshot)
  const top = view.children.filter(node => node && node.type === client.BridgeDrawer)
  assert.deepEqual(top.map(node => node.props.title), ['绑定', '仓库'])
  assert.deepEqual(top.map(node => node.props.open), [true, false])
  assert.equal(textsOf(view).join(' | ').includes('综合运维'), false)

  // 绑定里不再有二级分类抽屉：三种绑定在同一张表里，只有一个「从仓库绑定」入口。
  assert.equal(top[0].children.some(node => node && node.type === client.BridgeDrawer), false)
  assert.ok(top[0].children.some(node => node && node.type === client.BridgeTable))
  const bindingBody = client.BridgeDrawer({ ...top[0].props, children: top[0].children })
  const expanded = expand(bindingBody, client)
  const texts = textsOf(expanded)
  assert.ok(texts.includes('企微会话'))
  assert.ok(texts.includes('飞书会话'))
  assert.ok(texts.includes('邮箱会话'))
  assert.equal(texts.includes('新增绑定'), false)
  assert.ok(texts.join(' | ').includes('在线 · box@example.test'))
  // 没有分类抽屉替每行说平台了，平台角标要回来（原版每行都有）。
  const platformChips = collect(expanded, node => node.props && node.props.className === 'wb-name-plat')
  assert.deepEqual(platformChips.map(node => textsOf(node).join('')), ['企业微信', '飞书', '邮箱'])
  const addButtons = collect(expanded, node => node.type === 'button' && textsOf(node).join(' ').includes('从仓库绑定'))
  assert.equal(addButtons.length, 1)
})

test('bindingKindOf classifies rows and assets into the three binding types', () => {
  const { bindingKindOf } = staleClient()
  assert.equal(bindingKindOf({ platform: 'wecom' }), 'wecom')
  assert.equal(bindingKindOf({ platform: 'feishu' }), 'feishu')
  assert.equal(bindingKindOf({ platform: 'mail' }), 'mail')
  assert.equal(bindingKindOf({ kind: 'mail' }), 'mail')
  assert.equal(bindingKindOf({ kind: 'bot', platform: 'feishu' }), 'feishu')
  assert.equal(bindingKindOf({}), 'wecom')
  assert.equal(bindingKindOf({ platformLabel: '飞书' }), 'feishu')
})

test('the flat binding table bleeds to the drawer edge, restoring the original 496px width', () => {
  const source = fs.readFileSync(new URL('../client/client-source.cjs', import.meta.url), 'utf8')
  assert.ok(source.includes('.wb-drawer-body>.wb-table{margin:0 -10px}'))
})

test('the tab root is a plain scroll surface so its blocks cannot be flex-squeezed', () => {
  const source = fs.readFileSync(new URL('../client/client-source.cjs', import.meta.url), 'utf8')
  const match = /\.wb-root\{([^}]*)\}/.exec(source)
  assert.ok(match, 'missing .wb-root rule')
  for (const declaration of [
    'flex:1 1 auto',
    'min-height:0',
    'max-height:100%',
    'overflow-y:auto',
    'overscroll-behavior:contain',
    'scrollbar-width:thin',
  ]) {
    assert.ok(match[1].includes(declaration), `missing ${declaration}`)
  }
  assert.equal(/display\s*:\s*flex/.test(match[1]), false, 'root must not lay out children as shrinkable flex items')
  assert.equal(source.includes('.wb-root > * + *{margin-top:10px}'), true)
  const repo = /\.wb-repo-list\{([^}]*)\}/.exec(source)
  assert.ok(repo, 'missing .wb-repo-list rule')
  assert.equal(/max-height|overflow-y/.test(repo[1]), false, 'repo list must not add a second vertical scroll')
  assert.ok(source.includes('detail.scrollIntoView({ block: "nearest" })'))
})

test('selecting a binding renders its detail inside the 绑定 drawer, and collapsing clears it', () => {
  const { client, render } = statefulView(snapshot)
  let view = render()
  let table = null
  walk(view, node => { if (node.type === client.BridgeTable) table = node })
  assert.ok(table, 'initial view must contain the binding table')
  table.props.onToggle({ side: 'bot', rowId: 'f1' })

  view = render()
  let drawers = view.children.filter(node => node && node.type === client.BridgeDrawer)
  assert.deepEqual(drawers.map(node => node.props.title), ['绑定', '仓库'])
  let bind = drawers[0]
  let detail = bind.children.find(node => node && node.type === client.DetailPanel)
  assert.ok(detail, 'detail panel must be a child of the binding drawer')
  assert.equal(detail.props.sel.side, 'bot')
  assert.equal(detail.props.sel.rowId, 'f1')
  assert.equal(drawers[1].children.some(node => node && node.type === client.DetailPanel), false)

  // 收起绑定会清空选中；再展开时详情不悬空。
  bind.props.onToggle()
  view = render()
  drawers = view.children.filter(node => node && node.type === client.BridgeDrawer)
  assert.equal(drawers[0].props.open, false)
  drawers[0].props.onToggle()
  view = render()
  drawers = view.children.filter(node => node && node.type === client.BridgeDrawer)
  const reopened = drawers[0].children.find(node => node && node.type === client.DetailPanel)
  assert.equal(reopened.props.sel, null)
})

test('the asset bind form opens inside the 绑定 drawer, not between the two drawers', async () => {
  const { client, render } = statefulView(snapshot)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => ({
    ok: true,
    json: async () => String(url).includes('/sessions')
      ? { sessions: [{ id: 's-f', title: '飞书会话' }] }
      : { assets: [{ id: 'a1', kind: 'feishu', platform: 'feishu', name: '备用飞书机器人', bound: null }] },
  })
  try {
    let view = render()
    const add = collect(view, node => node.type === 'button' && textsOf(node).join(' ').includes('从仓库绑定'))[0]
    assert.ok(add, 'missing add button')
    await add.props.onClick()
    view = render()
    const drawers = view.children.filter(node => node && node.type === client.BridgeDrawer)
    assert.deepEqual(drawers.map(node => node.props.title), ['绑定', '仓库'])
    assert.equal(drawers[0].children.some(node => node && node.type === client.AssetBindForm), true)
    assert.equal(drawers[1].children.some(node => node && node.type === client.AssetBindForm), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('BridgeDrawer renders its children only when open and exposes a toggle', () => {
  const client = staleClient()
  let toggled = 0
  const props = { title: '仓库', meta: '79 个资产', onToggle: () => { toggled += 1 }, children: 'BODY' }
  const closed = client.BridgeDrawer({ ...props, open: false })
  assert.equal(textsOf(closed).includes('BODY'), false)
  assert.equal(closed.children[0].props['aria-expanded'], 'false')

  const open = client.BridgeDrawer({ ...props, open: true })
  assert.equal(textsOf(open).includes('BODY'), true)
  assert.equal(open.children[0].props['aria-expanded'], 'true')
  open.children[0].props.onClick()
  assert.equal(toggled, 1)
})

test('AssetBindForm picks a 绑定类型 first and only then lists that class\'s free assets', () => {
  const client = staleClient()
  const assets = [
    { id: 'w1', kind: 'bot', platform: 'wecom', name: '企微一', bound: null, seedStatus: 'ok' },
    { id: 'f1', kind: 'bot', platform: 'feishu', name: '飞书一', bound: null, seedStatus: '' },
    { id: 'm1', kind: 'mail', name: '邮箱一', bound: null, seedStatus: '' },
    { id: 'm2', kind: 'mail', name: '邮箱二', bound: { sessionId: 's1' }, seedStatus: '' },
    { id: 'w2', kind: 'bot', platform: 'wecom', name: '企微二', bound: { sessionId: 's1' }, seedStatus: '' },
  ]
  const base = {
    sessions: [{ id: 's1', title: '巡检会话' }],
    assets,
    error: null,
    onCancel() {},
    onDone() {},
  }

  // 刚打开时先选绑定类型：资产下拉禁用，没有任何可选资产。
  const bare = client.AssetBindForm({ ...base, kind: '', onKindChange() {} })
  const bareSelects = collect(bare, node => node.type === 'select')
  assert.equal(bareSelects.length, 3)
  assert.deepEqual(
    collect(bareSelects[0], node => node.type === 'option').map(option => textsOf(option).join('')),
    ['选择绑定类型…', '企微机器人绑定', '飞书机器人绑定', '邮箱绑定'],
  )
  assert.equal(bareSelects[2].props.disabled, true)
  assert.ok(textsOf(bare).join(' | ').includes('先选择绑定类型'))

  let picked = null
  const bareWithHandler = client.AssetBindForm({ ...base, kind: '', onKindChange: value => { picked = value } })
  collect(bareWithHandler, node => node.type === 'select')[0].props.onChange({ target: { value: 'feishu' } })
  assert.equal(picked, 'feishu')

  for (const [kind, expected] of [['wecom', ['w1']], ['feishu', ['f1']], ['mail', ['m1']]]) {
    const tree = client.AssetBindForm({ ...base, kind })
    const selects = collect(tree, node => node.type === 'select')
    assert.equal(selects.length, 3)
    assert.equal(selects[0].props.value, kind)
    assert.equal(selects[2].props.disabled, false)
    const options = collect(selects[2], node => node.type === 'option').map(option => option.props.value)
    assert.deepEqual(options.slice(1), expected, `kind=${kind}`)
    const texts = textsOf(tree).join(' | ')
    assert.ok(texts.includes('机器人提示词'), texts)
    assert.equal(texts.includes('新增绑定'), false)
  }
})

test('mail rows use the mailbox subline and hide the bot-secret field', () => {
  const client = staleClient()
  const mailRow = snapshot.rows[2]
  const shore = client.Shore({ side: 'bot', row: mailRow, gridRow: 1, gridColumn: 3, active: false, onPress() {} })
  const texts = textsOf(shore).join(' | ')
  assert.ok(texts.includes('在线 · box@example.test'), texts)
  assert.ok(texts.includes('邮箱'), texts)
  assert.equal(texts.includes('undefined'), false)

  const editor = client.BindingEditor({ row: mailRow, onMutate() {}, onDelete() {} })
  const editorTexts = textsOf(editor).join(' | ')
  assert.ok(editorTexts.includes('机器人提示词'), editorTexts)
  assert.equal(editorTexts.includes('密钥'), false)
})
