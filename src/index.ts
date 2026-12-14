/**
 * 五子棋插件的 Host 半。
 *
 * 一局棋活在它所在会话的日志里：用户落子写成一条 `gomoku` 来源的用户消息，
 * AI 落子写在 `gomoku` 工具结果的 `meta` 里，两边都按落子顺序可重放。
 * 内存里的对局只是缓存，Host 重启或会话恢复后按日志重建。
 *
 * 违例与胜负由 engine.ts 判定，界面落子和工具落子走同一条路径。
 */
import {
  BLACK, WHITE, FAULTS, applyMove, cellLabel, createGame, describeLastMove, describeStatus,
  keepAfterUndo, renderBoard, undoTo, viewOf,
  type Actor, type FaultCode, type Game, type GameStatus, type GameView, type Move,
  type MoveRejection, type MoveResult, type Stone,
} from './engine.ts'

/** 插件名，与包名一致。 */
export const name = 'dsh-gomoku'

/** 依赖：工具注册表、Host 认证路由、Agent 注册表（用它的会话与唤醒能力）。 */
export const inject = ['tools', 'connection', 'agents']

const ROUTE_STATE = '/api/gomoku/state'
const ROUTE_MOVE = '/api/gomoku/move'
const ROUTE_NEW = '/api/gomoku/new'
const ROUTE_UNDO = '/api/gomoku/undo'
const HUMAN: Actor = 'human'
const AI: Actor = 'ai'

/** 落子记录在会话日志里的来源标记。 */
const SOURCE_KIND = 'gomoku'

/** 工具接受的动作。 */
type ToolAction = 'move' | 'board' | 'new_game' | 'undo'

/** 一段模型可见的文本块。 */
interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/**
 * 一条日志里的落子记录。
 *
 * 用户落子把它放在 `user/message` 的 `source` 上，AI 落子放在 `tool/result` 的 `meta.gomoku` 上；
 * 两种位置读出来的字段相同，因此重放只认这一个形状。
 */
interface GameRecord {
  readonly action: 'new' | 'move' | 'undo'
  readonly gameId: string
  readonly humanFirst: boolean
  /**
   * 这一手在对局里的序号：开局为 0，落子为 1 起的第几手。
   *
   * 日志顺序不等于落子顺序。用户的消息经 `followup` 排队，要等 Agent 的下一个回合才写进日志，
   * 而工具结果立刻写；在 AI 回合进行中落的子因此会排到那一手之后。重放按本字段排序而不是按日志顺序。
   */
  readonly seq?: number
  readonly cell?: string
  readonly color?: Stone
  /** 悔棋记录要保留的手数；只对 `action: 'undo'` 有效。 */
  readonly keep?: number
}

/** 待批准的悔棋请求。 */
interface UndoRequest {
  readonly requester: Actor
  /** 批准后要保留的手数，请求时按当时的局面算好。 */
  readonly keep: number
  readonly moveCount: number
}

/** 悔棋请求被拒的原因，与落子违例分开，因为两者的处理方式不同。 */
interface UndoRejection {
  readonly ok: false
  readonly code: 'NO_GAME' | 'UNDO_PENDING' | 'UNDO_UNAVAILABLE'
  readonly message: string
}

/**
 * 落在用户消息来源上的记录，多带一个来源标识。
 *
 * `action` 比 {@link GameRecord} 多一个 `undo_request`：悔棋请求要交给模型裁决，
 * 但请求本身不是棋局记录，重放时按未知动作忽略。
 */
interface TurnSource extends Omit<GameRecord, 'action'> {
  readonly kind: typeof SOURCE_KIND
  readonly action: GameRecord['action'] | 'undo_request'
}

/** 插件向 Agent 投递的上下文消息。 */
export interface OutboundMessage {
  readonly role: 'user'
  readonly id: string
  readonly content: readonly TextBlock[]
  readonly source: TurnSource
}

/** 本插件从会话事件里读取的字段。 */
export interface SessionEventLike {
  readonly type: string
  readonly data?: unknown
}

/** 本插件从 Agent 读取的会话与唤醒能力。 */
export interface AgentLike {
  readonly session: {
    readonly id: string
    snapshotEvents(): readonly SessionEventLike[]
  }
  followup(message: OutboundMessage): void
}

/** 工具调用参数。 */
export interface ToolArgs {
  readonly action: ToolAction
  readonly cell?: string
  /** `undo` 时表示：`request` 发起请求，`accept` 同意对方的请求，`reject` 拒绝。 */
  readonly decision?: 'request' | 'accept' | 'reject'
}

/** 工具返回值。 */
export interface ToolValue {
  readonly status: GameStatus
  readonly turn: Actor | 'over'
  readonly moveCount: number
  readonly lastMove: string
  readonly board: string
  /**
   * 棋谱：按落子顺序列出坐标，黑方在前、白方在后，如 `1.H8 I9 2.H9 J8`。
   *
   * 只罗列棋盘上有什么，不算连珠、活三或威胁——那些判断属于下棋本身。
   * 用途是免去从文本棋盘里数空格和做字母换行号的换算。
   */
  readonly record: string
  readonly summary: string
  readonly action: ToolAction
  readonly gameId: string
  readonly humanFirst: boolean
  readonly playedColor: Stone | 0
  /** 未决的悔棋请求；没有时省略。 */
  readonly undoRequest?: UndoRequest
  /** 悔棋是否已被同意并生效。 */
  readonly undone?: boolean
  /** 悔棋记录在日志里的序号；只在 `undone` 为真时有意义。 */
  readonly seq?: number
  /** 悔棋后保留的手数；只在 `undone` 为真时有意义。 */
  readonly keep?: number
}

/** 工具定义中本插件使用的那部分。 */
export interface ToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly host?: 'independent'
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: ToolArgs, value: ToolValue): readonly TextBlock[]
    presentationMeta?(args: ToolArgs, value: ToolValue): Record<string, unknown>
  }
  presentCall?(args: ToolArgs): Record<string, unknown>
  execute(args: ToolArgs, exec: { readonly agent?: AgentLike }): Promise<ToolValue>
}

/** 一条 Host 认证路由。 */
export interface RouteDefinitionLike {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'buffered'
  fetch(request: Request): Promise<Response>
}

/** 插件使用的 Host 服务表面。 */
export interface HostContext {
  effect(callback: () => (() => void) | void, label?: string): () => void
  on(event: 'agent/disposed', listener: (payload: { readonly agent: AgentLike }) => void): () => void
  readonly tools: { register(definition: ToolDefinitionLike): () => void }
  readonly connection: { readonly fetch: { register(route: RouteDefinitionLike): () => void } }
  readonly agents: { get(id: string): AgentLike | undefined }
}

/**
 * 生成 JSON 响应。
 * @param body - 要序列化的响应体。
 * @param status - HTTP 状态码。
 * @returns 禁止缓存的 JSON 响应。
 */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * 把未知值收窄成普通对象。
 * @param value - 来自会话日志、HTTP 请求体或工具参数的未知值。
 * @returns 非数组的对象记录，否则 undefined。
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * 读取 POST 的 JSON 对象请求体。
 * @param request - 进来的 HTTP 请求。
 * @returns 解析出的对象；空请求体或非法 JSON 按空对象处理，由后续校验给出具体原因。
 */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await request.json()
    return asRecord(parsed) ?? {}
  } catch {
    // 空请求体与非法 JSON 都落到“没有字段”，调用方会报告缺哪个字段。
    return {}
  }
}

/**
 * 把日志里的一段原始对象解析成落子记录。
 * @param raw - 可能是 `source` 或 `meta.gomoku` 的对象。
 * @returns 字段齐全的落子记录，缺字段或类型不符时 null。
 */
function parseRecord(raw: Record<string, unknown> | undefined): GameRecord | null {
  if (raw === undefined) return null
  const gameId = raw['gameId']
  const action = raw['action']
  if (typeof gameId !== 'string' || (action !== 'new' && action !== 'move' && action !== 'undo')) return null
  const humanFirst = raw['humanFirst'] !== false
  const rawSeq = raw['seq']
  const seq = typeof rawSeq === 'number' && Number.isInteger(rawSeq) && rawSeq >= 0 ? rawSeq : undefined
  if (action === 'new') return seq === undefined ? { action, gameId, humanFirst } : { action, gameId, humanFirst, seq }
  if (action === 'undo') {
    const keep = raw['keep']
    if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 0) return null
    return seq === undefined
      ? { action, gameId, humanFirst, keep }
      : { action, gameId, humanFirst, seq, keep }
  }
  const cell = raw['cell']
  const color = raw['color']
  if (typeof cell !== 'string' || (color !== BLACK && color !== WHITE)) return null
  return seq === undefined
    ? { action, gameId, humanFirst, cell, color }
    : { action, gameId, humanFirst, seq, cell, color }
}

/**
 * 从一条会话事件里取出落子记录。
 * @param event - 会话事件；用户落子看 `source`，AI 落子看 `meta.gomoku`。
 * @returns 落子记录，与本插件无关的事件返回 null。
 */
function recordOf(event: SessionEventLike): GameRecord | null {
  const data = asRecord(event.data)
  if (data === undefined) return null
  if (event.type === 'user/message') {
    const source = asRecord(data['source'])
    return source?.['kind'] === SOURCE_KIND ? parseRecord(source) : null
  }
  if (event.type === 'tool/result') {
    return parseRecord(asRecord(asRecord(data['meta'])?.['gomoku']))
  }
  return null
}

/**
 * 把一局的记录排成落子顺序。
 *
 * 全部记录都带 `seq` 时按 `seq` 排序并按序号去重；只要有记录缺序号（旧版本写入的日志），
 * 就退回按轮流落子修复顺序。
 * @param records - 同一局的记录，按日志顺序。
 * @returns 可以依次重放的记录。
 */
function orderRecords(records: readonly GameRecord[]): readonly GameRecord[] {
  const sequenced: { readonly seq: number; readonly record: GameRecord }[] = []
  for (const record of records) {
    if (record.seq === undefined) return repairOrder(records)
    sequenced.push({ seq: record.seq, record })
  }
  sequenced.sort((left, right) => left.seq - right.seq)
  const bySeq = new Map<number, GameRecord>()
  for (const entry of sequenced) if (!bySeq.has(entry.seq)) bySeq.set(entry.seq, entry.record)
  return [...bySeq.values()]
}

/**
 * 按轮流落子的不变量修复缺少序号的记录顺序。
 *
 * 用户消息经队列投递，可能排到之后那一手 AI 落子后面。黑棋先行、双方严格交替，
 * 所以能按颜色挑出真正轮到的那一手，把抢跑的记录挂起，等轮到它的颜色再补回去。
 * 无法安置的记录（例如没有颜色的开局记录）会被丢弃，重建时另行处理。
 * @param records - 同一局的记录，按日志顺序。
 * @returns 按落子顺序排列的记录。
 */
function repairOrder(records: readonly GameRecord[]): readonly GameRecord[] {
  const queue = [...records]
  const pending: GameRecord[] = []
  const ordered: GameRecord[] = []
  let index = 0
  let turn: Stone = BLACK
  for (;;) {
    const held = pending.findIndex((record) => record.color === turn)
    if (held >= 0) {
      ordered.push(...pending.splice(held, 1))
      turn = turn === BLACK ? WHITE : BLACK
      continue
    }
    let found = -1
    for (let probe = index; probe < queue.length; probe += 1) {
      if (queue[probe]?.color === turn) {
        found = probe
        break
      }
    }
    if (found < 0) return ordered
    for (let probe = index; probe < found; probe += 1) {
      const skipped = queue[probe]
      if (skipped !== undefined) pending.push(skipped)
    }
    const taken = queue[found]
    if (taken !== undefined) ordered.push(taken)
    index = found + 1
    turn = turn === BLACK ? WHITE : BLACK
  }
}

/**
 * 按会话语义重建对局。
 * @param session - 该 Agent 的会话。
 * @returns 日志里的最后一局，没有对局时 null。
 */
function rebuild(session: AgentLike['session']): Game | null {
  const records: GameRecord[] = []
  for (const event of session.snapshotEvents()) {
    const record = recordOf(event)
    if (record !== null) records.push(record)
  }
  const last = records[records.length - 1]
  if (last === undefined) return null
  const mine = records.filter((record) => record.gameId === last.gameId)
  const opening = mine.find((record) => record.action === 'new') ?? mine[0]!
  let state = createGame({ gameId: last.gameId, humanFirst: opening.humanFirst })
  for (const record of orderRecords(mine)) {
    if (record.action === 'undo' && record.keep !== undefined) {
      // 悔棋保留手数可能超过当时的实际手数（旧日志或重复记录），取小值保证重放不中断。
      state = undoTo(state, Math.min(record.keep, state.moves.length))
      continue
    }
    if (record.action !== 'move' || record.cell === undefined || record.color === undefined) continue
    const result = applyMove(state, record.cell, record.color)
    if (result.ok) state = result.game
  }
  return state
}

/**
 * 面向浏览器的对局视图。
 * @param game - 当前对局或 null。
 * @returns 没有对局时 null。
 */
function viewOrNull(game: Game | null): GameView | null {
  return game === null ? null : viewOf(game)
}

/**
 * 组装面向模型的工具结果。
 * @param game - 落子之后的对局。
 * @param action - 触发本次结果的工具动作。
 * @returns 工具返回值；落子记录字段另存到结果 meta，可见文本只取 summary 与 board。
 */
function valueOf(game: Game, action: ToolAction, extra: Partial<ToolValue> = {}): ToolValue {
  const last = game.moves[game.moves.length - 1]
  return {
    status: game.status,
    turn: game.status === 'playing' ? (game.turn === game.humanColor ? HUMAN : AI) : 'over',
    moveCount: game.moves.length,
    lastMove: last === undefined ? '' : cellLabel(last.row, last.col),
    board: renderBoard(game),
    record: renderRecord(game),
    summary: `${describeLastMove(game)}${describeStatus(game)}`,
    action,
    gameId: game.gameId,
    humanFirst: game.humanFirst,
    playedColor: action === 'move' ? game.aiColor : 0,
    ...extra,
  }
}

/**
 * 把落子排成棋谱：一句话看完整盘，不必再数棋盘上的空格。
 *
 * 黑方先行，因此第 1 手必是黑棋；每两手一组（黑、白），白棋缺席时只写黑棋。
 * @param game - 当前对局。
 * @returns 形如 `1.H8 I9 2.H9 J8` 的棋谱，没有落子时为空串。
 */
function renderRecord(game: Game): string {
  const parts: string[] = []
  for (let index = 0; index < game.moves.length; index += 2) {
    const black = game.moves[index]
    const white = game.moves[index + 1]
    if (black === undefined) break
    const pair = white === undefined
      ? cellLabel(black.row, black.col)
      : `${cellLabel(black.row, black.col)} ${cellLabel(white.row, white.col)}`
    parts.push(`${index / 2 + 1}.${pair}`)
  }
  return parts.join(' ')
}

/**
 * 渲染工具结果里模型看到的文本。
 * @param value - 工具返回值。
 * @returns 摘要、文本棋盘，以及棋谱。
 */
function renderValue(value: ToolValue): readonly TextBlock[] {
  return [{ type: 'text', text: `${value.summary}\n\n${value.board}\n\n棋谱：${value.record}` }]
}

/** 工具的 JSON Schema。 */
const TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['move', 'board', 'new_game', 'undo'],
      description: 'move places one of your stones; board reads the current position; new_game starts a fresh game; undo asks to take back moves or answers the other side\'s request.',
    },
    cell: {
      type: 'string',
      description: 'Required by move. Board coordinate as a column letter followed by a row number, 1-based: A1 is the top-left, O15 the bottom-right.',
    },
    decision: {
      type: 'string',
      enum: ['request', 'accept', 'reject'],
      description: 'Required by undo. request asks the user to take back moves; accept or reject answers a request the user already made.',
    },
  },
  required: ['action'],
  additionalProperties: false,
}

/** 工具返回值的 JSON Schema。 */
const TOOL_OUTPUT: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['playing', 'human-win', 'ai-win', 'draw'] },
    turn: { type: 'string', enum: ['human', 'ai', 'over'] },
    moveCount: { type: 'integer' },
    lastMove: { type: 'string' },
    board: { type: 'string' },
    record: { type: 'string' },
    summary: { type: 'string' },
    action: { type: 'string', enum: ['move', 'board', 'new_game', 'undo'] },
    gameId: { type: 'string' },
    humanFirst: { type: 'boolean' },
    playedColor: { type: 'integer' },
    undone: { type: 'boolean' },
    undoRequest: {
      type: 'object',
      properties: {
        requester: { type: 'string', enum: ['human', 'ai'] },
        keep: { type: 'integer' },
        moveCount: { type: 'integer' },
      },
      required: ['requester', 'keep', 'moveCount'],
      additionalProperties: false,
    },
  },
  required: ['status', 'turn', 'moveCount', 'lastMove', 'board', 'record', 'summary', 'action', 'gameId', 'humanFirst', 'playedColor'],
  additionalProperties: false,
}

const TOOL_DESCRIPTION = [
  'Play gomoku (five in a row) against the user in this session. The board is 15×15; you play one color, the user the other, and five consecutive stones in any direction win.',
  'The user places stones by clicking the board above the composer, which hands you the turn: call action="board" to read the live position before deciding, then move.',
  'action="move" needs cell, e.g. C7. Rejected moves return the reason and the unchanged board; you may then try another cell.',
  'action="new_game" starts a fresh game and hands you the turn when you play black. The side that lost the previous game moves first; with no previous game the user moves first.',
  'action="undo" takes back moves with the other side\'s consent: decision="request" asks the user, decision="accept" or decision="reject" answers a request the user made. An accepted undo rewinds to the requester\'s turn, so it removes one or two moves. Decide for yourself whether to accept; the tool tells you the position when you must answer.',
].join(' ')

/**
 * 注册工具、Host 路由与会话内对局的唤醒逻辑。
 * @param ctx - 插件上下文，携带 tools、connection 与 agents 服务。
 */
export function apply(ctx: HostContext): void {
  /** sessionId -> 对局缓存。 */
  const games = new Map<string, Game>()
  /** sessionId -> 未决的悔棋请求。只活在内存里：重启后请求消失，避免批准一个过期的局面。 */
  const undoRequests = new Map<string, UndoRequest>()
  const routes = ctx.connection.fetch

  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
    games.delete(agent.session.id)
    undoRequests.delete(agent.session.id)
  }))

  /**
   * 取当前会话的对局。
   * @param agent - 调用方 Agent。
   * @returns 缓存未命中时按日志重建；日志里没有对局时 null。
   */
  const gameFor = (agent: AgentLike): Game | null => {
    const id = agent.session.id
    const cached = games.get(id)
    if (cached !== undefined) return cached
    const rebuilt = rebuild(agent.session)
    if (rebuilt !== null) games.set(id, rebuilt)
    return rebuilt
  }

  /**
   * 开新局并替换当前会话的对局。
   *
   * 输的一方先手：上一局 AI 落败时这一局由 AI 执黑，其余情况（没有上一局、和局、
   * 上一局没下完）都按用户先手。
   * @param agent - 调用方 Agent。
   * @returns 新对局，以及开局的来由（谁输了上一局），供交接消息如实说明。
   */
  const startGame = (agent: AgentLike): { readonly game: Game; readonly intro: string } => {
    const previous = gameFor(agent)
    const humanFirst = previous?.status !== 'human-win'
    const game = createGame({ gameId: crypto.randomUUID(), humanFirst })
    games.set(agent.session.id, game)
    const intro = humanFirst
      ? '用户开了新对局。这一局用户执黑先行。'
      : '用户开了新对局。上一局用户获胜，这一局你执黑先行。'
    return { game, intro }
  }

  /**
   * 当前会话的落子唯一入口：用户与 AI 共用，颜色由调用方身份决定。
   * @param agent - 调用方 Agent。
   * @param actor - 谁在落子。
   * @param cell - 形如 D4 的标签，按未知值校验。
   * @returns 新的对局或违例。
   */
  const place = (agent: AgentLike, actor: Actor, cell: unknown): MoveResult => {
    const game = gameFor(agent)
    if (game === null) {
      return { ok: false, code: FAULTS.NO_GAME, message: '本会话还没有对局，请先开新局。' }
    }
    const color = actor === HUMAN ? game.humanColor : game.aiColor
    const result = applyMove(game, cell, color)
    if (!result.ok) return result
    games.set(agent.session.id, result.game)
    // 落了子就说明这次悔棋不再需要裁决，请求作废，避免它挂在一盘已经往下走的棋上。
    undoRequests.delete(agent.session.id)
    return result
  }

  /**
   * 轮到模型时通知它，但不携带任何局面快照。
   *
   * 这条消息可能排在模型正在进行的回合之后才被消费，而棋盘在那段时间里还会变；
   * 一旦消息里带棋盘，模型就会照着过期局面落子。所以消息只说明该谁走，
   * 局面一律让模型用 `action="board"` 现读。
   * @param agent - 要唤醒的 Agent。
   * @param game - 落子之后的对局。
   * @param intro - 这条消息的开场说明。
   */
  const handTurnToModel = (agent: AgentLike, game: Game, intro: string): void => {
    const last = game.moves[game.moves.length - 1]
    const record: GameRecord = last === undefined
      ? { action: 'new', gameId: game.gameId, humanFirst: game.humanFirst, seq: 0 }
      : {
          action: 'move',
          gameId: game.gameId,
          humanFirst: game.humanFirst,
          seq: game.moves.length,
          cell: cellLabel(last.row, last.col),
          color: last.color,
        }
    const text = [
      intro,
      '',
      game.status !== 'playing'
        ? `${describeStatus(game)}这局结束了，简短回应用户即可，不必再调用工具。`
        : '轮到你落子。请先调用 gomoku（action="board"）读取当前局面，再调用 action="move" 落子；这条消息不携带棋盘，避免你按过期局面判断。',
    ].join('\n')
    agent.followup({
      role: 'user',
      id: crypto.randomUUID(),
      content: [{ type: 'text', text }],
      source: { kind: SOURCE_KIND, ...record },
    })
  }

  /**
   * 悔棋本身：更新缓存并清掉未决请求，不负责写日志。
   *
   * 写日志的位置取决于谁批准：AI 批准走工具结果的 `meta`，用户批准走一条用户消息的 `source`。
   * 记录序号取 `game.step + 1`，因为 `moves.length` 会随悔棋变小，不能当序号用。
   * @param agent - 调用方 Agent。
   * @param game - 当前对局。
   * @param keep - 保留的手数。
   * @returns 悔棋后的对局。
   */
  const applyUndo = (agent: AgentLike, game: Game, keep: number): Game => {
    const undone = undoTo(game, keep)
    games.set(agent.session.id, undone)
    undoRequests.delete(agent.session.id)
    return undone
  }

  /**
   * 拼一条悔棋记录，供写日志的两条路径共用。
   * @param game - 悔棋之前的对局。
   * @param keep - 保留的手数。
   * @returns 带序号的悔棋记录。
   */
  const undoRecord = (game: Game, keep: number): GameRecord => ({
    action: 'undo',
    gameId: game.gameId,
    humanFirst: game.humanFirst,
    seq: game.step + 1,
    keep,
  })

  /**
   * 用户发起悔棋请求。
   * @param agent - 调用方 Agent。
   * @returns 请求结果；没有可撤的落子或已有未决请求时返回原因。
   */
  const requestUndoByHuman = (agent: AgentLike): { readonly ok: true; readonly game: Game } | UndoRejection => {
    const game = gameFor(agent)
    if (game === null) return { ok: false, code: 'NO_GAME', message: '本会话还没有对局，请先开新局。' }
    if (undoRequests.has(agent.session.id)) {
      return { ok: false, code: 'UNDO_PENDING', message: '已经有一个悔棋请求在等回复。' }
    }
    const keep = keepAfterUndo(game, HUMAN)
    if (keep === null) return { ok: false, code: 'UNDO_UNAVAILABLE', message: '还没有落子，没有可悔的棋。' }
    undoRequests.set(agent.session.id, { requester: HUMAN, keep, moveCount: game.moves.length })
    return { ok: true, game }
  }

  /**
   * 面向浏览器的对局视图，附带未决的悔棋请求。
   * @param agent - 目标 Agent。
   * @returns 没有对局时 null。
   */
  const viewFor = (agent: AgentLike): GameView | null => {
    const game = gameFor(agent)
    if (game === null) return null
    const request = undoRequests.get(agent.session.id)
    return request === undefined ? viewOf(game) : { ...viewOf(game), undoRequest: request }
  }

  /**
   * 请模型裁决一个悔棋请求，消息里带上当前局面，因为它必须据局面决定是否同意。
   * @param agent - 目标 Agent。
   * @param game - 当前对局。
   * @param keep - 批准后保留的手数。
   */
  const askModelToDecide = (agent: AgentLike, game: Game, keep: number): void => {
    const removed = game.moves.length - keep
    const text = [
      `用户请求悔棋：撤掉最近 ${removed} 手，回到第 ${keep} 手，然后由用户重下。`,
      '',
      '你可以同意，也可以拒绝。同意会让用户重新走这一手，拒绝则保持当前局面。',
      `请调用 gomoku：action="undo"，decision="accept" 同意，或 decision="reject" 拒绝。`,
      '',
      `当前局面（第 ${game.moves.length} 手）：`,
      renderBoard(game),
    ].join('\n')
    agent.followup({
      role: 'user',
      id: crypto.randomUUID(),
      content: [{ type: 'text', text }],
      // 请求本身不是落子，用重放会忽略的动作标记，避免重启后被当成一次悔棋。
      source: { kind: SOURCE_KIND, action: 'undo_request', gameId: game.gameId, humanFirst: game.humanFirst },
    })
  }

  /**
   * 模型侧的悔棋动作：自己发起请求，或裁决用户的请求。
   * @param agent - 调用方 Agent。
   * @param args - 工具参数，`decision` 决定具体行为。
   * @returns 悔棋后的工具结果，或说明请求已交给用户。
   * @throws Error 局面不允许该动作时，带上当前棋盘让模型一次调用就能改。
   */
  const undoByModel = (agent: AgentLike, args: ToolArgs): ToolValue => {
    const game = gameFor(agent)
    if (game === null) throw new Error('本会话还没有对局，用户可以在输入框上方的棋盘面板开新局。')
    const decision = args.decision
    if (decision === undefined) throw new Error('action="undo" 需要 decision：request、accept 或 reject。')

    if (decision === 'request') {
      const pending = undoRequests.get(agent.session.id)
      if (pending !== undefined) throw new Error(`已经有一个${pending.requester === HUMAN ? '用户' : 'AI'}的悔棋请求在等回复。`)
      const keep = keepAfterUndo(game, AI)
      if (keep === null) throw new Error('还没有落子，没有可悔的棋。')
      undoRequests.set(agent.session.id, { requester: AI, keep, moveCount: game.moves.length })
      return valueOf(game, 'undo', {
        undoRequest: { requester: AI, keep, moveCount: game.moves.length },
        summary: `你请求悔棋：撤掉最近 ${game.moves.length - keep} 手，回到第 ${keep} 手。等用户同意。${describeStatus(game)}`,
      })
    }

    const pending = undoRequests.get(agent.session.id)
    if (pending === undefined) throw new Error('当前没有待回复的悔棋请求。')
    if (pending.requester === AI) throw new Error('这个悔棋请求是你自己发起的，要由用户决定是否同意。')

    if (decision === 'reject') {
      undoRequests.delete(agent.session.id)
      return valueOf(game, 'undo', {
        summary: `你拒绝了用户的悔棋请求，局面保持不变。${describeStatus(game)}`,
      })
    }

    const undone = applyUndo(agent, game, pending.keep)
    return valueOf(undone, 'undo', {
      undone: true,
      seq: game.step + 1,
      keep: pending.keep,
      summary: `你同意了用户的悔棋请求，撤回到第 ${pending.keep} 手。${describeStatus(undone)}`,
    })
  }

  // ---- Host 路由：浏览器棋盘用 ----

  ctx.effect(() => routes.register({
    path: ROUTE_STATE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const sessionId = new URL(request.url).searchParams.get('sessionId') ?? ''
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) return json({ ok: false, code: 'SESSION_NOT_LIVE', message: '该会话当前不在运行。' }, 404)
      return json({ ok: true, game: viewFor(agent) })
    },
  }))

  ctx.effect(() => routes.register({
    path: ROUTE_MOVE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readBody(request)
      const sessionId = body['sessionId']
      const agent = typeof sessionId === 'string' ? ctx.agents.get(sessionId) : undefined
      if (agent === undefined) return json({ ok: false, code: 'SESSION_NOT_LIVE', message: '该会话当前不在运行。' }, 404)
      const placed = place(agent, HUMAN, body['cell'])
      if (!placed.ok) return json({ ok: false, code: placed.code, message: placed.message })
      const game = placed.game
      try {
        handTurnToModel(agent, game, '用户在棋盘上落子。')
      } catch (error) {
        // 这一手已经记进棋盘；交接失败时如实告诉界面，用户可以开新局重来。
        return json({
          ok: false,
          game: viewOf(game),
          code: 'HANDOVER_FAILED',
          message: `棋盘已更新，但没能把回合交给 AI：${error instanceof Error ? error.message : String(error)}`,
        })
      }
      return json({ ok: true, game: viewOf(game) })
    },
  }))

  ctx.effect(() => routes.register({
    path: ROUTE_NEW,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readBody(request)
      const sessionId = body['sessionId']
      const agent = typeof sessionId === 'string' ? ctx.agents.get(sessionId) : undefined
      if (agent === undefined) return json({ ok: false, code: 'SESSION_NOT_LIVE', message: '该会话当前不在运行。' }, 404)
      const { game, intro } = startGame(agent)
      if (game.turn !== game.humanColor) {
        // AI 先手：用户不走第一步，所以由插件自己把回合交给模型。
        try {
          handTurnToModel(agent, game, intro)
        } catch (error) {
          return json({
            ok: false,
            game: viewOf(game),
            code: 'HANDOVER_FAILED',
            message: `新对局已开始（你执黑先行），但没能把回合交给 AI：${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
      return json({ ok: true, game: viewOf(game) })
    },
  }))

  ctx.effect(() => routes.register({
    path: ROUTE_UNDO,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readBody(request)
      const sessionId = body['sessionId']
      const agent = typeof sessionId === 'string' ? ctx.agents.get(sessionId) : undefined
      if (agent === undefined) return json({ ok: false, code: 'SESSION_NOT_LIVE', message: '该会话当前不在运行。' }, 404)
      const decision = body['decision']
      if (decision !== 'request' && decision !== 'accept' && decision !== 'reject') {
        return json({ ok: false, code: 'BAD_DECISION', message: 'decision 必须是 request、accept 或 reject。' })
      }

      if (decision === 'request') {
        const requested = requestUndoByHuman(agent)
        if (!requested.ok) return json({ ok: false, code: requested.code, message: requested.message })
        const game = requested.game
        const keep = undoRequests.get(agent.session.id)?.keep ?? game.moves.length
        try {
          askModelToDecide(agent, game, keep)
        } catch (error) {
          undoRequests.delete(agent.session.id)
          return json({
            ok: false,
            game: viewOf(game),
            code: 'HANDOVER_FAILED',
            message: `没能把悔棋请求交给 AI：${error instanceof Error ? error.message : String(error)}`,
          })
        }
        return json({ ok: true, game: viewFor(agent) })
      }

      const pending = undoRequests.get(agent.session.id)
      if (pending === undefined) return json({ ok: false, code: 'UNDO_NONE', message: '当前没有待回复的悔棋请求。' })
      if (pending.requester === HUMAN) {
        return json({ ok: false, code: 'UNDO_NOT_YOURS', message: '这个悔棋请求是你自己发起的，要由 AI 决定。' })
      }

      const game = gameFor(agent)
      if (game === null) return json({ ok: false, code: 'NO_GAME', message: '本会话还没有对局。' })

      if (decision === 'reject') {
        undoRequests.delete(agent.session.id)
        try {
          handTurnToModel(agent, game, '用户拒绝了你的悔棋请求。局面保持不变。')
        } catch (error) {
          return json({
            ok: false,
            game: viewFor(agent),
            code: 'HANDOVER_FAILED',
            message: `已拒绝，但没能把回合交给 AI：${error instanceof Error ? error.message : String(error)}`,
          })
        }
        return json({ ok: true, game: viewFor(agent) })
      }

      const undone = applyUndo(agent, game, pending.keep)
      // 用户批准 AI 的请求：这条悔棋记在用户消息的 source 上，与用户落子同一条通道。
      try {
        agent.followup({
          role: 'user',
          id: crypto.randomUUID(),
          content: [{
            type: 'text',
            text: `用户同意了你的悔棋请求。已撤回到第 ${pending.keep} 手，现在轮到你。\n\n请先调用 gomoku（action="board"）读取当前局面，再调用 action="move" 落子。`,
          }],
          source: { kind: SOURCE_KIND, ...undoRecord(game, pending.keep) },
        })
      } catch (error) {
        return json({
          ok: false,
          game: viewFor(agent),
          code: 'HANDOVER_FAILED',
          message: `已悔棋，但没能把回合交给 AI：${error instanceof Error ? error.message : String(error)}`,
        })
      }
      return json({ ok: true, game: viewFor(agent) })
    },
  }))

  // ---- 工具：模型用它落子、看盘、开新局 ----

  ctx.tools.register({
    name: 'gomoku',
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    host: 'independent',
    output: {
      schema: TOOL_OUTPUT,
      render: (_args, value) => renderValue(value),
      // 落子记录写入 tool/result 的 meta，Host 重启后据此重放同一局。
      presentationMeta: (_args, value) => {
        if (value.undone === true) {
          return { gomoku: { action: 'undo', gameId: value.gameId, humanFirst: value.humanFirst, seq: value.seq, keep: value.keep } }
        }
        return value.action === 'move' || value.action === 'new_game'
          ? {
              gomoku: {
                action: value.action === 'new_game' ? 'new' : 'move',
                gameId: value.gameId,
                humanFirst: value.humanFirst,
                seq: value.moveCount,
                cell: value.lastMove,
                color: value.playedColor,
              },
            }
          : {}
      },
    },
    presentCall: (args) => ({
      card: 'generic',
      title: args.action === 'move'
        ? `五子棋落子 ${args.cell ?? ''}`.trim()
        : (args.action === 'new_game' ? '五子棋新对局' : (args.action === 'undo' ? '五子棋悔棋' : '五子棋看盘')),
      kind: 'other',
      rawInput: args,
    }),
    execute: async (args, exec) => {
      const agent = exec.agent
      if (agent === undefined) throw new Error('gomoku 只能在会话内的 Agent 中调用。')
      if (args.action === 'board') {
        const game = gameFor(agent)
        if (game === null) throw new Error('本会话还没有对局，用户可以在输入框上方的棋盘面板开新局。')
        const pending = undoRequests.get(agent.session.id)
        return pending === undefined
          ? valueOf(game, 'board')
          : valueOf(game, 'board', {
              undoRequest: pending,
              summary: `${describeLastMove(game)}${describeStatus(game)}有一个${pending.requester === HUMAN ? '用户' : 'AI'}的悔棋请求在等回复。`,
            })
      }
      if (args.action === 'new_game') {
        const { game } = startGame(agent)
        const value = valueOf(game, 'new_game')
        // AI 执黑时新局的第一手就归它，这里必须让它立刻落子，否则棋盘停在无人落子的状态。
        return game.turn === game.humanColor
          ? value
          : { ...value, summary: `${value.summary}你执黑先行，现在就该你落子。` }
      }
      if (args.action === 'undo') return undoByModel(agent, args)
      if (typeof args.cell !== 'string' || args.cell.length === 0) {
        throw new Error('action="move" 需要 cell，例如 C7。')
      }
      const placed = place(agent, AI, args.cell)
      if (!placed.ok) {
        // 拒绝时连同当前局面一起返回，模型不必再跑一次 action="board" 就能改。
        const live = gameFor(agent)
        const board = live === null
          ? ''
          : `\n\n当前局面（第 ${live.moves.length} 手，轮到${live.turn === live.humanColor ? '用户' : 'AI'}）：\n${renderBoard(live)}`
        throw new Error(`${placed.message}${board}`)
      }
      return valueOf(placed.game, 'move')
    },
  })
}

/** 供调用方复用的违例码与落子类型。 */
export type { FaultCode, Move }
