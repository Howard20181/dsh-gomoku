/**
 * Host 半的行为断言：用替身上下文装载插件，直接驱动工具与路由。
 *
 * 这里验证的是插件自己的逻辑——落子入口、轮次交接、日志重放与响应字段，
 * 真实的工具执行管线与 HTTP 认证由安装后的产品验证覆盖。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  type AgentLike, type HostContext, type OutboundMessage, type RouteDefinitionLike,
  type SessionEventLike, type ToolArgs, type ToolDefinitionLike, type ToolValue,
} from '../src/index.ts'

/** 打开一个替身会话，记录它收到的交接消息。 */
interface OpenSession {
  readonly agent: AgentLike
  readonly events: SessionEventLike[]
}

/** 一条路由响应里测试会用到的字段。 */
interface RouteResult {
  readonly ok?: boolean
  readonly code?: string
  readonly message?: string
  readonly game?: {
    readonly gameId: string
    readonly status: string
    readonly turn: string
    readonly moveCount: number
    readonly humanColor: number
    readonly aiColor: number
    readonly undoRequest?: {
      readonly requester: string
      readonly keep: number
      readonly moveCount: number
    }
  } | null
}

/** 装载测试用的替身环境。 */
interface Harness {
  readonly tool: ToolDefinitionLike
  readonly routes: ReadonlyMap<string, RouteDefinitionLike>
  readonly disposers: readonly (() => void)[]
  readonly followups: readonly { readonly id: string; readonly message: OutboundMessage }[]
  call(agent: AgentLike, args: ToolArgs): Promise<ToolValue>
  route(path: string, init?: RequestInit): Promise<Response>
  openSession(id?: string): OpenSession
}

/**
 * 取出确定存在的值。
 * @param value - 可能缺失的值。
 * @param what - 缺失时点名的对象。
 * @returns 收窄后的值。
 */
function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) assert.fail(`缺少 ${what}`)
  return value
}

/**
 * 读取路由的 JSON 响应。
 * @param response - 路由返回的响应。
 * @returns 按测试用到的字段解释的响应体。
 */
async function payloadOf(response: Response): Promise<RouteResult> {
  const parsed: unknown = await response.json()
  return typeof parsed === 'object' && parsed !== null ? parsed as RouteResult : {}
}

/**
 * 造一个替身 Cordis 上下文，记录注册的工具与路由。
 * @returns 可驱动工具与路由的测试环境。
 */
function harness(): Harness {
  const tools: ToolDefinitionLike[] = []
  const routes = new Map<string, RouteDefinitionLike>()
  const disposers: (() => void)[] = []
  const followups: { id: string; message: OutboundMessage }[] = []
  const agents = new Map<string, AgentLike>()
  const ctx: HostContext = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    on() {
      return () => {}
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => {}
        },
      },
    },
    agents: {
      get(id) {
        return agents.get(id)
      },
    },
  }
  apply(ctx)
  const tool = must(tools.find((entry) => entry.name === 'gomoku'), 'gomoku 工具')

  /**
   * 造一个会话并交给工具使用。
   * @param id - 会话 id。
   * @returns 替身 Agent 与它的会话事件数组。
   */
  const openSession = (id = 's1'): OpenSession => {
    const events: SessionEventLike[] = []
    const session: AgentLike['session'] = {
      id,
      snapshotEvents: () => events,
    }
    const agent: AgentLike = {
      session,
      followup(message) {
        followups.push({ id, message })
      },
    }
    agents.set(id, agent)
    return { agent, events }
  }

  /**
   * 用给定参数调用工具。
   * @param agent - 调用方 Agent。
   * @param args - 工具参数。
   * @returns 工具返回值。
   */
  const call = (agent: AgentLike, args: ToolArgs): Promise<ToolValue> => tool.execute(args, { agent })

  /**
   * 调用一条已注册的 Host 路由。
   * @param path - 路径，可带查询串。
   * @param init - 请求初始化信息。
   * @returns 路由响应。
   */
  const route = async (path: string, init?: RequestInit): Promise<Response> => {
    const [pathname, query = ''] = path.split('?')
    const handler = must(routes.get(must(pathname, '路由路径')), `已注册的 ${pathname}`)
    return handler.fetch(new Request(`http://dsh.test${pathname}${query.length > 0 ? `?${query}` : ''}`, init))
  }

  return { tool, routes, disposers, followups, call, route, openSession }
}

/**
 * 发一条开新局的 POST。
 * @param route - 替身路由调用器。
 * @param sessionId - 目标会话。
 * @returns 路由响应体。
 */
function newGame(route: Harness['route'], sessionId = 's1'): Promise<RouteResult> {
  return route('/api/gomoku/new', { method: 'POST', body: JSON.stringify({ sessionId }) }).then(payloadOf)
}

/**
 * 发一条用户落子的 POST。
 * @param route - 替身路由调用器。
 * @param cell - 落子标签。
 * @param sessionId - 目标会话。
 * @returns 路由响应体。
 */
function userMove(route: Harness['route'], cell: string, sessionId = 's1'): Promise<RouteResult> {
  return route('/api/gomoku/move', { method: 'POST', body: JSON.stringify({ sessionId, cell }) }).then(payloadOf)
}

/**
 * 发一条悔棋 POST。
 * @param route - 替身路由调用器。
 * @param decision - `request`、`accept` 或 `reject`。
 * @param sessionId - 目标会话。
 * @returns 路由响应体。
 */
function undo(route: Harness['route'], decision: 'request' | 'accept' | 'reject', sessionId = 's1'): Promise<RouteResult> {
  return route('/api/gomoku/undo', { method: 'POST', body: JSON.stringify({ sessionId, decision }) }).then(payloadOf)
}

test('工具声明与参数契约', () => {
  const { tool, routes } = harness()
  const parameters = tool.parameters as { properties: Record<string, { enum?: string[] }>; required: string[] }
  assert.deepEqual(Object.keys(parameters.properties).sort(), ['action', 'cell', 'decision'])
  assert.deepEqual(parameters.properties['action']?.enum, ['move', 'board', 'new_game', 'undo'])
  assert.deepEqual(parameters.properties['decision']?.enum, ['request', 'accept', 'reject'])
  assert.deepEqual(parameters.required, ['action'])
  assert.equal(tool.host, 'independent')
  assert.deepEqual([...routes.keys()].sort(), ['/api/gomoku/move', '/api/gomoku/new', '/api/gomoku/state', '/api/gomoku/undo'])
})

test('没有对局时读盘与落子都给出可读原因', async () => {
  const { call, openSession } = harness()
  const { agent } = openSession()
  await assert.rejects(() => call(agent, { action: 'board' }), /还没有对局/)
  await assert.rejects(() => call(agent, { action: 'move', cell: 'H8' }), /还没有对局/)
})

test('新局由用户先行', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  const value = await call(agent, { action: 'new_game' })
  assert.equal(value.status, 'playing')
  assert.equal(value.turn, 'human')
  assert.equal(value.moveCount, 0)
  assert.equal(value.action, 'new_game')
  assert.match(value.board, /A B C D E F G H I J K L M N O/)
})

test('AI 抢先落子被拒，用户落子后轮到 AI', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  assert.equal((await newGame(route)).game?.turn, 'human')
  await assert.rejects(() => call(agent, { action: 'move', cell: 'H8' }), /不是 AI 落子/)

  const moved = await userMove(route, 'H8')
  assert.equal(moved.ok, true)
  assert.equal(moved.game?.turn, 'ai')
  assert.equal(moved.game?.moveCount, 1)

  const answered = await call(agent, { action: 'move', cell: 'H9' })
  assert.equal(answered.turn, 'human')
  assert.equal(answered.moveCount, 2)
  assert.equal(answered.lastMove, 'H9')
})

test('交接消息不携带棋盘快照，只要求模型现读', async () => {
  const { route, openSession, followups } = harness()
  openSession()
  await newGame(route)
  await userMove(route, 'D4')
  assert.equal(followups.length, 1)
  const { message } = must(followups[0], '交接消息')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'gomoku')
  assert.equal(message.source.cell, 'D4')
  assert.equal(message.source.seq, 1, '记录要带落子序号，重放不依赖日志顺序')
  const text = message.content[0]?.text ?? ''
  assert.match(text, /action="board"/, '应要求模型现读局面')
  assert.doesNotMatch(text, /D4/, '不能把上一手坐标写进消息，模型会据此判断过期局面')
  assert.doesNotMatch(text, /A B C D E F G H I J K L M N O/, '不能携带棋盘网格')
})

test('重复落子与越界坐标被拒，棋盘不变', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'D4')
  await call(agent, { action: 'move', cell: 'E5' })

  const occupied = await userMove(route, 'D4')
  assert.equal(occupied.ok, false)
  assert.match(occupied.message ?? '', /已经有棋子/)

  const outside = await userMove(route, 'Z9')
  assert.equal(outside.ok, false)
  assert.equal(outside.code, 'BAD_CELL')

  const state = await payloadOf(await route('/api/gomoku/state?sessionId=s1'))
  assert.equal(state.game?.moveCount, 2)
})

test('没有运行中的会话时路由返回 404', async () => {
  const { route } = harness()
  const state = await route('/api/gomoku/state?sessionId=missing')
  assert.equal(state.status, 404)
  assert.equal((await payloadOf(state)).code, 'SESSION_NOT_LIVE')
  assert.equal((await route('/api/gomoku/new', { method: 'POST', body: JSON.stringify({ sessionId: 'missing' }) })).status, 404)
})

test('日志重放：无缓存时按会话事件恢复同一局', async () => {
  const { route, openSession } = harness()
  const { events } = openSession()
  await newGame(route)
  const first = await userMove(route, 'A1')
  const gameId = must(first.game, '开局结果').gameId
  events.push({
    type: 'user/message',
    data: { source: { kind: 'gomoku', action: 'move', gameId, humanFirst: true, cell: 'A1', color: 1 } },
  })

  const fresh = harness()
  const { agent } = fresh.openSession()
  agent.session.snapshotEvents = () => events
  const value = await fresh.call(agent, { action: 'board' })
  assert.equal(value.gameId, gameId)
  assert.equal(value.moveCount, 1)
  assert.equal(value.turn, 'ai')
})

test('日志顺序不等于落子顺序时按序号重放', async () => {
  const fresh = harness()
  const { agent } = fresh.openSession()
  const gameId = 'g-late-delivery'
  const events: SessionEventLike[] = []
  agent.session.snapshotEvents = () => events
  const fromUser = (cell: string, color: number, seq: number): SessionEventLike => ({
    type: 'user/message',
    data: { source: { kind: 'gomoku', action: 'move', gameId, humanFirst: true, seq, cell, color } },
  })
  const fromTool = (cell: string, color: number, seq: number): SessionEventLike => ({
    type: 'tool/result',
    data: { meta: { gomoku: { action: 'move', gameId, humanFirst: true, seq, cell, color } } },
  })
  // 第三手的用户消息经 followup 排队，直到第四手之后才写进日志。
  events.push(fromUser('A1', 1, 1), fromTool('B2', 2, 2), fromTool('D4', 2, 4), fromUser('C3', 1, 3))
  const value = await fresh.call(agent, { action: 'board' })
  assert.equal(value.moveCount, 4, '按日志顺序重放会丢掉 D4')
  assert.equal(value.lastMove, 'D4')
  assert.equal((value.board.match(/x/g) ?? []).length, 2)
  assert.equal((value.board.match(/o/g) ?? []).length, 2)
})

test('旧日志没有序号时按轮流落子修复被推迟的用户消息', async () => {
  const fresh = harness()
  const { agent } = fresh.openSession()
  const gameId = 'g-legacy'
  const events: SessionEventLike[] = []
  agent.session.snapshotEvents = () => events
  const fromUser = (cell: string, color: number): SessionEventLike => ({
    type: 'user/message',
    data: { source: { kind: 'gomoku', action: 'move', gameId, humanFirst: true, cell, color } },
  })
  const fromTool = (cell: string, color: number): SessionEventLike => ({
    type: 'tool/result',
    data: { meta: { gomoku: { action: 'move', gameId, humanFirst: true, cell, color } } },
  })
  // 用户的 G10 经队列投递，直到 AI 的 F11 之后才写进日志。
  events.push(
    fromUser('H8', 1), fromTool('I9', 2),
    fromUser('I8', 1), fromTool('J8', 2),
    fromTool('F11', 2), fromUser('G10', 1),
  )
  const value = await fresh.call(agent, { action: 'board' })
  assert.equal(value.moveCount, 6, '按日志顺序会拒绝 F11')
  assert.equal(value.lastMove, 'F11')
  assert.equal(value.turn, 'human')
})

test('工具结果的 meta 记录 AI 落子，供重放使用', async () => {
  const { tool, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'C3')
  const args: ToolArgs = { action: 'move', cell: 'D5' }
  const value = await tool.execute(args, { agent })
  const presentationMeta = must(tool.output.presentationMeta, '工具结果的 presentationMeta')
  const meta = presentationMeta(args, value) as { gomoku: Record<string, unknown> }
  assert.equal(meta.gomoku['action'], 'move')
  assert.equal(meta.gomoku['cell'], 'D5')
  assert.equal(meta.gomoku['color'], value.playedColor)
  assert.equal(meta.gomoku['gameId'], value.gameId)
  assert.equal(meta.gomoku['seq'], value.moveCount)
  const shown = tool.output.render(args, value)
  assert.equal(shown[0]?.type, 'text')
  assert.match(shown[0]?.text ?? '', /D5/)
  assert.doesNotMatch(shown[0]?.text ?? '', /gameId/)
})

test('棋谱只列坐标，黑方在前、白方在后', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  // 每两手一组；白棋还没走时只列黑棋。
  const empty = await call(agent, { action: 'board' })
  assert.equal(empty.record, '', '开局没有棋谱')

  await userMove(route, 'C3')
  const afterOne = await call(agent, { action: 'board' })
  assert.equal(afterOne.record, '1.C3', '单手时只列黑棋，不补占位符')

  await call(agent, { action: 'move', cell: 'D5' })
  await userMove(route, 'E7')
  await call(agent, { action: 'move', cell: 'F9' })
  const value = await call(agent, { action: 'board' })
  assert.equal(value.record, '1.C3 D5 2.E7 F9')
  assert.equal(value.record.split(' ').length, 4, '每手一个坐标，次序即颜色')
})

test('棋谱不含任何连珠或威胁分析', async () => {
  const { call, route, openSession, tool } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'C3')
  await call(agent, { action: 'move', cell: 'D5' })
  const value = await call(agent, { action: 'board' })
  const args: ToolArgs = { action: 'board' }
  const text = tool.output.render(args, value)[0]?.text ?? ''
  // 只呈现棋盘与棋谱；连珠数、活三、威胁等判断属于下棋本身，插件不算。
  assert.match(text, /棋谱：1\.C3 D5/)
  for (const word of ['活三', '活四', '冲四', '威胁', '连珠', '必胜']) {
    assert.equal(text.includes(word), false, `不应包含「${word}」这类分析`)
  }
  assert.deepEqual(Object.keys(value).sort(), [
    'action', 'board', 'gameId', 'humanFirst', 'lastMove', 'moveCount', 'playedColor', 'record', 'status', 'summary', 'turn',
  ])
})

test('五连时落子结束对局并在结果里说明', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  const script: readonly (readonly [string, string | undefined])[] = [
    ['A1', 'H15'], ['B1', 'I15'], ['C1', 'J15'], ['D1', 'K15'], ['E1', undefined],
  ]
  for (const [human, ai] of script) {
    const moved = await userMove(route, human)
    assert.equal(moved.ok, true, `应接受 ${human}：${moved.message ?? ''}`)
    if (ai === undefined) {
      assert.equal(moved.game?.status, 'human-win')
      break
    }
    assert.equal((await call(agent, { action: 'move', cell: ai })).status, 'playing')
  }
  const value = await call(agent, { action: 'board' })
  assert.equal(value.status, 'human-win')
  assert.equal(value.turn, 'over')
  assert.match(value.summary, /用户五连获胜/)
})

/**
 * 让用户在这一局里五连获胜。
 * @param route - 替身路由调用器。
 * @param call - 替身工具调用器。
 * @param agent - 调用方 Agent。
 */
async function letUserWin(route: Harness['route'], call: Harness['call'], agent: AgentLike): Promise<void> {
  const script: readonly (readonly [string, string])[] = [['A1', 'H15'], ['B1', 'I15'], ['C1', 'J15'], ['D1', 'K15']]
  for (const [human, ai] of script) {
    await userMove(route, human)
    await call(agent, { action: 'move', cell: ai })
  }
  const won = await userMove(route, 'E1')
  assert.equal(won.game?.status, 'human-win')
}

test('没有上一局时用户先手', async () => {
  const { route, openSession } = harness()
  openSession()
  const game = await newGame(route)
  assert.equal(game.game?.humanColor, 1)
  assert.equal(game.game?.turn, 'human')
})

test('用户赢了上一局后由 AI 先手', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await letUserWin(route, call, agent)

  const next = await newGame(route)
  assert.equal(next.game?.humanColor, 2, '用户改执白')
  assert.equal(next.game?.aiColor, 1)
  assert.equal(next.game?.turn, 'ai', 'AI 执黑先行')
})

test('AI 赢了上一局后仍由用户先手', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  // AI 在第一行铺 A1–D1，用户在 A 列铺 A5–A8，最后 AI 补 E1 成五。
  const script: readonly (readonly [string, string])[] = [['A5', 'A1'], ['A6', 'B1'], ['A7', 'C1'], ['A8', 'D1']]
  for (const [human, ai] of script) {
    await userMove(route, human)
    await call(agent, { action: 'move', cell: ai })
  }
  await userMove(route, 'N15')
  assert.equal((await call(agent, { action: 'move', cell: 'E1' })).status, 'ai-win')

  const next = await newGame(route)
  assert.equal(next.game?.humanColor, 1, '用户仍执黑')
  assert.equal(next.game?.turn, 'human')
})

test('AI 先手的新局会把回合交给模型', async () => {
  const { call, route, openSession, followups } = harness()
  const { agent } = openSession()
  await newGame(route)
  await letUserWin(route, call, agent)

  const before = followups.length
  await newGame(route)
  assert.equal(followups.length, before + 1, 'AI 先手时插件要自己发起回合')
  const text = must(followups[followups.length - 1], '交接消息').message.content[0]?.text ?? ''
  assert.match(text, /执黑先行/)
  assert.match(text, /上一局用户获胜/, '来由要如实说明是用户赢了，不能写成 AI 赢了')
  assert.doesNotMatch(text, /上一局你赢了/, 'AI 是输的一方，不能声称自己赢了上一局')
  assert.match(text, /action="board"/)
  assert.doesNotMatch(text, /A B C D E F G H I J K L M N O/, '同样不携带棋盘')
})

test('上一局没下完时按用户先手', async () => {
  const { route, openSession } = harness()
  openSession()
  await newGame(route)
  await userMove(route, 'H8')
  const next = await newGame(route)
  assert.equal(next.game?.humanColor, 1)
  assert.equal(next.game?.turn, 'human')
})

test('交接失败时棋盘已更新并如实报告', async () => {
  const { route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  agent.followup = () => {
    throw new Error('inbox closed')
  }
  const moved = await userMove(route, 'H8')
  assert.equal(moved.ok, false)
  assert.equal(moved.code, 'HANDOVER_FAILED')
  assert.match(moved.message ?? '', /inbox closed/)
  assert.equal(moved.game?.moveCount, 1, '这一手仍然算数')
})

test('落子被拒时连当前局面一起返回，模型不必再读一次', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'D4')
  await call(agent, { action: 'move', cell: 'E5' })
  await userMove(route, 'F6')
  await assert.rejects(
    () => call(agent, { action: 'move', cell: 'E5' }),
    (error: Error) => {
      assert.match(error.message, /已经有棋子/)
      assert.match(error.message, /当前局面（第 3 手/, '应带回手数')
      assert.match(error.message, /A B C D E F G H I J K L M N O/, '应带回棋盘网格')
      return true
    },
  )
})

test('插件卸载时释放已注册的副作用', () => {
  const { disposers } = harness()
  assert.equal(disposers.length > 0, true)
  for (const dispose of disposers) assert.equal(typeof dispose, 'function')
})

test('用户请求悔棋会先问 AI，不立即生效', async () => {
  const { call, route, openSession, followups } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })
  await userMove(route, 'H9')

  const before = followups.length
  const asked = await undo(route, 'request')
  assert.equal(asked.ok, true)
  assert.equal(asked.game?.moveCount, 3, '请求阶段不动棋盘')
  assert.equal(asked.game?.undoRequest?.requester, 'human')
  assert.equal(followups.length, before + 1, '要问 AI')
  const text = must(followups[followups.length - 1], '裁决请求').message.content[0]?.text ?? ''
  assert.match(text, /用户请求悔棋/)
  assert.match(text, /decision="accept"/)
  assert.match(text, /A B C D E F G H I J K L M N O/, '裁决需要看到局面')
})

test('AI 同意悔棋后回到用户的回合', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })
  await userMove(route, 'H9')
  await undo(route, 'request')

  const accepted = await call(agent, { action: 'undo', decision: 'accept' })
  assert.equal(accepted.undone, true)
  assert.equal(accepted.keep, 2)
  assert.equal(accepted.moveCount, 2)
  assert.equal(accepted.turn, 'human', '悔棋后轮到请求方')
  const state = await payloadOf(await route('/api/gomoku/state?sessionId=s1'))
  assert.equal(state.game?.undoRequest, undefined, '请求已清掉')
  assert.equal(state.game?.moveCount, 2)
})

test('AI 拒绝悔棋后局面不变', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })
  await userMove(route, 'H9')
  await undo(route, 'request')

  const rejected = await call(agent, { action: 'undo', decision: 'reject' })
  assert.equal(rejected.moveCount, 3, '局面保持不变')
  assert.equal(rejected.turn, 'ai')
  const state = await payloadOf(await route('/api/gomoku/state?sessionId=s1'))
  assert.equal(state.game?.undoRequest, undefined)
  assert.equal(state.game?.moveCount, 3)
})

test('用户不能替 AI 批准自己的请求', async () => {
  const { route, openSession } = harness()
  openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await undo(route, 'request')
  const wrong = await undo(route, 'accept')
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'UNDO_NOT_YOURS')
})

test('AI 请求悔棋时由用户批准', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })

  const asked = await call(agent, { action: 'undo', decision: 'request' })
  assert.equal(asked.undoRequest?.requester, 'ai')
  const state = await payloadOf(await route('/api/gomoku/state?sessionId=s1'))
  assert.equal(state.game?.undoRequest?.requester, 'ai')

  const accepted = await undo(route, 'accept')
  assert.equal(accepted.ok, true)
  assert.equal(accepted.game?.moveCount, 1, '撤一手回到 AI 的回合')
  assert.equal(accepted.game?.turn, 'ai')
})

test('AI 不能自己批准自己的请求', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })
  await call(agent, { action: 'undo', decision: 'request' })
  await assert.rejects(() => call(agent, { action: 'undo', decision: 'accept' }), /由用户决定/)
})

test('没有可撤的手时不能请求悔棋', async () => {
  const { route, openSession } = harness()
  openSession()
  await newGame(route)
  const refused = await undo(route, 'request')
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'UNDO_UNAVAILABLE')
})

test('忽略悔棋请求直接落子会让请求作废', async () => {
  const { call, route, openSession } = harness()
  const { agent } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })
  await call(agent, { action: 'undo', decision: 'request' })
  assert.equal((await payloadOf(await route('/api/gomoku/state?sessionId=s1'))).game?.undoRequest?.requester, 'ai')

  // 用户不理会请求，照常落子。
  await userMove(route, 'H9')
  const state = await payloadOf(await route('/api/gomoku/state?sessionId=s1'))
  assert.equal(state.game?.undoRequest, undefined, '落子后请求不再挂着')

  const refused = await undo(route, 'accept')
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'UNDO_NONE')
})

test('悔棋记录进日志并能重放', async () => {
  const { call, route, openSession, tool } = harness()
  const { agent, events } = openSession()
  await newGame(route)
  await userMove(route, 'H8')
  await call(agent, { action: 'move', cell: 'I9' })
  await userMove(route, 'H9')
  const gameId = (await payloadOf(await route('/api/gomoku/state?sessionId=s1'))).game?.gameId ?? ''
  events.push(
    { type: 'user/message', data: { source: { kind: 'gomoku', action: 'move', gameId, humanFirst: true, seq: 1, cell: 'H8', color: 1 } } },
    { type: 'tool/result', data: { meta: { gomoku: { action: 'move', gameId, humanFirst: true, seq: 2, cell: 'I9', color: 2 } } } },
    { type: 'user/message', data: { source: { kind: 'gomoku', action: 'move', gameId, humanFirst: true, seq: 3, cell: 'H9', color: 1 } } },
  )
  await undo(route, 'request')
  const accepted = await call(agent, { action: 'undo', decision: 'accept' })
  const projection = must(tool.output.presentationMeta, 'presentationMeta')
  const meta = (projection({ action: 'undo', decision: 'accept' }, accepted) as { gomoku: Record<string, unknown> }).gomoku
  assert.equal(meta['action'], 'undo')
  assert.equal(meta['keep'], 2)
  assert.equal(meta['seq'], 4, '悔棋自己占一个序号')
  events.push({ type: 'tool/result', data: { meta: { gomoku: meta } } })

  const fresh = harness()
  const { agent: revived } = fresh.openSession()
  revived.session.snapshotEvents = () => events
  const value = await fresh.call(revived, { action: 'board' })
  assert.equal(value.moveCount, 2, '重放后应保留悔棋结果')
  assert.equal(value.turn, 'human')
})
