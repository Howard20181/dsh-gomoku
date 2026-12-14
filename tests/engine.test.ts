/** 规则内核的行为断言：落子校验、胜负判定、平局与棋盘渲染。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BLACK, WHITE, applyMove, boardOf, cellLabel, createGame, describeLastMove, describeStatus,
  keepAfterUndo, parseCell, renderBoard, undoTo, viewOf,
  type FaultCode, type Game, type MoveResult, type MoveRejection, type Stone,
} from '../src/engine.ts'

/**
 * 造一局，默认用户执黑。
 * @param humanFirst - 用户是否执黑先行。
 * @returns 初始对局。
 */
function game(humanFirst = true): Game {
  return createGame({ gameId: 'g1', humanFirst })
}

/**
 * 断言落子被接受。
 * @param result - 落子结果。
 * @returns 新的对局。
 */
function accepted(result: MoveResult): Game {
  if (!result.ok) assert.fail(`应接受：${result.message}`)
  return result.game
}

/**
 * 断言落子被拒绝。
 * @param result - 落子结果。
 * @param code - 期望的违例码。
 * @returns 收窄后的违例。
 */
function rejected(result: MoveResult, code: FaultCode): MoveRejection {
  if (result.ok) assert.fail('应被拒绝')
  assert.equal(result.code, code)
  return result
}

/**
 * 按 [cell, color] 顺序落子。
 * @param state - 起始对局。
 * @param script - 依次落下的棋子。
 * @returns 最终对局。
 */
function play(state: Game, script: readonly (readonly [string, Stone])[]): Game {
  let current = state
  for (const [cell, color] of script) current = accepted(applyMove(current, cell, color))
  return current
}

test('新局由黑棋先手，用户执黑', () => {
  const state = game()
  assert.equal(state.turn, BLACK)
  assert.equal(state.humanColor, BLACK)
  assert.equal(state.aiColor, WHITE)
  assert.equal(state.status, 'playing')
  assert.deepEqual(state.moves, [])
})

test('用户放开局第一手，AI 抢先被拒', () => {
  const state = game()
  rejected(applyMove(state, 'H8', WHITE), 'WRONG_TURN')
  assert.equal(accepted(applyMove(state, 'H8', BLACK)).turn, WHITE)
  assert.equal(accepted(applyMove(state, 'H8', BLACK)).moves.length, 1)
})

test('用户执白时 AI 执黑先行', () => {
  const state = game(false)
  assert.equal(state.humanColor, WHITE)
  rejected(applyMove(state, 'H8', WHITE), 'WRONG_TURN')
  assert.equal(accepted(applyMove(state, 'H8', BLACK)).turn, WHITE)
})

test('坐标格式与范围都被校验', () => {
  const state = game()
  const bad: readonly unknown[] = ['', 'H', '16', 'P4', '4D', 'H16', 'H0', 'H-1', ' H 8 ', null, undefined, 42]
  for (const value of bad) rejected(applyMove(state, value, BLACK), 'BAD_CELL')
  assert.deepEqual(parseCell('d4'), { row: 4, col: 4 })
  assert.deepEqual(parseCell('O15'), { row: 15, col: 15 })
  assert.deepEqual(parseCell('A1', 9), { row: 1, col: 1 })
  assert.equal(parseCell('O1', 9), null)
  assert.equal(parseCell('A15', 9), null)
  assert.equal(cellLabel(15, 15), 'O15')
})

test('同一格不能重复落子', () => {
  const state = play(game(), [['H8', BLACK]])
  rejected(applyMove(state, 'H8', WHITE), 'OCCUPIED')
})

test('对局结束后不再接受落子', () => {
  const state = play(game(), [
    ['A1', BLACK], ['A2', WHITE], ['B1', BLACK], ['B2', WHITE],
    ['C1', BLACK], ['C2', WHITE], ['D1', BLACK], ['D2', WHITE], ['E1', BLACK],
  ])
  assert.equal(state.status, 'human-win')
  rejected(applyMove(state, 'A3', WHITE), 'GAME_OVER')
})

test('五连结束对局并给出胜利连线', () => {
  const state = play(game(), [
    ['A1', BLACK], ['A2', WHITE], ['B1', BLACK], ['B2', WHITE],
    ['C1', BLACK], ['C2', WHITE], ['D1', BLACK], ['D2', WHITE], ['E1', BLACK],
  ])
  assert.equal(state.status, 'human-win')
  assert.deepEqual(state.winLine?.map(([row, col]) => cellLabel(row, col)), ['A1', 'B1', 'C1', 'D1', 'E1'])
})

test('斜线五连同样算胜', () => {
  const state = play(game(), [
    ['A1', BLACK], ['E5', WHITE], ['C1', BLACK], ['F6', WHITE],
    ['E1', BLACK], ['G7', WHITE], ['G1', BLACK], ['H8', WHITE],
    ['A3', BLACK], ['I9', WHITE],
  ])
  assert.equal(state.status, 'ai-win')
  assert.deepEqual(state.winLine?.map(([row, col]) => cellLabel(row, col)), ['E5', 'F6', 'G7', 'H8', 'I9'])
})

test('棋盘填满且无人五连时判和局', () => {
  // 4×4 棋盘不可能出现五连，填满即为和局。
  let state = createGame({ gameId: 'draw', size: 4 })
  for (let row = 1; row <= 4; row += 1) {
    for (let col = 1; col <= 4; col += 1) state = accepted(applyMove(state, cellLabel(row, col), state.turn))
  }
  assert.equal(state.moves.length, 16)
  assert.equal(state.status, 'draw')
  assert.equal(describeStatus(state), '棋盘已满，和局。')
})

test('状态描述与手数说明', () => {
  const state = play(game(), [['H8', BLACK]])
  assert.equal(describeStatus(state), '轮到 AI。')
  assert.equal(describeLastMove(state), '第 1 手：用户执黑落子 H8。')
  assert.equal(describeLastMove(game()), '尚无落子。')
})

test('视图只暴露表现所需字段', () => {
  const view = viewOf(play(game(), [['H8', BLACK]]))
  assert.equal(view.turn, 'ai')
  assert.equal(view.status, 'playing')
  assert.equal(view.moveCount, 1)
  assert.deepEqual(view.last, { row: 8, col: 8, color: BLACK })
})

test('棋盘文本对齐，符号区分双方', () => {
  const lines = renderBoard(play(game(), [['A1', BLACK], ['O15', WHITE]])).split('\n')
  assert.equal(lines.length, 16)
  assert.equal(lines[0], '   A B C D E F G H I J K L M N O')
  assert.equal(lines[1], ' 1 x . . . . . . . . . . . . . .')
  assert.equal(lines[15], '15 . . . . . . . . . . . . . . o')
  for (const line of lines) assert.equal(line.length, lines[0]!.length)
  assert.equal(boardOf(play(game(), [['A1', BLACK]])).length, 15)
})

test('悔棋撤到请求方能落子：用户请求撤两手', () => {
  // 用户执黑先行，走了 3 手（黑、白、黑），轮到白。用户悔棋后应轮到自己，即保留 2 手。
  const state = play(game(), [['A1', BLACK], ['B2', WHITE], ['C3', BLACK]])
  assert.equal(state.turn, WHITE)
  const keep = keepAfterUndo(state, 'human')
  assert.equal(keep, 2)
  const undone = undoTo(state, keep!)
  assert.equal(undone.moves.length, 2)
  assert.equal(undone.turn, BLACK, '轮到用户')
})

test('悔棋撤到请求方能落子：AI 请求撤一手', () => {
  // 走了 4 手，轮到黑（用户）。AI 请求悔棋时撤一手就轮到自己。
  const state = play(game(), [['A1', BLACK], ['B2', WHITE], ['C3', BLACK], ['D4', WHITE]])
  assert.equal(state.turn, BLACK)
  const keep = keepAfterUndo(state, 'ai')
  assert.equal(keep, 3)
  assert.equal(undoTo(state, keep!).turn, WHITE, '轮到 AI')
})

test('悔棋能撤销已分胜负的对局并清掉胜利连线', () => {
  const state = play(game(), [
    ['A1', BLACK], ['A2', WHITE], ['B1', BLACK], ['B2', WHITE],
    ['C1', BLACK], ['C2', WHITE], ['D1', BLACK], ['D2', WHITE], ['E1', BLACK],
  ])
  assert.equal(state.status, 'human-win')
  const undone = undoTo(state, 8)
  assert.equal(undone.status, 'playing', '撤掉致胜手后回到进行中')
  assert.equal(undone.winLine, null)
  assert.equal(undone.moves.length, 8)
  assert.equal(undone.turn, BLACK, '轮到用户重下这一手')
})

test('悔到开局', () => {
  const state = play(game(), [['A1', BLACK], ['B2', WHITE]])
  const undone = undoTo(state, 0)
  assert.deepEqual(undone.moves, [])
  assert.equal(undone.turn, BLACK)
  assert.equal(undone.status, 'playing')
  assert.equal(keepAfterUndo(createGame({ gameId: 'g' }), 'human'), null, '开局没有可撤的手')
})

test('悔棋只让记录序号前进，不与旧记录撞号', () => {
  const state = play(game(), [['A1', BLACK], ['B2', WHITE], ['C3', BLACK]])
  const before = state.step
  const undone = undoTo(state, 2)
  assert.equal(undone.step, before + 1, '悔棋本身占一个序号')
  assert.equal(undone.moves.length, 2, '但手数减少')
})

test('悔棋保留手数越界时报错', () => {
  const state = play(game(), [['A1', BLACK]])
  assert.throws(() => undoTo(state, 5), RangeError)
  assert.throws(() => undoTo(state, -1), RangeError)
  assert.throws(() => undoTo(state, 1.5), RangeError)
})
