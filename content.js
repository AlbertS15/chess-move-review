(() => {
  'use strict';

  const settings = { enabled: true, depth: 12, colorMode: 'auto', debug: false };
  let game = null;
  let knownPlies = [];
  let analyzing = false;
  let lastEvalKey = '';
  let debounceTimer = null;
  let initialized = false;

  let lastSeenBoard = null;
  let lastProcessedBoard = null;

  const VERDICTS = {
    brilliant:  { label: 'Блестяще',    cls: 'cmr-brilliant' },
    best:       { label: 'Лучший ход',  cls: 'cmr-best' },
    excellent:  { label: 'Отлично',     cls: 'cmr-excellent' },
    good:       { label: 'Хорошо',      cls: 'cmr-good' },
    inaccuracy: { label: 'Неточность',  cls: 'cmr-inaccuracy' },
    mistake:    { label: 'Ошибка',      cls: 'cmr-mistake' },
    blunder:    { label: 'Зевок',       cls: 'cmr-blunder' }
  };

  const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

  function dbg(...args) {
    if (settings.debug) console.log('%c[Ход-ревью]', 'color:#81b64c;font-weight:bold', ...args);
  }

  function newGame() {
    game = new Chess();
    knownPlies = [];
    initialized = false;
  }

  function loadSettings() {
    chrome.storage.sync.get(
      { enabled: true, depth: 12, colorMode: 'auto', debug: false },
      (s) => Object.assign(settings, s)
    );
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const key of Object.keys(changes)) settings[key] = changes[key].newValue;
  });

  function deepQueryAll(selector, root = document) {
    const out = [];
    const walk = (r) => {
      try { out.push(...r.querySelectorAll(selector)); } catch (e) {}
      for (const el of r.querySelectorAll('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  }

  function extractSanTokens() {
    const plies = deepQueryAll('wc-move, wc-simple-move-list wc-move, .node .node-highlight-content');
    if (plies.length) {
      const tokens = plies
        .map((el) => (el.textContent || '').trim().replace(/[!?]+$/, ''))
        .filter((t) => /^[a-hKQRBNO0]/.test(t));
      if (tokens.length) return tokens;
    }

    const containers = deepQueryAll(
      'wc-simple-move-list, #move-list-component, .vertical-move-list, [class*="move-list" i], [class*="moveList" i]'
    );
    let text = '';
    for (const c of containers) {
      const t = (c.textContent || '').replace(/\s+/g, ' ').trim();
      if (t.length > text.length) text = t;
    }
    if (!text) return null;

    const results = /^(1-0|0-1|1\/2-1\/2|\*)$/;
    const tokens = text
      .replace(/\b\d+\s*\.(\.\.)?\s*/g, ' ')
      .split(/\s+/)
      .map((t) => t.replace(/[!?]+$/, ''))
      .filter((t) => t && !results.test(t))
      .filter((t) => /^[a-hKQRBNO0][^\s]*$/.test(t));
    return tokens.length ? tokens : null;
  }

  function normalizeSan(san) {
    return san.replace(/[+#!?]+$/, '');
  }

  function applySan(san) {
    try {
      return game.move(san) || null;
    } catch (e) {
      return null;
    }
  }

  function uciToSan(fen, uci) {
    if (!uci) return null;
    try {
      const probe = new Chess(fen);
      const mv = probe.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined
      });
      return mv ? mv.san : null;
    } catch (e) {
      return null;
    }
  }

  function sendEval(fen, depth) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'EVAL', fen, depth }, (resp) => {
          if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
          else resolve(resp || { error: 'no response' });
        });
      } catch (e) {
        resolve({ error: String(e) });
      }
    });
  }

  function detectUserColor() {
    if (settings.colorMode === 'white') return 'w';
    if (settings.colorMode === 'black') return 'b';
    if (settings.colorMode === 'both') return null;
    const board = deepQueryAll('wc-chess-board, .board')[0];
    if (!board) return null;
    const flipped =
      board.hasAttribute('flipped') ||
      board.classList.contains('flipped') ||
      (board.getAttribute('orientation') || '').toLowerCase() === 'black';
    dbg('auto color detection: flipped =', flipped);
    return flipped ? 'b' : 'w';
  }

  function materialAttackersOn(fen, square) {
    const probe = new Chess(fen);
    let worst = 0;
    for (const m of probe.moves({ verbose: true })) {
      if (m.to === square && m.captured) worst = Math.max(worst, PIECE_VALUES[m.captured] || 0);
    }
    return worst;
  }

  function isSacrifice(fenBefore, move) {
    const movedValue = PIECE_VALUES[move.piece] || 0;
    const gained = move.captured ? PIECE_VALUES[move.captured] : 0;
    if (movedValue <= gained) return false;

    const after = new Chess(fenBefore);
    after.move(move.san);
    const fenAfter = after.fen();
    const capturable = materialAttackersOn(fenAfter, move.to);
    if (capturable === 0) return false;

    let defended = false;
    for (const m of after.moves({ verbose: true })) {
      if (m.to === move.to) { defended = true; break; }
    }
    if (!defended) return true;
    return capturable < movedValue;
  }

  function classify(loss, sacrifice) {
    if (loss <= 10) return sacrifice ? 'brilliant' : 'best';
    if (loss <= 30) return 'excellent';
    if (loss <= 90) return 'good';
    if (loss <= 180) return 'inaccuracy';
    if (loss <= 350) return 'mistake';
    return 'blunder';
  }

  function findBoardEl() {
    return deepQueryAll('wc-chess-board, .board')[0] || null;
  }

  function positionBadge(badge, offsetRight) {
    const boardEl = findBoardEl();
    if (!boardEl) return;
    const rect = boardEl.getBoundingClientRect();
    badge.style.top = Math.max(8, rect.top + window.scrollY - 14) + 'px';
    badge.style.left =
      Math.max(8, offsetRight ? rect.right + window.scrollX - badge.offsetWidth - 8 : rect.left + window.scrollX + 8) + 'px';
  }

  function showThinking() {
    if (!settings.enabled) return;
    let badge = document.getElementById('cmr-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'cmr-badge';
      document.body.appendChild(badge);
    }
    badge.className = 'cmr cmr-thinking';
    badge.textContent = 'оцениваю ход…';
    positionBadge(badge, false);
  }

  function showBadge(kind, bestSan, evalCp, moverColor) {
    const verdict = VERDICTS[kind];
    if (!verdict) return;

    let badge = document.getElementById('cmr-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'cmr-badge';
      document.body.appendChild(badge);
    }

    const sign = evalCp >= 0 ? '+' : '';
    const evalTxt = Math.abs(evalCp) >= 9000 ? 'мат' : sign + (evalCp / 100).toFixed(1);

    badge.className = 'cmr ' + verdict.cls;
    badge.textContent = '';

    const label = document.createElement('span');
    label.className = 'cmr-label';
    label.textContent = verdict.label;
    badge.appendChild(label);

    const evalSpan = document.createElement('span');
    evalSpan.className = 'cmr-eval';
    evalSpan.textContent = evalTxt;
    badge.appendChild(evalSpan);

    if (bestSan) {
      const bestSpan = document.createElement('span');
      bestSpan.className = 'cmr-best';
      bestSpan.textContent = 'лучше: ' + bestSan;
      badge.appendChild(bestSpan);
    }

    positionBadge(badge, moverColor !== 'b');
    dbg('badge:', verdict.label, '| eval:', evalTxt, bestSan ? '| best: ' + bestSan : '');
  }

  function showErrorBadge(message) {
    if (!settings.debug) { hideBadge(); return; }
    let badge = document.getElementById('cmr-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'cmr-badge';
      document.body.appendChild(badge);
    }
    badge.className = 'cmr cmr-blunder';
    badge.textContent = 'ошибка: ' + message;
    positionBadge(badge, false);
  }

  function hideBadge() {
    const badge = document.getElementById('cmr-badge');
    if (badge) badge.remove();
  }

  async function evaluateLastMove(fenBefore, move) {
    if (analyzing) return;
    analyzing = true;
    showThinking();

    try {
      const fenAfter = game.fen();
      dbg('evaluating', move.san, '| mover:', move.color, '| depth:', settings.depth);
      const [before, after] = await Promise.all([
        sendEval(fenBefore, settings.depth),
        sendEval(fenAfter, settings.depth)
      ]);

      if (before.error || after.error) {
        dbg('eval failed:', before.error || after.error);
        showErrorBadge('движок: ' + (before.error || after.error));
        return;
      }

      const evalBefore = before.cp;
      const evalAfterMover = -after.cp;
      const loss = evalBefore - evalAfterMover;

      let bestSan = null;
      const playedUci = move.from + move.to + (move.promotion || '');
      if (before.best && playedUci !== before.best) bestSan = uciToSan(fenBefore, before.best);

      const sacrifice = loss <= 10 && isSacrifice(fenBefore, move);
      const kind = classify(loss, sacrifice);
      showBadge(kind, bestSan, evalBefore, move.color);
    } finally {
      analyzing = false;
    }
  }

  function maybeEvaluate(fenBefore, move) {
    const userColor = detectUserColor();
    if (userColor && userColor !== move.color) {
      dbg('skip: not user move (mover', move.color + ')');
      return;
    }
    const key = game.history().join('|');
    if (key === lastEvalKey || analyzing) return;
    lastEvalKey = key;
    evaluateLastMove(fenBefore, move);
  }

  function handleTokenUpdate(tokens) {
    if (tokens.length < knownPlies.length) newGame();
    if (tokens.length === knownPlies.length) return;

    if (!initialized) {
      initialized = true;
      for (const t of tokens) {
        if (!applySan(normalizeSan(t))) {
          dbg('sync failed at token:', t);
          knownPlies = tokens.slice();
          return;
        }
        knownPlies.push(t);
      }
      dbg('synced existing game:', knownPlies.length, 'plies');
      return;
    }

    while (knownPlies.length < tokens.length) {
      const idx = knownPlies.length;
      const san = normalizeSan(tokens[idx]);
      const fenBefore = game.fen();
      const mv = applySan(san);
      if (!mv) {
        dbg('cannot apply move:', san, 'at fen', fenBefore);
        knownPlies = tokens.slice();
        return;
      }
      knownPlies.push(tokens[idx]);
      dbg('move played:', mv.san, '(', mv.color + ')');

      if (knownPlies.length === tokens.length) maybeEvaluate(fenBefore, mv);
    }
  }

  function readBoard() {
    const boardEl = findBoardEl();
    if (!boardEl) return null;
    const map = {};
    for (const p of boardEl.querySelectorAll('.piece')) {
      const sq = /square-(\d)(\d)/.exec(p.className);
      const pc = /\b([wb][pkqrbn])\b/.exec(p.className);
      if (sq && pc) map[sq[1] + sq[2]] = pc[1];
    }
    return Object.keys(map).length ? map : null;
  }

  function boardsEqual(a, b) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => a[k] === b[k]);
  }

  function boardToLegalMove(prev, cur) {
    const changed = [];
    for (const sq of new Set([...Object.keys(prev), ...Object.keys(cur)])) {
      if (prev[sq] !== cur[sq]) changed.push(sq);
    }
    if (!changed.length || changed.length > 4) return null;

    const moves = game.moves({ verbose: true });
    for (const m of moves) {
      const from = m.from, to = m.to;
      if (!prev[from]) continue;
      if (prev[from] !== m.color + m.piece) continue;
      if (!changed.includes(from) || !changed.includes(to)) continue;
      const expected = m.promotion ? m.color + m.promotion : m.color + m.piece;
      if (cur[to] !== expected) continue;
      return m;
    }
    return null;
  }

  function handleBoardUpdate(board) {
    if (!lastSeenBoard || !boardsEqual(board, lastSeenBoard)) {
      lastSeenBoard = board;
      return;
    }
    if (!lastProcessedBoard) {
      lastProcessedBoard = board;
      dbg('board watcher: initial snapshot,', Object.keys(board).length, 'pieces');
      return;
    }
    if (boardsEqual(board, lastProcessedBoard)) return;

    const prev = lastProcessedBoard;
    lastProcessedBoard = board;
    lastSeenBoard = board;

    if (game.history().length > 0 && Object.keys(board).length === 32) {
      newGame();
      dbg('board watcher: new game detected');
    }

    const mv = boardToLegalMove(prev, board);
    if (!mv) {
      dbg('board watcher: unrecognized change, resynced');
      return;
    }

    const fenBefore = game.fen();
    const applied = game.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    if (!applied) {
      dbg('board watcher: illegal move rejected:', mv.from + mv.to);
      return;
    }
    dbg('board watcher: move played:', applied.san, '(', applied.color + ')');
    maybeEvaluate(fenBefore, applied);
  }

  function update() {
    if (!settings.enabled) { hideBadge(); return; }
    if (!game) newGame();

    const tokens = extractSanTokens();
    if (tokens) {
      dbg('move list found,', tokens.length, 'plies');
      handleTokenUpdate(tokens);
      return;
    }

    const board = readBoard();
    if (board) {
      handleBoardUpdate(board);
    } else {
      dbg('neither move list nor board detected on this page');
    }
  }

  function scheduleUpdate() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(update, 350);
  }

  function start() {
    loadSettings();
    newGame();
    const observer = new MutationObserver(scheduleUpdate);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    setInterval(update, 1500);
    dbg('started on', location.href);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
