#!/usr/bin/env node
// Combine "before" and "after" shots into one card for the PR, in the same style as diagram.mjs.
//
//   node pair.mjs --before 01-list-before.png --after 01-list-after.png --out docs/pr/<slug>/01-list.png --diff
//
// Several states in one card (hover, open menu, error…): repeat --before/--after, one --row title each.
//   node pair.mjs --row "Обычное" --before a1.png --after b1.png --row "Наведение" --before a2.png --after b2.png --out …
//
// Why one image instead of a Markdown table: GitHub squeezes each table cell to ~430px, so desktop
// crops become unreadable. The card picks the layout itself — side by side only when each shot is
// narrow enough to stay readable (≤ 520 CSS px), otherwise stacked at full width.
//
// --diff finds what changed and outlines it: red dashed on "before" (removed or changed), green on
// "after" (added or changed). Rows of the two shots are aligned first, like lines in a text diff, so
// an inserted list item is one green box and the rows it pushed down are NOT reported as changes.
// Use it on shots WITHOUT --mark (marks differ between shots and would show up as changes). Shots of
// different width (different viewport, --text cards without --min-width) cannot be compared and get
// a warning; if more than half of the picture differs, outlines are skipped with a warning.
//
// Options: --title "Список статей"  --lang ru|en  --layout auto|side|stack  --scale 2 (pixel ratio of the shots)
//          --caption-before "…" --caption-after "…" (short note under each panel)
//          --crop x,y,w,h      the same crop for every shot, in CSS px (shot pixels / --scale)
//          --max-width 1000    scale wider shots down to this many CSS px. Off by default: a mild downscale of flat UI
//                              makes the PNG heavier (resampling adds colours); 1000 or less helps heavy photo-like cards.
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { launchBrowser, parseArgs, runMain } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), {
  options: ['out', 'title', 'lang', 'layout', 'scale', 'caption-before', 'caption-after', 'crop', 'max-width'],
  flags: ['diff'],
  repeatable: ['before', 'after', 'row'],
});

runMain(async () => {
  const befores = args.before ?? [];
  const afters = args.after ?? [];
  if (!befores.length || befores.length !== afters.length || typeof args.out !== 'string') {
    throw new Error('Нужны --out и пары --before/--after (поровну). Подробности в начале файла.');
  }
  const crop = typeof args.crop === 'string' ? args.crop.split(',').map(Number) : null;
  if (crop && (crop.length !== 4 || crop.some((n) => !Number.isFinite(n)))) throw new Error(`--crop "${args.crop}": нужен формат x,y,w,h в CSS px`);
  const scale = Number(args.scale ?? 2);
  const dataUrl = (file) => `data:image/png;base64,${readFileSync(file).toString('base64')}`;
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ deviceScaleFactor: scale, viewport: { width: 2400, height: 1200 } });
    await page.setContent('<!doctype html><meta charset="utf-8"><body></body>');
    const result = await page.evaluate(renderPair, {
      rows: befores.map((b, i) => ({ before: dataUrl(b), after: dataUrl(afters[i]), title: typeof args.row?.[i] === 'string' ? args.row[i] : '' })),
      scale,
      lang: args.lang === 'en' ? 'en' : 'ru',
      title: typeof args.title === 'string' ? args.title : '',
      layout: args.layout ?? 'auto',
      diff: Boolean(args.diff),
      crop,
      maxWidth: Number(args['max-width'] ?? 0) || Infinity,
      captions: [args['caption-before'], args['caption-after']].map((c) => (typeof c === 'string' ? c : '')),
    });
    await page.locator('#card').screenshot({ path: args.out, omitBackground: true });
    const size = statSync(args.out).size;
    const kb = size > 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} МБ` : `${Math.round(size / 1024)} КБ`;
    console.log(`${resolve(args.out)} (${result.layout}, ${kb}${result.notes.length ? `, ${result.notes.join('; ')}` : ''})`);
    for (const warning of result.warnings) console.warn(`⚠ ${warning}`);
    if (size > 1.5 * 1024 * 1024) {
      console.warn(`⚠ Карточка весит ${kb}: сними крупнее через --clip, обрежь здесь через --crop или уменьши --max-width (например, 1000).`);
    }
  } finally {
    await browser.close();
  }
});

async function renderPair({ rows, scale, lang, title, layout, diff, crop, maxWidth, captions }) {
  const L = lang === 'en'
    ? { before: 'Before', after: 'After', changed: (n) => `${n} change${n === 1 ? '' : 's'} outlined` }
    : { before: 'Было', after: 'Стало', changed: (n) => `изменений обведено: ${n}` };
  const T = {
    page: '#ffffff', panel: '#f6f8fa', border: '#d1d9e0', text: '#1f2328', muted: '#59636e',
    added: '#1a7f37', removed: '#cf222e',
  };
  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", "Helvetica Neue", Arial, sans-serif';
  const load = (src) => new Promise((ok, fail) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = fail;
    img.src = src;
  });
  const cropped = async (img) => {
    if (!crop) return img;
    const [x, y, w, h] = crop.map((n) => Math.round(n * scale));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.min(w, img.naturalWidth - x));
    canvas.height = Math.max(1, Math.min(h, img.naturalHeight - y));
    canvas.getContext('2d').drawImage(img, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    return load(canvas.toDataURL('image/png'));
  };
  const pixels = (img, w) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, img.naturalHeight);
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, w, img.naturalHeight).data;
  };

  // Changed regions: align rows (LCS over row hashes), then outline
  //   - rows only in "before" / only in "after" (inserted or removed content), by their content pixels;
  //   - aligned replaced rows, by the pixels that actually differ.
  const computeDiff = (b, a, warnings, label) => {
    const w = Math.max(b.naturalWidth, a.naturalWidth);
    if (Math.abs(b.naturalWidth - a.naturalWidth) > 2 * scale) {
      warnings.push(`${label}кадры разной ширины (${b.naturalWidth} и ${a.naturalWidth} px). Если блок стал шире из-за самого изменения — всё в порядке. Иначе сними с одинаковым --viewport/--clip, а карточки --text — с одинаковым --min-width.`);
    }
    const pb = pixels(b, w);
    const pa = pixels(a, w);
    const hb = b.naturalHeight;
    const ha = a.naturalHeight;
    const rowHash = (p, y) => {
      let h = 2166136261;
      for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
        h = Math.imul(h ^ ((p[i] >> 2) | ((p[i + 1] >> 2) << 6) | ((p[i + 2] >> 2) << 12)), 16777619);
      }
      return h >>> 0;
    };
    const rb = Array.from({ length: hb }, (_, y) => rowHash(pb, y));
    const ra = Array.from({ length: ha }, (_, y) => rowHash(pa, y));
    const differs = (p1, i1, p2, i2) => Math.abs(p1[i1] - p2[i2]) + Math.abs(p1[i1 + 1] - p2[i2 + 1]) + Math.abs(p1[i1 + 2] - p2[i2 + 2]) > 60;

    const cell = Math.round(6 * scale);
    const grid = (h) => {
      const cols = Math.ceil(w / cell);
      const rowsN = Math.ceil(h / cell);
      const n = cols * rowsN;
      return { cols, rows: rowsN, hot: new Uint8Array(n), minX: new Float32Array(n).fill(Infinity), minY: new Float32Array(n).fill(Infinity), maxX: new Float32Array(n).fill(-Infinity), maxY: new Float32Array(n).fill(-Infinity) };
    };
    const gb = grid(hb);
    const ga = grid(ha);
    const hit = (g, x, y) => {
      const c = Math.floor(y / cell) * g.cols + Math.floor(x / cell);
      g.hot[c] = 1;
      if (x < g.minX[c]) g.minX[c] = x;
      if (y < g.minY[c]) g.minY[c] = y;
      if (x > g.maxX[c]) g.maxX[c] = x;
      if (y > g.maxY[c]) g.maxY[c] = y;
    };
    // The page background: the most common colour over a sparse sample of the whole shot. Content of
    // inserted or removed rows is whatever differs from it (a yellow banner is outlined as a whole).
    const background = (p, h) => {
      const counts = new Map();
      for (let y = 0; y < h; y += Math.max(1, Math.floor(h / 64))) {
        for (let s = 0; s < 64; s++) {
          const i = (y * w + Math.floor((s * (w - 1)) / 63)) * 4;
          const key = `${p[i]},${p[i + 1]},${p[i + 2]}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      let best = '255,255,255';
      let most = 0;
      for (const [key, n] of counts) if (n > most) [best, most] = [key, n];
      return best.split(',').map(Number);
    };
    const bgB = background(pb, hb);
    const bgA = background(pa, ha);
    const content = (p, g, y, [r, gg, bl]) => {
      for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
        if (Math.abs(p[i] - r) + Math.abs(p[i + 1] - gg) + Math.abs(p[i + 2] - bl) > 60) hit(g, x, y);
      }
    };

    let shifted = 0;
    if (hb * ha <= 25e6) {
      // LCS table over rows, filled from the end so the walk below goes forward.
      const W = ha + 1;
      const table = new Uint16Array((hb + 1) * W);
      for (let i = hb - 1; i >= 0; i--) {
        for (let j = ha - 1; j >= 0; j--) {
          table[i * W + j] = rb[i] === ra[j] ? table[(i + 1) * W + j + 1] + 1 : Math.max(table[(i + 1) * W + j], table[i * W + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      let dels = [];
      let ins = [];
      const flush = (atEnd = false) => {
        // Content pushed out of a viewport-cropped shot is not a change: when rows shifted, a trailing
        // removal at the bottom edge of "before" (or addition at the bottom of "after") is dropped.
        if (atEnd && shifted && (!ins.length || !dels.length)) {
          dels = [];
          ins = [];
          return;
        }
        // Rows replaced in place are compared pixel by pixel (precise outlines). When the counts differ
        // (a toolbar row changed AND a banner was inserted right under it), pair the rows from the start
        // or from the end, whichever leaves fewer differing pixels; the unpaired rest is inserted/removed
        // content.
        const k = Math.min(dels.length, ins.length);
        const cost = (db, da) => {
          let n = 0;
          for (let t = 0; t < k; t++) {
            for (let x = 0, ib = dels[db + t] * w * 4, ia = ins[da + t] * w * 4; x < w; x += 2, ib += 8, ia += 8) if (differs(pb, ib, pa, ia)) n++;
          }
          return n;
        };
        const [db, da] = k && dels.length !== ins.length && cost(dels.length - k, ins.length - k) < cost(0, 0) ? [dels.length - k, ins.length - k] : [0, 0];
        for (let t = 0; t < k; t++) {
          for (let x = 0, ib = dels[db + t] * w * 4, ia = ins[da + t] * w * 4; x < w; x++, ib += 4, ia += 4) {
            if (differs(pb, ib, pa, ia)) {
              hit(gb, x, dels[db + t]);
              hit(ga, x, ins[da + t]);
            }
          }
        }
        dels.forEach((y, t) => (t < db || t >= db + k) && content(pb, gb, y, bgB));
        ins.forEach((y, t) => (t < da || t >= da + k) && content(pa, ga, y, bgA));
        dels = [];
        ins = [];
      };
      while (i < hb || j < ha) {
        if (i < hb && j < ha && rb[i] === ra[j]) {
          flush();
          if (i !== j) shifted++;
          i++;
          j++;
        } else if (j >= ha || (i < hb && table[(i + 1) * W + j] >= table[i * W + j + 1])) dels.push(i++);
        else ins.push(j++);
      }
      flush(true);
    } else {
      // Very tall shots: plain pixel comparison at the same coordinates.
      for (let y = 0; y < Math.min(hb, ha); y++) {
        for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
          if (differs(pb, i, pa, i)) {
            hit(gb, x, y);
            hit(ga, x, y);
          }
        }
      }
    }

    const toBoxes = (g) => {
      const boxes = [];
      const seen = new Uint8Array(g.hot.length);
      const grow = 2;
      for (let start = 0; start < g.hot.length; start++) {
        if (!g.hot[start] || seen[start]) continue;
        let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
        const stack = [start];
        seen[start] = 1;
        while (stack.length) {
          const c = stack.pop();
          const cx = c % g.cols;
          const cy = Math.floor(c / g.cols);
          x0 = Math.min(x0, g.minX[c]); y0 = Math.min(y0, g.minY[c]); x1 = Math.max(x1, g.maxX[c]); y1 = Math.max(y1, g.maxY[c]);
          for (let dy = -grow; dy <= grow; dy++) {
            for (let dx = -grow; dx <= grow; dx++) {
              const nx = cx + dx;
              const ny = cy + dy;
              if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
              const n = ny * g.cols + nx;
              if (g.hot[n] && !seen[n]) {
                seen[n] = 1;
                stack.push(n);
              }
            }
          }
        }
        boxes.push({ x: x0 / scale, y: y0 / scale, w: (x1 - x0 + 1) / scale, h: (y1 - y0 + 1) / scale });
      }
      return boxes.filter((box) => box.w * box.h >= 36);
    };
    const share = (g) => g.hot.reduce((s, v) => s + v, 0) / g.hot.length;
    if (Math.max(share(gb), share(ga)) > 0.5) {
      warnings.push(`${label}отличается больше половины кадра (другие данные, тема или масштаб): обводку не рисую. Проверь, что кадры сняты с одинаковыми параметрами.`);
      return { before: [], after: [], shifted: 0 };
    }
    return { before: toBoxes(gb), after: toBoxes(ga), shifted };
  };

  const prepared = [];
  for (const row of rows) {
    const [b, a] = await Promise.all([load(row.before), load(row.after)]);
    prepared.push({ ...row, b: await cropped(b), a: await cropped(a) });
  }
  const widest = Math.max(...prepared.flatMap((r) => [r.b.naturalWidth, r.a.naturalWidth])) / scale;
  const mode = layout === 'side' || layout === 'stack' ? layout : Math.min(widest, maxWidth) <= 520 ? 'side' : 'stack';
  const warnings = [];
  const notes = [];
  let changes = 0;
  let shiftedRows = 0;
  for (const [index, row] of prepared.entries()) {
    row.boxes = diff ? computeDiff(row.b, row.a, warnings, rows.length > 1 ? `Строка ${index + 1}: ` : '') : { before: [], after: [], shifted: 0 };
    changes += Math.max(row.boxes.before.length, row.boxes.after.length);
    shiftedRows += row.boxes.shifted;
  }
  if (diff) notes.push(`изменений: ${changes}`);
  if (diff && shiftedRows) notes.push(`сдвинутые строки не считаются изменениями (${Math.round(shiftedRows / scale)} px)`);
  if (widest > maxWidth) notes.push(`кадры уменьшены до ${maxWidth} px по ширине`);

  document.head.insertAdjacentHTML('beforeend', `<style>
    html, body { margin: 0; background: transparent; font-family: ${FONT}; -webkit-font-smoothing: antialiased; }
    #card { display: inline-flex; flex-direction: column; gap: 16px; padding: 22px; background: ${T.page};
      border: 1px solid ${T.border}; border-radius: 18px; color: ${T.text}; }
    .title { font-size: 17px; font-weight: 650; letter-spacing: -.01em; }
    .rowtitle { font-size: 14px; font-weight: 650; color: ${T.muted}; margin-bottom: -6px; }
    .panels { display: flex; gap: 14px; align-items: flex-start; }
    .panels.stack { flex-direction: column; }
    .panel { background: ${T.panel}; border: 1px solid ${T.border}; border-radius: 14px; padding: 12px 14px 14px; display: flex; flex-direction: column; gap: 10px; }
    .ph { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
    .tag { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 650; letter-spacing: .02em; text-transform: uppercase; color: ${T.muted}; }
    .tag::before { content: ''; width: 8px; height: 8px; border-radius: 50%; }
    .before .tag::before { background: ${T.removed}; } .after .tag::before { background: ${T.added}; }
    .note { font-size: 12.5px; color: ${T.muted}; }
    .shot { position: relative; border-radius: 8px; overflow: hidden; box-shadow: 0 0 0 1px ${T.border}; line-height: 0; }
    .shot img { display: block; }
    .box { position: absolute; border-radius: 6px; border: 2.5px dashed; box-sizing: border-box; }
    .before .box { border-color: ${T.removed}; background: ${T.removed}0f; }
    .after .box { border-color: ${T.added}; border-style: solid; background: ${T.added}12; }
  </style>`);
  const card = document.createElement('div');
  card.id = 'card';
  if (title) {
    const t = document.createElement('div');
    t.className = 'title';
    t.textContent = title;
    card.append(t);
  }
  for (const row of prepared) {
    if (row.title) {
      const t = document.createElement('div');
      t.className = 'rowtitle';
      t.textContent = row.title;
      card.append(t);
    }
    const panels = document.createElement('div');
    panels.className = `panels ${mode}`;
    [[row.b, 'before', L.before, captions[0], row.boxes.before], [row.a, 'after', L.after, captions[1], row.boxes.after]].forEach(([img, cls, name, caption, boxes]) => {
      const panel = document.createElement('section');
      panel.className = `panel ${cls}`;
      const head = document.createElement('div');
      head.className = 'ph';
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = name;
      head.append(tag);
      const note = document.createElement('span');
      note.className = 'note';
      note.textContent = caption || (cls === 'after' && boxes.length ? L.changed(boxes.length) : '');
      head.append(note);
      panel.append(head);
      const shot = document.createElement('div');
      shot.className = 'shot';
      const el = document.createElement('img');
      const fit = Math.min(1, maxWidth / (img.naturalWidth / scale));
      el.src = img.src;
      el.style.width = `${(img.naturalWidth / scale) * fit}px`;
      shot.append(el);
      for (const box of boxes) {
        const pad = 3;
        const div = document.createElement('div');
        div.className = 'box';
        Object.assign(div.style, { left: `${box.x * fit - pad}px`, top: `${box.y * fit - pad}px`, width: `${box.w * fit + pad * 2}px`, height: `${box.h * fit + pad * 2}px` });
        shot.append(div);
      }
      panel.append(shot);
      panels.append(panel);
    });
    card.append(panels);
  }
  document.body.append(card);
  return { layout: mode, notes, warnings };
}
