/**
 * 五子棋规则内核：棋盘状态、落子校验、胜负判定与棋盘文本渲染。
 *
 * 对局是可序列化的普通数据，既是 Host 内存里的当前对局，也直接发给浏览器渲染。
 * 违例与胜负只在这里判定，界面落子和工具落子走同一条路径。
 */

/** 棋盘边长。 */
export const BOARD_SIZE = 15

/** 连成多少子算赢。 */
export const WIN_LENGTH = 5

/** 空格。 */
export const EMPTY = 0

/** 黑棋，先手。 */
export const BLACK = 1

/** 白棋。 */
export const WHITE = 2

/** 列字母，与界面标签一致。 */
export const COLUMN_LETTERS = 'ABCDEFGHIJKLMNO'

/** 单元格标签，如 D4。 */
export const CELL_PATTERN = /^[A-Oa-o](?:[1-9]|1[0-5])$/

/** 一方棋子。 */
export type Stone = typeof BLACK | typeof WHITE

/** 一格的内容。 */
export type CellState = typeof EMPTY | Stone

/** 对局结果。 */
export type GameStatus = 'playing' | 'human-win' | 'ai-win' | 'draw'

/** 一方在该局中的身份。 */
export type Actor = 'human' | 'ai'

/** 1 起始的行列坐标。 */
export interface Position {
  readonly row: number
  readonly col: number
}

/** 胜利连线上的一个点，写成 `[行, 列]` 以配合界面与日志里的数组形态。 */
export type WinPoint = readonly [row: number, col: number]

/** 一次落子。 */
export interface Move extends Position {
  readonly color: Stone
}

/** 一局棋的完整状态。 */
export interface Game {
  readonly gameId: string
  readonly size: number
  readonly humanFirst: boolean
  readonly humanColor: Stone
  readonly aiColor: Stone
  readonly moves: readonly Move[]
  /** 该谁走；对局结束后停在下一位，界面只看 `status`。 */
  readonly turn: Stone
  readonly status: GameStatus
  readonly winLine: readonly WinPoint[] | null
  /** 每接受一手就加一，界面据此判断是否需要重绘。 */
  readonly revision: number
  /**
   * 这局已写入日志的记录数（落子与悔棋都算）。
   * 悔棋会让 {@link Game.moves} 变短，所以记录序号不能取 `moves.length`，否则重放时新旧记录会撞号。
   */
  readonly step: number
}

/** 落子违例码，调用方据此给模型或用户不同提示。 */
export const FAULTS = {
  NO_GAME: 'NO_GAME',
  GAME_OVER: 'GAME_OVER',
  WRONG_TURN: 'WRONG_TURN',
  OUT_OF_RANGE: 'OUT_OF_RANGE',
  OCCUPIED: 'OCCUPIED',
  BAD_CELL: 'BAD_CELL',
} as const

/** 违例码取值。 */
export type FaultCode = (typeof FAULTS)[keyof typeof FAULTS]

/** 落子被拒。 */
export interface MoveRejection {
  readonly ok: false
  readonly code: FaultCode
  readonly message: string
}

/** 落子被接受后的新对局。 */
export interface MoveAccepted {
  readonly ok: true
  readonly game: Game
}

/** 一次落子的结果。 */
export type MoveResult = MoveAccepted | MoveRejection

/** 发给浏览器的对局视图；字体、颜色等表现交给客户端。 */
export interface GameView {
  readonly gameId: string
  readonly size: number
  readonly winLength: number
  readonly humanColor: Stone
  readonly aiColor: Stone
  readonly turn: Actor | 'over'
  readonly status: GameStatus
  readonly moves: readonly Move[]
  readonly last: Move | null
  readonly winLine: readonly WinPoint[] | null
  readonly moveCount: number
  readonly revision: number
  /** 待批准的悔棋请求；没有时省略。 */
  readonly undoRequest?: {
    readonly requester: Actor
    readonly keep: number
    readonly moveCount: number
  }
}

/** 新开一局的入参。 */
export interface CreateGameInput {
  readonly gameId: string
  /** 省略时用户执黑先行。 */
  readonly humanFirst?: boolean
  /** 省略时用 {@link BOARD_SIZE}。 */
  readonly size?: number
}

/**
 * 新开一局。
 * @param input - 对局 id、棋盘边长与用户是否执黑。
 * @returns 状态为 playing、轮到黑棋的初始对局。
 */
export function createGame(input: CreateGameInput): Game {
  const { gameId, humanFirst = true, size = BOARD_SIZE } = input
  return {
    gameId,
    size,
    humanFirst,
    humanColor: humanFirst ? BLACK : WHITE,
    aiColor: humanFirst ? WHITE : BLACK,
    moves: [],
    turn: BLACK,
    status: 'playing',
    winLine: null,
    revision: 1,
    step: 0,
  }
}

/**
 * 把字符标签解析为行列坐标。
 * @param cell - 形如 D4 的标签，列字母在前、行号在后；来自界面或模型，因此按未知值校验。
 * @param size - 棋盘边长。
 * @returns 1 起始的行列，或 null 表示标签不合法或越界。
 */
export function parseCell(cell: unknown, size: number = BOARD_SIZE): Position | null {
  if (typeof cell !== 'string') return null
  const text = cell.trim().toUpperCase()
  if (!CELL_PATTERN.test(text)) return null
  const col = COLUMN_LETTERS.indexOf(text[0]!) + 1
  const row = Number(text.slice(1))
  if (col < 1 || col > size || row < 1 || row > size) return null
  return { row, col }
}

/**
 * 由行列生成字符标签。
 * @param row - 1 起始的行。
 * @param col - 1 起始的列。
 * @returns 形如 D4 的标签。
 */
export function cellLabel(row: number, col: number): string {
  return `${COLUMN_LETTERS[col - 1]}${row}`
}

/**
 * 由落子记录还原棋盘。
 * @param game - 当前对局。
 * @returns size×size 的二维数组，元素为空格或某一方的棋子。
 */
export function boardOf(game: Game): CellState[][] {
  const board = Array.from({ length: game.size }, () => new Array<CellState>(game.size).fill(EMPTY))
  for (const move of game.moves) board[move.row - 1]![move.col - 1] = move.color
  return board
}

/**
 * 从刚落子的点向四个方向统计连子。
 * @param board - 当前棋盘。
 * @param row - 刚落子的行。
 * @param col - 刚落子的列。
 * @param color - 刚落子的颜色。
 * @returns 长度达到 {@link WIN_LENGTH} 的连线，否则 null。
 */
function winLineAt(board: readonly CellState[][], row: number, col: number, color: Stone): WinPoint[] | null {
  const size = board.length
  const directions: readonly (readonly [number, number])[] = [[0, 1], [1, 0], [1, 1], [1, -1]]
  for (const [dRow, dCol] of directions) {
    const line: WinPoint[] = [[row, col]]
    for (const sign of [1, -1] as const) {
      let r = row + dRow * sign
      let c = col + dCol * sign
      while (r >= 1 && r <= size && c >= 1 && c <= size && board[r - 1]![c - 1] === color) {
        if (sign > 0) line.push([r, c])
        else line.unshift([r, c])
        r += dRow * sign
        c += dCol * sign
      }
    }
    if (line.length >= WIN_LENGTH) return line
  }
  return null
}

/**
 * 生成一条违例结果。
 * @param code - {@link FAULTS} 中的违例码。
 * @param message - 面向调用方的可读原因。
 * @returns 拒绝结果。
 */
function fault(code: FaultCode, message: string): MoveRejection {
  return { ok: false, code, message }
}

/**
 * 在一个对局上落子：校验轮次、范围与占用，然后判定胜负与平局。
 * @param game - 当前对局，不会被修改。
 * @param cell - 形如 D4 的标签；来自界面或模型，因此按未知值校验。
 * @param color - 落子颜色。
 * @returns 成功时返回新对局，失败时返回违例码与原因。
 */
export function applyMove(game: Game, cell: unknown, color: Stone): MoveResult {
  if (game.status !== 'playing') return fault(FAULTS.GAME_OVER, '对局已经结束，请开新局。')
  if (game.turn !== color) {
    return fault(FAULTS.WRONG_TURN, color === game.humanColor ? '现在不是用户落子的回合。' : '现在不是 AI 落子的回合。')
  }
  const position = parseCell(cell, game.size)
  if (position === null) {
    return fault(FAULTS.BAD_CELL, `坐标 ${JSON.stringify(cell)} 不合法，格式为列字母加行号，如 D4，范围 A1 到 O15。`)
  }
  const board = boardOf(game)
  if (board[position.row - 1]![position.col - 1] !== EMPTY) {
    return fault(FAULTS.OCCUPIED, `${cellLabel(position.row, position.col)} 已经有棋子了。`)
  }
  board[position.row - 1]![position.col - 1] = color
  const winLine = winLineAt(board, position.row, position.col, color)
  const moves: Move[] = [...game.moves, { row: position.row, col: position.col, color }]
  const next: Game = {
    ...game,
    moves,
    turn: color === BLACK ? WHITE : BLACK,
    status: winLine === null
      ? (moves.length === game.size * game.size ? 'draw' : 'playing')
      : (color === game.humanColor ? 'human-win' : 'ai-win'),
    winLine,
    revision: game.revision + 1,
    step: game.step + 1,
  }
  return { ok: true, game: next }
}

/**
 * 悔到某一手之后：保留前 keep 手，轮次与胜负按保留的部分重算。
 *
 * 胜负不存中间状态，所以这里重放保留的落子重新判定，避免沿用被撤销那手的 `winLine`。
 * @param game - 当前对局，不会被修改。
 * @param keep - 保留的手数，0 表示悔到开局。
 * @returns 悔棋后的对局；`step` 加一以给这次悔棋自己一个记录序号。
 * @throws RangeError 当 keep 超出 0 到当前手数时。
 */
export function undoTo(game: Game, keep: number): Game {
  if (!Number.isInteger(keep) || keep < 0 || keep > game.moves.length) {
    throw new RangeError(`悔棋保留手数 ${keep} 超出范围 0–${game.moves.length}。`)
  }
  let rebuilt: Game = { ...game, moves: [], turn: BLACK, status: 'playing', winLine: null }
  for (const move of game.moves.slice(0, keep)) {
    const replayed = applyMove(rebuilt, cellLabel(move.row, move.col), move.color)
    if (!replayed.ok) throw new Error(`重放第 ${rebuilt.moves.length + 1} 手失败：${replayed.message}`)
    rebuilt = replayed.game
  }
  return { ...rebuilt, revision: game.revision + 1, step: game.step + 1 }
}

/**
 * 一次悔棋要保留的手数：撤到请求方能落子为止。
 *
 * 撤一手若轮到请求方，就撤一手；否则再撤一手。最少撤一手，因此刚开局时不能悔棋。
 * @param game - 当前对局。
 * @param requester - 请求悔棋的一方。
 * @returns 应当保留的手数；没有可撤的落子时返回 null。
 */
export function keepAfterUndo(game: Game, requester: Actor): number | null {
  const color = requester === 'human' ? game.humanColor : game.aiColor
  const total = game.moves.length
  if (total < 1) return null
  for (let keep = total - 1; keep >= 1; keep -= 1) {
    const lastColor = game.moves[keep - 1]?.color
    if ((lastColor === BLACK ? WHITE : BLACK) === color) return keep
  }
  return 0
}

/**
 * 把对局渲染成模型与用户都能读的文本棋盘。
 * @param game - 当前对局。
 * @returns 带列字母与行号的棋盘文本，x 为黑棋，o 为白棋。
 */
export function renderBoard(game: Game): string {
  const board = boardOf(game)
  const header = `   ${Array.from({ length: game.size }, (_, index) => COLUMN_LETTERS[index]).join(' ')}`
  const rows = board.map((cells, index) => {
    const symbols = cells.map((cell) => (cell === EMPTY ? '.' : cell === BLACK ? 'x' : 'o'))
    return `${String(index + 1).padStart(2, ' ')} ${symbols.join(' ')}`
  })
  return [header, ...rows].join('\n')
}

/**
 * 说明最后一手的归属与手数。
 * @param game - 当前对局。
 * @returns 如“第 3 手：用户执黑落子 D4。”。
 */
export function describeLastMove(game: Game): string {
  const move = game.moves[game.moves.length - 1]
  if (move === undefined) return '尚无落子。'
  const owner = move.color === game.humanColor ? '用户' : 'AI'
  const color = move.color === BLACK ? '黑' : '白'
  return `第 ${game.moves.length} 手：${owner}执${color}落子 ${cellLabel(move.row, move.col)}。`
}

/**
 * 概括对局进度。
 * @param game - 当前对局。
 * @returns 一句话状态，供消息与工具结果使用。
 */
export function describeStatus(game: Game): string {
  switch (game.status) {
    case 'playing':
      return game.turn === game.humanColor ? '轮到用户。' : '轮到 AI。'
    case 'human-win':
      return '用户五连获胜。'
    case 'ai-win':
      return 'AI 五连获胜。'
    case 'draw':
      return '棋盘已满，和局。'
    default:
      return assertNever(game.status)
  }
}

/**
 * 生成发给浏览器的对局视图。
 * @param game - 当前对局。
 * @returns 客户端渲染所需的全部字段。
 */
export function viewOf(game: Game): GameView {
  const last = game.moves[game.moves.length - 1] ?? null
  return {
    gameId: game.gameId,
    size: game.size,
    winLength: WIN_LENGTH,
    humanColor: game.humanColor,
    aiColor: game.aiColor,
    turn: game.status === 'playing' ? (game.turn === game.humanColor ? 'human' : 'ai') : 'over',
    status: game.status,
    moves: game.moves,
    last,
    winLine: game.winLine,
    moveCount: game.moves.length,
    revision: game.revision,
  }
}

/**
 * 报告闭合联合里未被处理的分支。
 * @param value - 应当已经被穷尽的判别值。
 * @returns 永不返回。
 * @throws 总是，说明漏掉了哪个分支。
 */
function assertNever(value: never): never {
  throw new TypeError(`未处理的对局状态：${String(value)}`)
}
