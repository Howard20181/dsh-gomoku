"use strict";
/**
 * 五子棋插件的 Client 半。
 *
 * 输入框工具行里放一个棋盘按钮，点开后在对局区上方展开棋盘面板。
 * 面板从 Host 路由读对局、提交用户落子；AI 的落子由 Host 的工具调用写入同一份状态，
 * 所以面板只做轮询与渲染，规则和胜负全在 Host。
 *
 * 这个文件必须保持为不含 import/export 的普通脚本：浏览器用 `__ModuleLoader__.load`
 * 装载它，模块语法会让脚本装载失败。因此它自带 React 与模块表所需的结构声明。
 */
window.__ModuleLoader__.load({
    // 必须与 package.json 的包名一致：加载器按包名核对注册，不一致时整个 client 半被拒绝加载。
    id: '@howardwu20/dsh-gomoku',
    factory(require) {
        const React = require('react');
        const h = React.createElement;
        const NS = 'gomoku';
        const ROUTE_STATE = 'api/gomoku/state';
        const ROUTE_MOVE = 'api/gomoku/move';
        const ROUTE_NEW = 'api/gomoku/new';
        const ROUTE_UNDO = 'api/gomoku/undo';
        const POLL_MS = 700;
        const COLUMN_LETTERS = 'ABCDEFGHIJKLMNO';
        const BLACK = 1;
        const ZH = {
            title: '五子棋',
            open: '打开五子棋棋盘',
            close: '收起五子棋棋盘',
            collapse: '收起',
            newGame: '新对局',
            empty: '还没有对局。点「新对局」开始，你执黑先行。',
            hint: '点交叉点落子，AI 会调用工具应一手。',
            waiting: 'AI 思考中…',
            yourTurn: '轮到你了',
            yourTurnWhite: '轮到你了',
            moves: '第 {n} 手',
            lastMove: '上一手 {cell}',
            youBlack: '你执黑',
            youWhite: '你执白',
            winHuman: '你赢了',
            winAi: 'AI 赢了',
            draw: '和局',
            over: '本局结束',
            occupiedOwn: '{cell} 你的棋子',
            occupiedAi: '{cell} AI 的棋子',
            emptyCell: '{cell} 空位',
            playHere: '在 {cell} 落子',
            loading: '读取棋盘…',
            failed: '棋盘读取失败：{reason}',
            sessionGone: '这个会话当前不在运行。',
            undo: '悔棋',
            undoAsk: '请求悔棋',
            undoPending: '等 AI 回复…',
            undoWait: 'AI 请求悔棋，撤掉 {n} 手',
            undoAccept: '同意',
            undoReject: '拒绝',
            undoDone: '已悔棋，回到第 {n} 手',
            undoRefused: 'AI 拒绝了悔棋',
            undoUnavailable: '还没有可悔的棋',
        };
        const EN = {
            title: 'Gomoku',
            open: 'Open the gomoku board',
            close: 'Hide the gomoku board',
            collapse: 'Hide',
            newGame: 'New game',
            empty: 'No game yet. Start one with New game; you play black and move first.',
            hint: 'Click an intersection to play; the AI answers with a tool call.',
            waiting: 'AI is thinking…',
            yourTurn: 'Your turn',
            yourTurnWhite: 'Your turn',
            moves: 'Move {n}',
            lastMove: 'Last move {cell}',
            youBlack: 'You play black',
            youWhite: 'You play white',
            winHuman: 'You win',
            winAi: 'The AI wins',
            draw: 'Draw',
            over: 'Game over',
            occupiedOwn: '{cell} your stone',
            occupiedAi: '{cell} AI stone',
            emptyCell: '{cell} empty',
            playHere: 'Play {cell}',
            loading: 'Reading the board…',
            failed: 'Could not read the board: {reason}',
            sessionGone: 'This session is not running.',
            undo: 'Undo',
            undoAsk: 'Ask to undo',
            undoPending: 'Waiting for the AI…',
            undoWait: 'The AI asks to undo {n} moves',
            undoAccept: 'Accept',
            undoReject: 'Decline',
            undoDone: 'Undone, back to move {n}',
            undoRefused: 'The AI declined the undo',
            undoUnavailable: 'Nothing to undo yet',
        };
        /**
         * 生成同源的 Host 路由地址，保证 pathname 与注册路径完全一致。
         * @param path - 以 `api/` 开头的文档相对路径。
         * @returns 同源绝对地址；页面不是 http(s) 时退回文档相对路径。
         */
        const hostRoute = (path) => {
            const clean = String(path).replace(/^\/+/, '');
            const candidates = [
                globalThis.location?.origin,
                typeof document === 'object' && document !== null ? document.baseURI : null,
            ];
            for (const candidate of candidates) {
                if (typeof candidate !== 'string' || candidate.length === 0)
                    continue;
                let origin = '';
                try {
                    origin = new URL(candidate).origin;
                }
                catch {
                    // 解析不了的候选地址换下一个，页面来源仍然可能可用。
                    continue;
                }
                if (origin === 'null' || !/^https?:\/\//i.test(origin))
                    continue;
                return `${origin}/${clean}`;
            }
            return path;
        };
        /**
         * 调用 Host 路由。
         * @param path - 文档相对路径。
         * @param body - 省略时发 GET，否则把该值作为 JSON 发出。
         * @returns 解析后的响应体；非对象响应按空对象处理，由调用方报错。
         */
        const request = async (path, body) => {
            const init = body === undefined
                ? { method: 'GET', credentials: 'same-origin' }
                : {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                };
            const response = await fetch(hostRoute(path), init);
            const parsed = await response.json().catch(() => null);
            return typeof parsed === 'object' && parsed !== null ? parsed : {};
        };
        // ---- 面板开合状态：工具行按钮与面板分处两个插槽，用模块级小仓库对齐 ----
        const openBySession = new Map();
        const openListeners = new Set();
        /**
         * 读写某个会话的面板开合状态。
         * @param sessionId - 目标会话；没有会话 id 时什么也不做。
         * @param open - 是否展开。
         */
        const setOpen = (sessionId, open) => {
            if (sessionId === undefined)
                return;
            if (open)
                openBySession.set(sessionId, true);
            else
                openBySession.delete(sessionId);
            for (const listener of [...openListeners])
                listener();
        };
        /**
         * 订阅面板开合状态的 hook。
         * @param sessionId - 目标会话。
         * @returns 当前开合状态与切换函数。
         */
        const useOpen = (sessionId) => {
            const [open, setLocal] = React.useState(() => sessionId !== undefined && openBySession.has(sessionId));
            React.useEffect(() => {
                const sync = () => setLocal(sessionId !== undefined && openBySession.has(sessionId));
                openListeners.add(sync);
                sync();
                return () => {
                    openListeners.delete(sync);
                };
            }, [sessionId]);
            return [open, (next) => setOpen(sessionId, next)];
        };
        /**
         * 每次语言切换后重渲染，让 t() 的读取结果跟上。
         * @param locale - Client 的 locale 服务。
         */
        const useLocaleRevision = (locale) => {
            const [, setRevision] = React.useState(0);
            React.useEffect(() => locale.subscribe(() => setRevision((value) => value + 1)), [locale]);
        };
        /**
         * 轮询 Host 的对局状态；面板收起或卸载即停止。
         * @param sessionId - 目标会话。
         * @param t - 当前语言的取词函数。
         * @param enabled - 面板是否在显示。
         * @returns 对局状态与两个操作。
         */
        const useGame = (sessionId, t, enabled) => {
            const [game, setGame] = React.useState(null);
            const [error, setError] = React.useState('');
            const [loading, setLoading] = React.useState(true);
            const [pending, setPending] = React.useState(false);
            React.useEffect(() => {
                if (!enabled || sessionId === undefined)
                    return undefined;
                let alive = true;
                let timer = 0;
                const load = async () => {
                    try {
                        const payload = await request(`${ROUTE_STATE}?sessionId=${encodeURIComponent(sessionId)}`);
                        if (!alive)
                            return;
                        if (payload.ok === true) {
                            setGame(payload.game ?? null);
                            setError('');
                        }
                        else {
                            setError(payload.code === 'SESSION_NOT_LIVE' ? t('sessionGone') : (payload.message ?? ''));
                        }
                    }
                    catch (cause) {
                        if (alive)
                            setError(t('failed', { reason: String(cause instanceof Error ? cause.message : cause) }));
                    }
                    finally {
                        if (alive) {
                            setLoading(false);
                            timer = setTimeout(() => void load(), POLL_MS);
                        }
                    }
                };
                void load();
                return () => {
                    alive = false;
                    clearTimeout(timer);
                };
            }, [sessionId, t, enabled]);
            /**
             * 提交一次用户落子。
             * @param cell - 形如 D4 的标签。
             */
            const play = async (cell) => {
                if (sessionId === undefined)
                    return;
                setPending(true);
                try {
                    const payload = await request(ROUTE_MOVE, { sessionId, cell });
                    if (payload.ok === true) {
                        setGame(payload.game ?? null);
                        setError('');
                    }
                    else {
                        setError(payload.message ?? '');
                    }
                }
                catch (cause) {
                    setError(String(cause instanceof Error ? cause.message : cause));
                }
                finally {
                    setPending(false);
                }
            };
            /** 开新局。 */
            const restart = async () => {
                if (sessionId === undefined)
                    return;
                setPending(true);
                try {
                    const payload = await request(ROUTE_NEW, { sessionId });
                    if (payload.ok === true) {
                        setGame(payload.game ?? null);
                        setError('');
                    }
                    else {
                        setError(payload.message ?? '');
                    }
                }
                catch (cause) {
                    setError(String(cause instanceof Error ? cause.message : cause));
                }
                finally {
                    setPending(false);
                }
            };
            /**
             * 请求悔棋，或对 AI 的请求表态。
             * @param decision - `request` 发起请求，`accept` 或 `reject` 回应 AI 的请求。
             */
            const decide = async (decision) => {
                if (sessionId === undefined)
                    return;
                setPending(true);
                try {
                    const payload = await request(ROUTE_UNDO, { sessionId, decision });
                    if (payload.ok === true) {
                        setGame(payload.game ?? null);
                        setError('');
                    }
                    else {
                        setError(payload.message ?? '');
                    }
                }
                catch (cause) {
                    setError(String(cause instanceof Error ? cause.message : cause));
                }
                finally {
                    setPending(false);
                }
            };
            return { game, error, loading, pending, play, restart, decide };
        };
        const STYLE = `
.dsh-gomoku-panel{display:flex;flex-direction:column;gap:10px;padding:12px 12px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);width:100%;box-sizing:border-box}
.dsh-gomoku-head{display:flex;align-items:center;gap:8px;min-height:24px}
.dsh-gomoku-title{font-size:13px;font-weight:600}
.dsh-gomoku-status{font-size:12px;color:var(--dsw-alias-label-secondary);margin-left:2px}
.dsh-gomoku-spacer{flex:1}
.dsh-gomoku-action{font:inherit;font-size:12px;padding:3px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}
.dsh-gomoku-action:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.dsh-gomoku-action:disabled{opacity:.5;cursor:default}
.dsh-gomoku-board-shell{display:grid;grid-template-columns:16px 1fr;grid-template-rows:14px 1fr;align-self:center;width:min(100%,400px)}
.dsh-gomoku-cols{display:grid;grid-template-columns:repeat(15,1fr);align-items:end;padding-bottom:2px;font-size:9px;line-height:1;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.dsh-gomoku-cols span{text-align:center}
.dsh-gomoku-rows{display:grid;grid-template-rows:repeat(15,1fr);align-items:center;justify-items:end;padding-right:4px;font-size:9px;line-height:1;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.dsh-gomoku-board-wrap{position:relative;width:100%;aspect-ratio:1/1}
.dsh-gomoku-svg{position:absolute;inset:0;width:100%;height:100%;display:block;border-radius:8px}
.dsh-gomoku-grid{position:absolute;inset:0;display:grid;grid-template-columns:repeat(15,1fr);grid-template-rows:repeat(15,1fr)}
.dsh-gomoku-cell{appearance:none;border:0;margin:0;padding:0;background:transparent;cursor:pointer;border-radius:50%}
.dsh-gomoku-cell:disabled{cursor:default}
.dsh-gomoku-cell:not(:disabled):hover{background:radial-gradient(circle,rgba(0,0,0,.22) 0 42%,transparent 44%)}
.dsh-gomoku-cell:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dsh-gomoku-foot{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);min-height:18px}
.dsh-gomoku-error{color:var(--dsw-alias-state-error-primary)}
.dsh-gomoku-result{font-size:13px;font-weight:600;color:var(--dsw-alias-state-success-primary)}
.dsh-gomoku-undo-ask{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:12px;color:var(--dsw-alias-label-primary)}
.dsh-gomoku-undo-text{font-weight:600}
.dsh-gomoku-accept{border-color:var(--dsw-alias-brand-primary)}
.dsh-gomoku-toggle{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dsh-gomoku-toggle:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-gomoku-toggle[aria-pressed="true"]{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dsh-gomoku-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
`;
        /** 面板与按钮共用的样式表，随组件卸载一起移除。 */
        const Styles = () => h('style', { 'data-dsh-gomoku': '' }, STYLE);
        /**
         * 由棋盘视图算出每格的标签与占用情况。
         * @param game - 当前对局或 null。
         * @returns 逐行排列的落子位。
         */
        const cellsOf = (game) => {
            const size = game?.size ?? 15;
            const occupied = new Map();
            for (const move of game?.moves ?? [])
                occupied.set(`${move.row}:${move.col}`, move.color);
            const winning = new Set((game?.winLine ?? []).map(([row, col]) => `${row}:${col}`));
            const cells = [];
            for (let row = 1; row <= size; row += 1) {
                for (let col = 1; col <= size; col += 1) {
                    const key = `${row}:${col}`;
                    cells.push({
                        row,
                        col,
                        label: `${COLUMN_LETTERS[col - 1]}${row}`,
                        color: occupied.get(key) ?? 0,
                        winning: winning.has(key),
                        last: game?.last != null && game.last.row === row && game.last.col === col,
                    });
                }
            }
            return cells;
        };
        /**
         * 星位，返回 1 基行列：15 路棋盘是四个角星加天元，小棋盘只留天元。
         * 绘制时与棋子一样减 1 换成 0 基坐标。
         * @param size - 棋盘边长。
         * @returns 1 基的星位坐标。
         */
        const starPointsOf = (size) => {
            if (size < 9)
                return [];
            const low = size >= 13 ? 4 : 3;
            const high = size + 1 - low;
            const mid = (size + 1) / 2;
            const points = [[low, low], [low, high], [high, low], [high, high]];
            if (Number.isInteger(mid))
                points.push([mid, mid]);
            return points;
        };
        /** 棋盘：SVG 画线与棋子，透明按钮网格负责命中与无障碍标签。 */
        const Board = ({ game, onPlay, disabled, t }) => {
            const size = game?.size ?? 15;
            const last = size - 1;
            const lines = [];
            for (let index = 0; index < size; index += 1) {
                lines.push(h('line', { key: `v${index}`, x1: index, y1: 0, x2: index, y2: last, strokeWidth: index === 0 || index === last ? 0.09 : 0.05 }));
                lines.push(h('line', { key: `h${index}`, x1: 0, y1: index, x2: last, y2: index, strokeWidth: index === 0 || index === last ? 0.09 : 0.05 }));
            }
            const stars = starPointsOf(size).map(([row, col]) => h('circle', {
                key: `star-${row}:${col}`,
                className: 'dsh-gomoku-star',
                cx: col - 1,
                cy: row - 1,
                r: 0.1,
            }));
            const cells = cellsOf(game);
            const stones = cells.filter((cell) => cell.color !== 0).map((cell) => {
                const cx = cell.col - 1;
                const cy = cell.row - 1;
                const black = cell.color === BLACK;
                const children = [
                    h('circle', {
                        key: 'stone',
                        cx,
                        cy,
                        r: 0.42,
                        fill: black ? 'url(#dsh-gomoku-black)' : 'url(#dsh-gomoku-white)',
                        stroke: black ? 'rgba(0,0,0,.55)' : 'rgba(120,110,95,.75)',
                        strokeWidth: 0.03,
                    }),
                ];
                if (cell.last)
                    children.push(h('circle', { key: 'last', cx, cy, r: 0.11, fill: black ? '#f2c14e' : '#c0392b' }));
                return h('g', { key: `${cell.row}:${cell.col}` }, ...children);
            });
            const rings = cells.filter((cell) => cell.winning).map((cell) => h('circle', {
                key: `win-${cell.row}:${cell.col}`,
                cx: cell.col - 1,
                cy: cell.row - 1,
                r: 0.46,
                fill: 'none',
                stroke: '#e05a2b',
                strokeWidth: 0.09,
            }));
            return h('div', { className: 'dsh-gomoku-board-shell' }, [
                h('div', { key: 'corner', className: 'dsh-gomoku-corner', 'aria-hidden': true }),
                h('div', {
                    key: 'cols',
                    className: 'dsh-gomoku-cols',
                    'aria-hidden': true,
                }, Array.from({ length: size }, (_, index) => h('span', { key: index }, COLUMN_LETTERS[index]))),
                h('div', {
                    key: 'rows',
                    className: 'dsh-gomoku-rows',
                    'aria-hidden': true,
                }, Array.from({ length: size }, (_, index) => h('span', { key: index }, String(index + 1)))),
                h('div', { key: 'board', className: 'dsh-gomoku-board-wrap' }, [
                    h('svg', {
                        key: 'svg',
                        className: 'dsh-gomoku-svg',
                        viewBox: '-0.5 -0.5 15 15',
                        role: 'img',
                        'aria-label': t('title'),
                    }, [
                        h('defs', { key: 'defs' }, [
                            h('radialGradient', { key: 'black', id: 'dsh-gomoku-black', cx: '35%', cy: '30%' }, [
                                h('stop', { key: 'a', offset: '0%', stopColor: '#5b6169' }),
                                h('stop', { key: 'b', offset: '55%', stopColor: '#262a2f' }),
                                h('stop', { key: 'c', offset: '100%', stopColor: '#111316' }),
                            ]),
                            h('radialGradient', { key: 'white', id: 'dsh-gomoku-white', cx: '35%', cy: '30%' }, [
                                h('stop', { key: 'a', offset: '0%', stopColor: '#ffffff' }),
                                h('stop', { key: 'b', offset: '70%', stopColor: '#f0eee8' }),
                                h('stop', { key: 'c', offset: '100%', stopColor: '#d8d3c8' }),
                            ]),
                        ]),
                        h('rect', { key: 'bg', x: -0.5, y: -0.5, width: 15, height: 15, fill: '#e7cfa4' }),
                        h('g', { key: 'lines', stroke: '#8d7350' }, ...lines),
                        h('g', { key: 'stars', fill: '#6f5a3d' }, ...stars),
                        h('g', { key: 'stones' }, ...stones),
                        h('g', { key: 'rings' }, ...rings),
                    ]),
                    h('div', { key: 'grid', className: 'dsh-gomoku-grid' }, cells.map((cell) => h('button', {
                        key: `${cell.row}:${cell.col}`,
                        type: 'button',
                        className: 'dsh-gomoku-cell',
                        'aria-label': cell.color === 0
                            ? (disabled ? t('emptyCell', { cell: cell.label }) : t('playHere', { cell: cell.label }))
                            : (cell.color === game?.humanColor ? t('occupiedOwn', { cell: cell.label }) : t('occupiedAi', { cell: cell.label })),
                        title: cell.label,
                        disabled: disabled || cell.color !== 0,
                        onClick: () => onPlay(cell.label),
                    }))),
                ]),
            ]);
        };
        /**
         * 状态行：轮次、结果或提示。
         * @param game - 当前对局或 null。
         * @param t - 当前语言的取词函数。
         * @returns 一句话状态。
         */
        const statusText = (game, t) => {
            if (game === null)
                return t('empty');
            if (game.undoRequest?.requester === 'human')
                return t('undoPending');
            switch (game.status) {
                case 'human-win': return t('winHuman');
                case 'ai-win': return t('winAi');
                case 'draw': return t('draw');
                case 'playing':
                    return [
                        game.turn === 'human' ? t('yourTurn') : t('waiting'),
                        game.moveCount > 0 ? t('moves', { n: game.moveCount }) : '',
                        game.last === null ? '' : t('lastMove', { cell: `${COLUMN_LETTERS[game.last.col - 1]}${game.last.row}` }),
                    ].filter((part) => part.length > 0).join(' · ');
                default:
                    return t('over');
            }
        };
        /** 棋盘面板；收起或还没有会话时不渲染。 */
        const Panel = ({ sessionId, locale }) => {
            useLocaleRevision(locale);
            const t = locale.bind(NS);
            const [open, setOpen] = useOpen(sessionId);
            const { game, error, loading, pending, play, restart, decide } = useGame(sessionId, t, open && sessionId !== undefined);
            if (!open || sessionId === undefined)
                return null;
            const playable = game !== null && game.status === 'playing' && game.turn === 'human' && !pending;
            const result = game !== null && game.status !== 'playing';
            const request = game?.undoRequest;
            const pendingByHuman = request?.requester === 'human';
            const pendingByAi = request?.requester === 'ai';
            const removable = game !== null && game.moveCount > 0 && !pending && request === undefined;
            const footer = game === null
                ? t('hint')
                : (result
                    ? statusText(game, t)
                    : `${game.humanColor === BLACK ? t('youBlack') : t('youWhite')} · ${t('hint')}`);
            /** 悔棋按钮的文案：本人请求时的状态与图标。 */
            const undoLabel = pendingByHuman ? t('undoPending') : t('undo');
            return h('div', { className: 'dsh-gomoku-panel' }, [
                h(Styles, { key: 'style' }),
                h('div', { key: 'head', className: 'dsh-gomoku-head' }, [
                    h('span', { key: 'title', className: 'dsh-gomoku-title' }, t('title')),
                    h('span', { key: 'status', className: 'dsh-gomoku-status' }, loading ? t('loading') : statusText(game, t)),
                    h('span', { key: 'spacer', className: 'dsh-gomoku-spacer' }),
                    h('button', {
                        key: 'undo',
                        type: 'button',
                        className: 'dsh-gomoku-action',
                        disabled: !removable,
                        title: removable ? t('undoAsk') : undefined,
                        onClick: () => void decide('request'),
                    }, undoLabel),
                    h('button', {
                        key: 'new',
                        type: 'button',
                        className: 'dsh-gomoku-action',
                        disabled: pending,
                        onClick: () => void restart(),
                    }, t('newGame')),
                    h('button', {
                        key: 'hide',
                        type: 'button',
                        className: 'dsh-gomoku-action',
                        onClick: () => setOpen(false),
                    }, t('collapse')),
                ]),
                game === null
                    ? h('div', { key: 'empty', className: 'dsh-gomoku-foot' }, t('empty'))
                    : h(Board, { key: 'board', game, t, disabled: !playable, onPlay: (cell) => void play(cell) }),
                pendingByAi
                    ? h('div', { key: 'undo-ask', className: 'dsh-gomoku-undo-ask' }, [
                        h('span', { key: 'text', className: 'dsh-gomoku-undo-text' }, t('undoWait', { n: game === null || request === undefined ? '' : String(game.moveCount - request.keep) })),
                        h('span', { key: 'spacer', className: 'dsh-gomoku-spacer' }),
                        h('button', {
                            key: 'accept',
                            type: 'button',
                            className: 'dsh-gomoku-action dsh-gomoku-accept',
                            disabled: pending,
                            onClick: () => void decide('accept'),
                        }, t('undoAccept')),
                        h('button', {
                            key: 'reject',
                            type: 'button',
                            className: 'dsh-gomoku-action',
                            disabled: pending,
                            onClick: () => void decide('reject'),
                        }, t('undoReject')),
                    ])
                    : null,
                h('div', { key: 'foot', className: 'dsh-gomoku-foot' }, [
                    h('span', {
                        key: 'hint',
                        className: result ? 'dsh-gomoku-result' : undefined,
                    }, footer),
                    h('span', { key: 'spacer', className: 'dsh-gomoku-spacer' }),
                    error.length > 0 ? h('span', { key: 'error', className: 'dsh-gomoku-error' }, error) : null,
                ]),
            ]);
        };
        /** 输入框工具行里的开关按钮。 */
        const Toggle = ({ sessionId, locale }) => {
            useLocaleRevision(locale);
            const t = locale.bind(NS);
            const [open, setOpen] = useOpen(sessionId);
            if (sessionId === undefined)
                return null;
            return h(React.Fragment, null, [
                h(Styles, { key: 'style' }),
                h('button', {
                    key: 'button',
                    type: 'button',
                    className: 'dsh-gomoku-toggle',
                    'aria-label': open ? t('close') : t('open'),
                    'aria-pressed': open ? 'true' : 'false',
                    title: open ? t('close') : t('open'),
                    onClick: () => setOpen(!open),
                }, h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true }, [
                    h('rect', { key: 'r', x: 1.5, y: 1.5, width: 13, height: 13, rx: 2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
                    h('line', { key: 'v1', x1: 6, y1: 2, x2: 6, y2: 14, stroke: 'currentColor', strokeWidth: 0.8, opacity: 0.55 }),
                    h('line', { key: 'v2', x1: 10, y1: 2, x2: 10, y2: 14, stroke: 'currentColor', strokeWidth: 0.8, opacity: 0.55 }),
                    h('line', { key: 'h1', x1: 2, y1: 6, x2: 14, y2: 6, stroke: 'currentColor', strokeWidth: 0.8, opacity: 0.55 }),
                    h('line', { key: 'h2', x1: 2, y1: 10, x2: 14, y2: 10, stroke: 'currentColor', strokeWidth: 0.8, opacity: 0.55 }),
                    h('circle', { key: 'b1', cx: 6, cy: 6, r: 1.7, fill: 'currentColor' }),
                    h('circle', { key: 'w1', cx: 10, cy: 10, r: 1.7, fill: 'var(--dsw-alias-bg-layer-1)', stroke: 'currentColor', strokeWidth: 0.8 }),
                ])),
            ]);
        };
        /**
         * 取插槽传进来的会话 id。
         * @param props - 插槽的标准 props；老版本只给会话快照。
         * @returns 会话 id，两者都没有时 undefined。
         */
        const sessionIdOf = (props) => props.sessionId ?? props.session?.id;
        return {
            inject: ['slots', 'locale'],
            apply(ctx) {
                ctx.effect(() => ctx.locale.register(NS, 'zh', ZH));
                ctx.effect(() => ctx.locale.register(NS, 'en', EN));
                const locale = ctx.locale;
                ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
                    name: 'conversation.input.left',
                    id: 'gomoku-toggle',
                    order: 60,
                    label: () => locale.bind(NS)('title'),
                }, (props) => h(Toggle, { sessionId: sessionIdOf(props), locale }))));
                ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
                    name: 'conversation.input.dock',
                    id: 'gomoku-panel',
                    order: 30,
                    label: () => locale.bind(NS)('title'),
                }, (props) => h(Panel, { sessionId: sessionIdOf(props), locale }))));
            },
        };
    },
});
