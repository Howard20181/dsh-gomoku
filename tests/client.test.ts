/**
 * Client 半的行为断言：在 Node 里用替身 React 装载构建产物 `lib/client.js`，渲染两个插槽条目。
 *
 * 覆盖浏览器里不依赖真实 DOM 的部分：模块装载、中英文案键一致、插槽注册、
 * 按钮渲染、面板开合，以及棋盘 225 个落子位的标签与状态。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/** 替身 React 造出的元素。 */
interface FakeElement {
  readonly type: unknown
  readonly props: Record<string, unknown>
  readonly children: readonly unknown[]
}

/** 替身 React：元素是普通对象，hook 只保留初始值。 */
interface FakeReact {
  readonly Fragment: string
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): FakeElement
  useState(initial: unknown): [unknown, (next: unknown) => void]
  useEffect(): void
}

/** 座位注册的选项。 */
interface FakeOptions {
  readonly name: string
  readonly id: string
  readonly order?: number
  readonly label?: string | (() => string)
}

/** 一条注册进插槽的条目。 */
interface FakeEntry {
  readonly options: FakeOptions
  readonly component: (props: Record<string, unknown>) => unknown
}

/** 一个插槽；`entry` 是它收到的登记。 */
interface FakeSlot {
  readonly key: string
  entry?: FakeEntry
}

/** 装载出来的插件形态。 */
interface LoadedPlugin {
  readonly inject: readonly string[]
  apply(ctx: FakeClientContext): void
}

/** 模块表交给 factory 的注册。 */
interface Registration {
  readonly id: string
  factory(require: (name: string) => FakeReact): LoadedPlugin
}

/** 本插件从 Client 上下文用到的那部分。 */
interface FakeClientContext {
  effect(callback: () => (() => void) | void): () => void
  readonly locale: {
    register(namespace: string, localeId: string, dictionary: Record<string, string>): () => void
    bind(namespace: string): (key: string, params?: Record<string, unknown>) => string
    subscribe(listener: () => void): () => void
  }
  readonly slots: {
    inject(key: string, callback: () => (() => void) | void): () => void
    register(options: FakeOptions, component: (props: Record<string, unknown>) => unknown): () => void
  }
}

/** 一局棋的视图。 */
interface FakeMove {
  readonly row: number
  readonly col: number
  readonly color: number
}

/** 面板渲染用的对局视图。 */
interface FakeGame {
  readonly gameId: string
  readonly size: number
  readonly winLength: number
  readonly humanColor: number
  readonly aiColor: number
  readonly turn: string
  readonly status: string
  readonly moves: readonly FakeMove[]
  readonly last: FakeMove | null
  readonly winLine: readonly (readonly [number, number])[] | null
  readonly moveCount: number
  readonly revision: number
  readonly undoRequest?: {
    readonly requester: string
    readonly keep: number
    readonly moveCount: number
  }
}

/** 一次装载的结果。 */
interface Loaded {
  readonly plugin: LoadedPlugin
  readonly dictionaries: Map<string, Map<string, Record<string, string>>>
  readonly slots: readonly FakeSlot[]
}

/** 预装棋局与“第一轮已经读完”的开关，供替身 React 的 useState 初值使用。 */
const fixture: { game: FakeGame | null; loaded: boolean } = { game: null, loaded: false }

/**
 * 取出确定存在的值。
 * @param value - 可能缺失的值。
 * @param what - 缺失时点名的对象。
 * @returns 收窄后的值。
 */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) assert.fail(`缺少 ${what}`)
  return value
}

/**
 * 造一个替身 React。
 * @returns 满足插件调用面的假实现。
 */
function fakeReact(): FakeReact {
  const flat = (items: readonly unknown[]): unknown[] =>
    items.flat(Infinity).filter((item) => item !== null && item !== undefined && item !== false)
  return {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: flat(children) }
    },
    useState(initial) {
      // 预装棋局的用例同时把“正在读取”的初始值改名，模拟第一次轮询已经返回。
      if (initial === true && fixture.loaded) return [false, () => {}]
      if (initial === null && fixture.game !== null) return [fixture.game, () => {}]
      return [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}]
    },
    useEffect() {},
  }
}

/**
 * 递归收集元素树里的所有文本。
 * @param node - 元素、文本或空节点。
 * @returns 拼接前的文本片段。
 */
function textsOf(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  if (node === null || typeof node !== 'object') return []
  const children = (node as FakeElement).children
  return children.flatMap((child) => textsOf(child))
}

/**
 * 展开函数组件，得到一棵只含宿主元素的树。
 * @param node - 元素、函数组件或空节点。
 * @returns 展开后的树。
 */
function renderTree(node: unknown): unknown {
  if (node === null || typeof node !== 'object') return node
  const element = node as FakeElement
  if (typeof element.type === 'function') return renderTree(element.type(element.props))
  const children = element.children.map(renderTree).filter((child) => child !== null && child !== undefined)
  return { ...element, children }
}

/**
 * 递归收集元素树里匹配 predicate 的元素。
 * @param node - 元素树。
 * @param predicate - 匹配条件。
 * @param found - 累积结果。
 * @returns 匹配到的元素。
 */
function findAll(node: unknown, predicate: (node: FakeElement) => boolean, found: FakeElement[] = []): FakeElement[] {
  if (node === null || typeof node !== 'object') return found
  const element = node as FakeElement
  if (predicate(element)) found.push(element)
  for (const child of element.children) findAll(child, predicate, found)
  return found
}

/**
 * 取出插槽条目的 label 文案。
 * @param entry - 一条插槽登记。
 * @returns 当前语言下的标题。
 */
function labelOf(entry: FakeEntry): string {
  const label = entry.options.label
  if (typeof label !== 'function') assert.fail('label 应是随语言变化的函数')
  return label()
}

/**
 * 装载构建产物，返回插件与替身服务。
 * @returns 装载结果。
 */
function load(): Loaded {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const dictionaries = new Map<string, Map<string, Record<string, string>>>()
  const slots: FakeSlot[] = []
  let current: FakeSlot | undefined
  let registration: Registration | undefined
  const window_ = {
    __ModuleLoader__: {
      load(entry: Registration) {
        registration = entry
      },
    },
  }
  runInNewContext(source, {
    window: window_,
    globalThis: globalThis,
    String,
    URL,
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, game: null }) }),
  })
  const loaded = must(registration, '__ModuleLoader__.load 的注册')
  // 加载器按包名核对注册；从 package.json 取期望值，改名时这里不会漏。
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string }
  assert.equal(loaded.id, manifest.name, 'client 的注册 id 必须等于包名')
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact()
  })
  const localeFor = (namespace: string) => (key: string, params?: Record<string, unknown>): string => {
    const text = dictionaries.get(namespace)?.get('zh')?.[key] ?? key
    if (params === undefined) return text
    return Object.entries(params).reduce((value, [name, replacement]) => value.split(`{${name}}`).join(String(replacement)), text)
  }
  const ctx: FakeClientContext = {
    effect(callback) {
      callback()
      return () => {}
    },
    locale: {
      register(namespace, localeId, dictionary) {
        if (!dictionaries.has(namespace)) dictionaries.set(namespace, new Map())
        dictionaries.get(namespace)?.set(localeId, dictionary)
        return () => {}
      },
      bind: localeFor,
      subscribe: () => () => {},
    },
    slots: {
      inject(key, callback) {
        const slot: FakeSlot = { key }
        slots.push(slot)
        current = slot
        callback()
        current = undefined
        return () => {}
      },
      register(options, component) {
        must(current, '正在注册的插槽').entry = { options, component }
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  return { plugin, dictionaries, slots }
}

/**
 * 取出一条插槽登记。
 * @param slots - 已登记的插槽。
 * @param id - 条目 id。
 * @returns 该条目的组件。
 */
function componentOf(slots: readonly FakeSlot[], id: string): (props: Record<string, unknown>) => unknown {
  const slot = must(slots.find((candidate) => candidate.entry?.options.id === id), `${id} 插槽`)
  return must(slot.entry, `${id} 登记`).component
}

/**
 * 展开工具行按钮，返回它渲染出的宿主树。
 * @param slots - 已登记的插槽。
 * @returns 展开后的树。
 */
function renderToggle(slots: readonly FakeSlot[]): unknown {
  return renderTree(componentOf(slots, 'gomoku-toggle')({ sessionId: 's1' }))
}

/**
 * 渲染一局指定棋局的面板。
 * @param game - 预装的对局。
 * @returns 展开后的树。
 */
function renderPanel(game: FakeGame | null): unknown {
  const { slots } = load()
  const [button] = findAll(renderToggle(slots), (node) => node.type === 'button')
  const onClick = must(button, '棋盘按钮').props['onClick']
  if (typeof onClick !== 'function') assert.fail('棋盘按钮应可点击')
  onClick()
  fixture.game = game
  fixture.loaded = true
  try {
    return renderTree(componentOf(slots, 'gomoku-panel')({ sessionId: 's1' }))
  } finally {
    fixture.game = null
    fixture.loaded = false
  }
}

test('bundle 名与 package.json、cordis.patch.yml 一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string }
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  // DSH 按包名核对 client 注册与图标归属；三处名字不一致时，报错会指向别的地方。
  assert.match(patch, new RegExp(`name: '${manifest.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}'`), 'cordis.patch.yml 的 name 必须是包名')
})

test('bundle 声明了两个插槽条目与一份双语文案', () => {
  const { plugin, dictionaries, slots } = load()
  assert.deepEqual([...plugin.inject], ['slots', 'locale'])
  assert.deepEqual(slots.map((slot) => slot.key), ['conversation.input.left', 'conversation.input.dock'])
  assert.deepEqual(slots.map((slot) => slot.entry?.options.id), ['gomoku-toggle', 'gomoku-panel'])
  const zh = must(dictionaries.get('gomoku')?.get('zh'), '中文文案')
  const en = must(dictionaries.get('gomoku')?.get('en'), '英文文案')
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), '中英文案必须一一对应')
})

test('插槽条目的 label 跟随当前语言', () => {
  const { slots } = load()
  for (const slot of slots) assert.equal(labelOf(must(slot.entry, '插槽登记')), '五子棋')
})

test('工具行按钮渲染无障碍标签并可切换开合', () => {
  const { slots } = load()
  const closed = renderToggle(slots)
  const [button] = findAll(closed, (node) => node.type === 'button')
  assert.equal(must(button, '棋盘按钮').props['aria-label'], '打开五子棋棋盘')
  assert.equal(must(button, '棋盘按钮').props['aria-pressed'], 'false')
  assert.equal(must(button, '棋盘按钮').props['type'], 'button')
  const onClick = must(button, '棋盘按钮').props['onClick']
  if (typeof onClick !== 'function') assert.fail('棋盘按钮应可点击')
  onClick()
  const [reopened] = findAll(renderToggle(slots), (node) => node.type === 'button')
  assert.equal(must(reopened, '棋盘按钮').props['aria-label'], '收起五子棋棋盘')
  assert.equal(must(reopened, '棋盘按钮').props['aria-pressed'], 'true')
})

test('收起时面板不渲染，展开后显示标题与新局按钮', () => {
  const { slots } = load()
  assert.equal(renderTree(componentOf(slots, 'gomoku-panel')({ sessionId: 's1' })), null)
  assert.ok(renderToggle(slots) !== null)
  const texts = textsOf(renderPanel(null))
  assert.ok(texts.includes('五子棋'), `应显示标题，实际：${texts.join('|')}`)
  assert.ok(texts.includes('新对局'))
  assert.ok(texts.some((text) => text.includes('还没有对局')))
})

test('面板在有棋局时渲染 225 个落子位，并标记双方', () => {
  const rendered = renderPanel({
    gameId: 'g1',
    size: 15,
    winLength: 5,
    humanColor: 1,
    aiColor: 2,
    turn: 'human',
    status: 'playing',
    moves: [
      { row: 8, col: 8, color: 1 },
      { row: 9, col: 9, color: 2 },
    ],
    last: { row: 9, col: 9, color: 2 },
    winLine: null,
    moveCount: 2,
    revision: 3,
  })
  const cells = findAll(rendered, (node) => node.type === 'button' && node.props['className'] === 'dsh-gomoku-cell')
  assert.equal(cells.length, 225)
  const byLabel = new Map(cells.map((cell) => [cell.props['title'], cell.props]))
  assert.equal(must(byLabel.get('H8'), 'H8 落子位')['disabled'], true, '已有棋子不能重复点')
  assert.match(String(must(byLabel.get('H8'), 'H8 落子位')['aria-label']), /H8 你的棋子/)
  assert.match(String(must(byLabel.get('I9'), 'I9 落子位')['aria-label']), /I9 AI 的棋子/)
  assert.equal(must(byLabel.get('A1'), 'A1 落子位')['disabled'], false, '轮到自己时空位可点')
  assert.match(String(must(byLabel.get('A1'), 'A1 落子位')['aria-label']), /在 A1 落子/)
  const texts = textsOf(rendered)
  assert.ok(texts.some((text) => text.includes('轮到你了')), `应显示轮次，实际：${texts.join('|')}`)
})

test('终局时棋盘锁死并显示结果', () => {
  const rendered = renderPanel({
    gameId: 'g2',
    size: 15,
    winLength: 5,
    humanColor: 1,
    aiColor: 2,
    turn: 'over',
    status: 'ai-win',
    moves: [{ row: 1, col: 1, color: 1 }, { row: 2, col: 2, color: 2 }],
    last: { row: 2, col: 2, color: 2 },
    winLine: [[2, 2], [3, 3], [4, 4], [5, 5], [6, 6]],
    moveCount: 2,
    revision: 4,
  })
  const texts = textsOf(rendered)
  assert.ok(texts.includes('AI 赢了'), `应显示结果，实际：${texts.join('|')}`)
  const cells = findAll(rendered, (node) => node.type === 'button' && node.props['className'] === 'dsh-gomoku-cell')
  assert.equal(cells.every((cell) => cell.props['disabled'] === true), true, '终局后所有格子都不可点')
})

/** 一局没有胜负的棋盘视图。 */
const emptyGame: FakeGame = {
  gameId: 'g3', size: 15, winLength: 5, humanColor: 1, aiColor: 2,
  turn: 'human', status: 'playing', moves: [], last: null, winLine: null, moveCount: 0, revision: 1,
}

test('星位落在 4、8、12 路上，天元居中', () => {
  const stars = findAll(renderPanel(emptyGame), (node) => node.props['className'] === 'dsh-gomoku-star')
    .map((node) => [node.props['cx'], node.props['cy']] as const)
    .sort((a, b) => Number(a[1]) - Number(b[1]) || Number(a[0]) - Number(b[0]))
  // 1 基的 4、8、12 路换算成 0 基绘制坐标就是 3、7、11；行列顺序无关，先归一化。
  assert.deepEqual(stars, [[3, 3], [11, 3], [7, 7], [3, 11], [11, 11]])
})

test('棋盘四边印出列字母与行号', () => {
  const rendered = renderPanel(emptyGame)
  const cols = must(findAll(rendered, (node) => node.props['className'] === 'dsh-gomoku-cols')[0], '列标签')
  const rows = must(findAll(rendered, (node) => node.props['className'] === 'dsh-gomoku-rows')[0], '行标签')
  const colTexts = cols.children.map((span) => (span as FakeElement).children[0])
  const rowTexts = rows.children.map((span) => (span as FakeElement).children[0])
  assert.deepEqual(colTexts, [...'ABCDEFGHIJKLMNO'])
  assert.deepEqual(rowTexts, Array.from({ length: 15 }, (_, index) => String(index + 1)))
  assert.equal(cols.props['aria-hidden'], true, '坐标是装饰，不重复念给读屏')
  assert.equal(rows.props['aria-hidden'], true)
})

test('开局时悔棋按钮不可用，有落子后可用', () => {
  const atStart = findAll(renderPanel(emptyGame), (node) => node.type === 'button' && node.children[0] === '悔棋')[0]
  assert.equal(must(atStart, '悔棋按钮').props['disabled'], true, '还没落子不能悔')

  const withMoves = findAll(renderPanel({ ...emptyGame, moveCount: 2, moves: [{ row: 8, col: 8, color: 1 }, { row: 9, col: 9, color: 2 }], last: { row: 9, col: 9, color: 2 } }), (node) => node.type === 'button' && node.children[0] === '悔棋')[0]
  assert.equal(must(withMoves, '悔棋按钮').props['disabled'], false)
  assert.equal(must(withMoves, '悔棋按钮').props['title'], '请求悔棋')
})

test('AI 请求悔棋时显示同意与拒绝', () => {
  const rendered = renderPanel({
    ...emptyGame,
    moveCount: 3,
    moves: [{ row: 8, col: 8, color: 1 }, { row: 9, col: 9, color: 2 }, { row: 8, col: 9, color: 1 }],
    last: { row: 8, col: 9, color: 1 },
    undoRequest: { requester: 'ai', keep: 2, moveCount: 3 },
  })
  const row = must(findAll(rendered, (node) => node.props['className'] === 'dsh-gomoku-undo-ask')[0], '批准行')
  const texts = textsOf(row)
  assert.ok(texts.some((text) => text.includes('AI 请求悔棋')), `应说明谁请求，实际：${texts.join('|')}`)
  assert.ok(texts.includes('同意'))
  assert.ok(texts.includes('拒绝'))
  const buttons = findAll(row, (node) => node.type === 'button')
  assert.equal(buttons.length, 2)
})

test('用户自己请求悔棋时显示等待 AI 回复', () => {
  const rendered = renderPanel({
    ...emptyGame,
    moveCount: 3,
    moves: [{ row: 8, col: 8, color: 1 }, { row: 9, col: 9, color: 2 }, { row: 8, col: 9, color: 1 }],
    last: { row: 8, col: 9, color: 1 },
    undoRequest: { requester: 'human', keep: 2, moveCount: 3 },
  })
  const texts = textsOf(rendered)
  assert.ok(texts.some((text) => text.includes('等 AI 回复')), `应显示等待，实际：${texts.join('|')}`)
  assert.equal(findAll(rendered, (node) => node.props['className'] === 'dsh-gomoku-undo-ask').length, 0, '用户请求时不显示批准行')
})
