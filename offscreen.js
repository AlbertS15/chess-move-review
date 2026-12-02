let engine = null;
let engineReady = null;
let current = null;
const queue = [];

const EVAL_TIMEOUT_MS = 30000;

function ensureEngine() {
  if (engineReady) return engineReady;

  engine = new Worker('engine/stockfish.js');
  engineReady = new Promise((resolve, reject) => {
    const failTimer = setTimeout(() => reject(new Error('engine init timeout')), 20000);

    engine.onmessage = (e) => {
      const line = String(e.data);
      if (line.startsWith('uciok')) {
        engine.postMessage('isready');
      } else if (line.startsWith('readyok')) {
        clearTimeout(failTimer);
        resolve();
      } else if (current) {
        if (line.startsWith('info') && line.includes(' pv ')) {
          const cp = /score cp (-?\d+)/.exec(line);
          const mate = /score mate (-?\d+)/.exec(line);
          const pv = / pv (.+)$/.exec(line);
          if (cp) {
            current.result = { cp: parseInt(cp[1], 10), mate: 0, best: pv ? pv[1].trim().split(/\s+/)[0] : null };
          } else if (mate) {
            const m = parseInt(mate[1], 10);
            current.result = {
              cp: m > 0 ? 10000 - m * 10 : -10000 - m * 10,
              mate: m,
              best: pv ? pv[1].trim().split(/\s+/)[0] : null
            };
          }
        } else if (line.startsWith('bestmove')) {
          const done = current;
          current = null;
          if (done.timer) clearTimeout(done.timer);
          done.resolve(done.result || { error: 'no score' });
          pump();
        }
      }
    };

    engine.onerror = (err) => {
      clearTimeout(failTimer);
      reject(new Error('engine worker error: ' + (err && err.message)));
    };
  });

  engine.postMessage('uci');
  return engineReady;
}

function pump() {
  if (current || queue.length === 0) return;
  current = queue.shift();
  current.timer = setTimeout(() => {
    const done = current;
    current = null;
    try { engine.postMessage('stop'); } catch (e) {}
    done.resolve({ error: 'timeout' });
    pump();
  }, EVAL_TIMEOUT_MS);
  engine.postMessage('position fen ' + current.fen);
  engine.postMessage('go depth ' + current.depth);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'EVAL' || !msg.fen) return;

  ensureEngine()
    .then(() => {
      return new Promise((resolve) => {
        queue.push({ fen: msg.fen, depth: msg.depth || 12, resolve, result: null, timer: null });
        pump();
      });
    })
    .then(sendResponse)
    .catch((err) => sendResponse({ error: String(err) }));
  return true;
});
