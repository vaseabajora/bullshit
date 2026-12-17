// The draw of the pot: every cigarette in it rides past on a belt in its owner's colour, slower and slower, and the one
// that stops under the pointer wins. The server has already picked the winner; this only shows it. See `bet` in index.html.
(() => {
  'use strict';
  const SB = window.SB;
  const { span, esc } = SB;
  const CIG = 2, CELL = CIG + 1;        // columns: a cigarette, then a gap
  const PAPER = 4;                      // rows of paper between the ember and the filter
  const ROWS = PAPER + 4;               // pointer, ember, paper, filter, name
  const TRAVEL = 60, SPIN_MS = 7500;    // cigarettes that pass before the winning one, and how long that takes
  const TAKE_MS = 1100;                 // then the winner's colour spreads over the belt: they take it all
  const MAX_COLS = 61, FRAME_MS = 33;

  const style = document.createElement('style');
  style.textContent = `
.out .belt{line-height:1;overflow:hidden;margin:.5rem 0}
.belt .edge{-webkit-mask-image:linear-gradient(90deg,transparent,#000 15%,#000 85%,transparent);mask-image:linear-gradient(90deg,transparent,#000 15%,#000 85%,transparent)}
.belt .filter{color:#e0a060}
.belt .lit{color:#ffd000;text-shadow:0 0 10px #ff6a00,0 0 22px #ff2e63}`;
  document.head.append(style);

  function shuffled(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // the cigarettes on the belt: the whole pot, shuffled, again and again, so everyone shows up as often as they have tickets
  function load(stakes, winner, length, stop) {
    const tickets = stakes.flatMap(s => Array(s.n).fill(s)), belt = [];
    while (belt.length < length) belt.push(...shuffled(tickets));
    belt[stop] = winner;
    return belt;
  }

  // one row of text from a class and a character per column; neighbours with the same class share a span
  function row(cols, at) {
    let html = '', cls = null, text = '';
    const flush = () => { html += cls ? span(cls, text) : text; text = ''; };
    for (let x = 0; x < cols; x++) {
      const [c, ch] = at(x);
      if (c !== cls) { flush(); cls = c; }
      text += ch;
    }
    flush();
    return html;
  }

  // The belt moved by `offset` columns. `blur` is the paper's character, thinner at speed; cigarettes closer than `taken`
  // columns to the pointer are the winner's already.
  function frame(belt, cols, offset, blur, winner, taken) {
    const mid = cols >> 1, under = Math.floor((offset + mid) / CELL);
    const cell = x => {
      const col = x + offset, i = Math.floor(col / CELL);
      return col - i * CELL < CIG ? i : -1;  // -1: the gap
    };
    const owner = (x, i) => Math.abs(x - mid) < taken ? winner : belt[i];
    const lit = (x, i) => i === under || Math.abs(x - mid) < taken;
    const part = (cls, ch) => row(cols, x => { const i = cell(x); return i < 0 ? ['', ' '] : [cls(x, i), ch]; });
    const now = taken ? winner : belt[under], name = taken ? `★ ${now.name} ★` : now.name;
    const paper = part((x, i) => owner(x, i).cls, blur);
    return [
      ' '.repeat(mid) + span('y', '▼'),
      `<span class="edge" style="display:inline-block">${[part((x, i) => lit(x, i) ? 'lit' : 'd', '▓'), ...Array(PAPER).fill(paper), part(() => 'filter', '█')].join('\n')}</span>`,
      ' '.repeat(Math.max(0, mid - (name.length >> 1))) + span(now.cls, esc(name)),
    ].join('\n');
  }

  function columns(el) {
    const probe = document.createElement('span');
    probe.textContent = '█'.repeat(20);
    el.append(probe);
    const width = probe.offsetWidth / 20;
    probe.remove();
    return Math.max(15, Math.min(MAX_COLS, Math.floor(el.clientWidth / width) || MAX_COLS)) | 1;  // odd, so there is a middle
  }

  // Plays the draw, then calls done() once. In a hidden tab it waits until someone looks.
  SB.endSpin = () => { };
  SB.spinPot = async (stakes, winner, done) => {
    SB.endSpin();  // one at a time: an unfinished draw shows its result first
    const el = SB.print(`<pre class="belt">${'\n'.repeat(ROWS - 1)} </pre>`).firstChild;
    el.setAttribute('aria-hidden', 'true');  // screen readers get the result lines, not the frames
    const cols = columns(el), mid = cols >> 1;
    const visible = Math.ceil(cols / CELL);
    const stop = visible + TRAVEL, belt = load(stakes, winner, stop + visible + 1, stop);
    const start = visible * CELL, end = stop * CELL - mid;  // `end` puts the winning cigarette's first column under the pointer
    let over = false;
    const draw = (offset, blur, taken) => { el.innerHTML = frame(belt, cols, offset, blur, winner, taken); };
    const finish = SB.endSpin = () => {
      if (over) return;
      over = true;
      draw(end, '█', cols);
      done();
    };
    if (document.hidden) {
      while (document.hidden && !over) await new Promise(r => document.addEventListener('visibilitychange', r, { once: true }));
      el.scrollIntoView({ block: 'center' });  // the chat may have moved on while nobody looked
    }
    if (SB.reduce) return finish();

    const play = async (ms, step) => {
      for (let t0 = performance.now(), t = 0; t < 1 && !over;) {
        t = Math.min(1, (performance.now() - t0) / ms);
        step(t);
        await SB.sleep(FRAME_MS);
      }
    };
    await play(SPIN_MS, t => {
      const speed = (1 - t) ** 2;
      draw(Math.floor(start + (end - start) * (1 - (1 - t) ** 3)), speed > .5 ? '░' : speed > .25 ? '▒' : speed > .1 ? '▓' : '█', 0);
    });
    await play(700, t => draw(end, t * 6 % 2 < 1 ? '█' : '▒', 0));  // the winning moment blinks
    await play(TAKE_MS, t => draw(end, '█', 1 + t * mid));
    finish();
  };
})();
