(() => {
  'use strict';

  const settings = { enabled: true, depth: 12, colorMode: 'auto' };
  let game = null;
  let knownPlies = [];
  let analyzing = false;
  let lastEvalKey = '';
  let debounceTimer = null;
  let initialized = false;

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

  function newGame() {
    game = new Chess();
    knownPlies = [];
  }

  function loadSettings() {
    chrome.storage.sync.get(
      { enabled: true, depth: 12, colorMode: 'auto' },
      (s) => Object.assign(settings, s)
    );
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const key of Object.keys(changes)) {
      settings[key] = changes[key].newValue;
    }
  });

  function extractSanTokens() {
    const containers = document.querySelectorAll(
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
      const mv = game.move(san);
      return mv || null;
    } catch (e) {
      return null;
    }
  }

  function sanToUci(san) {
    const probe = new Chess(game.fen());
    const mv = probe.move(san);
    return mv ? mv.from + mv.to + (mv.promotion || '') : null;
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
          if (chrome.runtime.lastError) {
            resolve({ error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { error: 'no response' });
          }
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
    const board = document.querySelector('wc-chess-board, .board, wc-chess-board > *');
    if (!board) return null;
    const flipped =
      board.hasAttribute('flipped') ||
      board.classList.contains('flipped') ||
      (board.getAttribute('orientation') || '').toLowerCase() === 'black';
    return flipped ? 'b' : 'w';
  }

  function materialAfterCapture(fen, from, to) {
    const probe = new Chess(fen);
    const moves = probe.moves({ verbose: true });
    let worst = 0;
    for (const m of moves) {
      if (m.to === to && m.captured) worst = Math.max(worst, PIECE_VALUES[m.captured] || 0);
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
    const attackers = materialAfterCapture(fenAfter, move.to, move.to);
    if (attackers === 0) return false;

    let defended = false;
    for (const m of after.moves({ verbose: true })) {
      if (m.to === move.to) { defended = true; break; }
    }
    const capturedHere = materialAfterCapture(fenAfter, move.to, move.to);
    if (!defended) return true;
    return capturedHere < movedValue;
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
    return document.querySelector('wc-chess-board') || document.querySelector('.board');
  }

  function showBadge(kind, bestSan, loss, moverColor) {
    const verdict = VERDICTS[kind];
    if (!verdict) return;

    let badge = document.getElementById('cmr-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'cmr-badge';
      document.body.appendChild(badge);
    }

    const sign = loss >= 0 ? '+' : '';
    const evalTxt = Math.abs(loss) >= 9000
      ? 'мат'
      : sign + (loss / 100).toFixed(1);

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

    if (bestSan && loss > 90) {
      const bestSpan = document.createElement('span');
      bestSpan.className = 'cmr-best';
      bestSpan.textContent = 'лучше: ' + bestSan;
      badge.appendChild(bestSpan);
    }

    const boardEl = findBoardEl();
    if (boardEl) {
      const rect = boardEl.getBoundingClientRect();
      const top = rect.top + window.scrollY - 14;
      const left = moverColor === 'b'
        ? rect.left + window.scrollX + 8
        : rect.right + window.scrollX - badge.offsetWidth - 8;
      badge.style.top = Math.max(8, top) + 'px';
      badge.style.left = Math.max(8, left) + 'px';
    }
  }

  function showThinking() {
    let badge = document.getElementById('cmr-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'cmr-badge';
      document.body.appendChild(badge);
    }
    badge.className = 'cmr cmr-thinking';
    badge.textContent = 'оцениваю ход…';
    const boardEl = findBoardEl();
    if (boardEl) {
      const rect = boardEl.getBoundingClientRect();
      badge.style.top = Math.max(8, rect.top + window.scrollY - 14) + 'px';
      badge.style.left = Math.max(8, rect.right + window.scrollX - 140) + 'px';
    }
  }

  async function evaluateLastMove(fenBefore, move) {
    if (analyzing) return;
    analyzing = true;
    const mover = move.color;
    showThinking();

    try {
      const fenAfter = game.fen();
      const [before, after] = await Promise.all([
        sendEval(fenBefore, settings.depth),
        sendEval(fenAfter, settings.depth)
      ]);

      if (before.error || after.error) {
        hideBadge();
        return;
      }

      const evalBefore = before.cp;
      const evalAfterMover = -after.cp;
      const loss = evalBefore - evalAfterMover;

      const bestUci = before.best;
      let bestSan = uciToSan(fenBefore, bestUci);
      if (bestSan && bestUci) {
        const playedUci = move.from + move.to + (move.promotion || '');
        if (playedUci === bestUci) bestSan = null;
      }

      const sacrifice = loss <= 10 && isSacrifice(fenBefore, move);
      const kind = classify(loss, sacrifice);
      showBadge(kind, bestSan, evalBefore, mover);
    } finally {
      analyzing = false;
    }
  }

  function hideBadge() {
    const badge = document.getElementById('cmr-badge');
    if (badge) badge.remove();
  }

  function handleNewMoves(tokens) {
    if (!initialized) {
      initialized = true;
      for (const t of tokens) {
        if (!applySan(normalizeSan(t))) break;
        knownPlies.push(t);
      }
      return;
    }

    while (knownPlies.length < tokens.length) {
      const san = normalizeSan(tokens[knownPlies.length]);
      const fenBefore = game.fen();
      const mover = game.turn();
      const mv = applySan(san);
      if (!mv) {
        knownPlies = tokens.slice();
        return;
      }
      knownPlies.push(tokens[knownPlies.length]);

      const userColor = detectUserColor();
      const isUserMove = !userColor || userColor === mover;
      const isNewest = knownPlies.length === tokens.length;

      if (isUserMove && isNewest && !analyzing) {
        const key = tokens.join('|');
        if (key !== lastEvalKey) {
          lastEvalKey = key;
          evaluateLastMove(fenBefore, mv);
        }
      }
    }
  }

  function update() {
    if (!settings.enabled) { hideBadge(); return; }
    if (!game) newGame();

    const tokens = extractSanTokens();
    if (!tokens) return;

    if (tokens.length < knownPlies.length) {
      newGame();
      initialized = false;
    }

    if (tokens.length === knownPlies.length) return;

    let probe = new Chess();
    let valid = true;
    for (const t of tokens) {
      if (!probe.move(normalizeSan(t))) { valid = false; break; }
    }
    if (!valid) return;

    handleNewMoves(tokens);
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
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
