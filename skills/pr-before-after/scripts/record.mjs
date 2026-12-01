#!/usr/bin/env node
// Record a user flow with a visible cursor and turn it into a sharp GIF (or MP4).
//
//   node record.mjs --url http://localhost:5173/time --scenario flow.mjs --out after.gif
//   node record.mjs --url … --scenario flow.mjs --clip "[data-testid=timesheet]" --out after.gif
//   node record.mjs --video sim.mp4 --start auto --duration 6 --out after.gif     # simulator/emulator/screen recording
//
// flow.mjs:
//   export default async ({ page, click, type, hover, press, wheel, scrollTo, scrollIn, mark, unmark, pause }) => {
//     await click('text=Добавить запись');          // smooth cursor move + click
//     await type('[name=hours]', '2.5');
//     await press('Enter');
//     await mark('[data-testid=total] => Итог пересчитался', { for: 1500 });   // shown 1.5 s, then removed
//     await hover('[data-testid=chip]');             // tooltip / hover state
//     await wheel(400, { at: '[data-board-scroll]' }); // mouse-wheel scroll inside a panel
//     await scrollIn('[role=dialog] .body => 600');   // instant scroll inside a container
//     await pause(1200);
//   };
// mark() without { for } stays until unmark(): remove it before the screen changes, or the frame
// keeps pointing at whatever moves under it.
//
// After recording the script prints the time of every action and saves a contact sheet (9 frames
// of the finished GIF/MP4, first and last included) outside the repo. Open the sheet to check that
// the scenario reached its end before putting the file into a PR: you cannot watch a GIF.
//
// Quality: frames are device-pixel screenshots at --scale 2 (not Playwright's low-bitrate video),
// downscaled to --width with lanczos, so text stays crisp.
// --clip crops the recording to an element (plus padding). --clip-mode union (default) measures the
// element after every action and crops to the union, so a panel that expands or a list that grows
// stays in frame; --clip-mode start keeps the box measured before the scenario.
//
// Browser options: --viewport 1440x900  --scale 2  --clip <selector>  --clip-mode union|start  --theme light|dark
//                  --storage-state auth.json  --cookie name=value  --timeout 8000  --setup steps.mjs
//                  --hide/--css/--click/--hover/--scroll-to/--scroll-y/--scroll-in/--local-storage/--delay/--route
//                  (see lib.mjs; they run before the recording starts)
// Video options:   --video in.mp4|mov  --start 1.5|auto  --duration 6  --crop x,y,w,h  --box "x,y,w,h" (repeatable)
//                  (crop and box are in source video pixels; --start auto begins 0.4 s before the first
//                  visible change, so the idle head of a simulator recording is cut off)
// Output:          --out *.gif|*.mp4  --width <px> (default: 1440 desktop, 720 portrait video; never upscaled)
//                  --fps 15  --max-mb 10 (GIF only: lowers fps, then width, until it fits)
//                  --sheet <path.png> (where to save the contact sheet)  --no-sheet
//                  MP4 (H.264, crf 18) shows inline on GitLab and in GitHub drag-and-drop uploads;
//                  for GitHub links from the repo use GIF.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  PAGE_OPTIONS, act, clearMarks, drawMarks, launchBrowser, locate, mergeSpec, newContext, openPage, parseArgs, parseMark,
  parseViewport, prepareContext, preparePage, runMain, runSetup, scrollIn as scrollInRule, toLocator, workPath,
} from './lib.mjs';

const args = parseArgs(process.argv.slice(2), mergeSpec(PAGE_OPTIONS, {
  options: ['out', 'scenario', 'clip', 'clip-mode', 'width', 'fps', 'max-mb', 'video', 'start', 'duration', 'crop', 'sheet'],
  flags: ['no-sheet'],
  repeatable: ['box'],
}));
const asMp4 = /\.mp4$/i.test(args.out ?? '');
const fps = Number(args.fps ?? 15);
const maxMb = Number(args['max-mb'] ?? 10);

runMain(async () => {
  if (typeof args.out !== 'string' || (!args.video && (!args.url || !args.scenario))) {
    throw new Error('Нужны --out и либо --url + --scenario, либо --video. Подробности в начале файла.');
  }
  if (args.video) fromVideo();
  else await fromBrowser();
  if (!args['no-sheet']) contactSheet();
});

async function fromBrowser() {
  args.viewport ??= '1440x900';
  const scale = Number(args.scale ?? 2);
  const viewport = parseViewport(args.viewport);
  const work = mkdtempSync(join(tmpdir(), 'pr-record-'));
  const browser = await launchBrowser();
  try {
    const context = await newContext(browser, { ...args, scale });
    await prepareContext(context, args);
    await context.addInitScript(cursorScript);
    const page = await context.newPage();
    await openPage(page, args);
    await preparePage(page, args);
    await runSetup(args.setup, { page, context });
    await page.waitForTimeout(300);

    // The clip box, measured before the scenario and (in union mode) after every action.
    const pad = 24;
    const unionMode = args['clip-mode'] !== 'start';
    let crop = null;
    const measure = async (first = false) => {
      if (typeof args.clip !== 'string') return;
      const target = first ? await locate(page, args.clip) : toLocator(page, args.clip).locator('visible=true').first();
      const box = await target.boundingBox({ timeout: first ? undefined : 1000 }).catch(() => null);
      if (!box) return;
      const x0 = Math.max(0, box.x - pad);
      const y0 = Math.max(0, box.y - pad);
      const x1 = Math.min(viewport.width, box.x + box.width + pad);
      const y1 = Math.min(viewport.height, box.y + box.height + pad);
      if (first) {
        if (x1 - x0 < 40 || y1 - y0 < 40) {
          throw new Error(`--clip "${args.clip}" почти не виден в окне (${Math.round(x1 - x0)}×${Math.round(y1 - y0)}): добавь --scroll-to или увеличь --viewport.`);
        }
        crop = { x0, y0, x1, y1 };
      } else if (crop && unionMode) {
        crop = { x0: Math.min(crop.x0, x0), y0: Math.min(crop.y0, y0), x1: Math.max(crop.x1, x1), y1: Math.max(crop.y1, y1) };
      }
    };
    const bounds = () => (crop ? { x: crop.x0, y: crop.y0, width: crop.x1 - crop.x0, height: crop.y1 - crop.y0 } : null);
    await measure(true);

    // Sample real device-pixel screenshots in a loop (~15 fps at 2x). CDP screencast frames are
    // 1x regardless of the device scale factor, and Playwright's own video is low-bitrate VP8.
    const frames = [];
    let recording = true;
    const started = Date.now() / 1000;
    const sampler = (async () => {
      while (recording) {
        const t = Date.now() / 1000;
        const data = await page
          .screenshot({ type: 'jpeg', quality: 92, scale: 'device', animations: 'allow', caret: 'initial', timeout: 0 })
          .catch(() => null);
        if (data) frames.push({ data, t });
      }
    })();

    const actions = [];
    const step = (name, fn) => async (...params) => {
      actions.push(`${(Date.now() / 1000 - started).toFixed(1)} с  ${name} ${typeof params[0] === 'string' || typeof params[0] === 'number' ? JSON.stringify(params[0]) : ''}`.trim());
      const result = await fn(...params);
      await measure();
      return result;
    };
    const moveTo = async (selector) => {
      const target = await locate(page, selector);
      await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 25 });
      return target;
    };
    const click = step('click', async (selector) => {
      await moveTo(selector);
      await page.waitForTimeout(200);
      // act() clicks through Playwright's actionability checks and names whatever intercepts the pointer.
      await act(page, selector, 'click');
      await page.waitForTimeout(500);
    });
    const type = step('type', async (selector, text) => {
      await moveTo(selector);
      await act(page, selector, 'click');
      await page.keyboard.type(text, { delay: 70 });
      await page.waitForTimeout(400);
    });
    const hover = step('hover', async (selector) => {
      await moveTo(selector);
      await act(page, selector, 'hover');
      await page.waitForTimeout(600);
    });
    const press = step('press', async (key) => {
      await page.keyboard.press(key);
      await page.waitForTimeout(400);
    });
    const wheel = step('wheel', async (dy, { steps = 8, at } = {}) => {
      if (at) await moveTo(at);
      for (let i = 0; i < steps; i++) {
        await page.mouse.wheel(0, dy / steps);
        await page.waitForTimeout(40);
      }
      await page.waitForTimeout(500);
    });
    const scrollTo = step('scrollTo', async (selector) => {
      await (await locate(page, selector)).evaluate((el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }));
      await page.waitForTimeout(700);
    });
    const scrollIn = step('scrollIn', async (rule) => {
      await scrollInRule(page, rule);
      await page.waitForTimeout(500);
    });
    const unmark = step('unmark', async () => clearMarks(page));
    const mark = step('mark', async (value, { for: ms } = {}) => {
      await drawMarks(page, [parseMark(value)], bounds());
      if (ms) {
        await page.waitForTimeout(ms);
        await clearMarks(page);
      }
    });
    const pause = (ms = 1000) => page.waitForTimeout(ms);

    await page.waitForTimeout(500);
    await runSetup(args.scenario, { page, context, click, type, hover, press, wheel, scrollTo, scrollIn, mark, unmark, pause });
    await page.waitForTimeout(800);
    await measure();
    recording = false;
    await sampler;
    await context.close();
    if (frames.length < 2) throw new Error('Не удалось снять кадры: сценарий закончился мгновенно или страница не отрисовывалась.');

    // Frames arrive only when the picture changes, so each one is held until the next.
    const list = [];
    frames.forEach((frame, i) => {
      const name = `f${String(i).padStart(5, '0')}.jpg`;
      writeFileSync(join(work, name), frame.data);
      const duration = i + 1 < frames.length ? Math.max(0.001, frames[i + 1].t - frame.t) : 1.2;
      list.push(`file '${name}'`, `duration ${duration.toFixed(4)}`);
    });
    list.push(`file 'f${String(frames.length - 1).padStart(5, '0')}.jpg'`);
    writeFileSync(join(work, 'frames.txt'), list.join('\n'));

    const frameWidth = probeWidth(join(work, 'f00000.jpg'));
    const ratio = frameWidth / viewport.width;
    const box = bounds();
    const cropFilter = box
      ? `crop=${even(box.width * ratio)}:${even(box.height * ratio)}:${Math.round(box.x * ratio)}:${Math.round(box.y * ratio)},`
      : '';
    const sourceWidth = box ? even(box.width * ratio) : frameWidth;
    encode(['-f', 'concat', '-safe', '0', '-i', join(work, 'frames.txt')], cropFilter, Math.min(Number(args.width ?? 1440), sourceWidth));
    if (actions.length) console.log(`Действия (от начала записи):\n  ${actions.join('\n  ')}`);
  } finally {
    await browser.close();
    rmSync(work, { recursive: true, force: true });
  }
}

function fromVideo() {
  let start = args.start;
  if (start === 'auto') {
    start = firstChange(args.video);
    console.log(start === null ? 'Изменений в видео не нашёл: беру его с начала.' : `Первое изменение на ${(start + 0.4).toFixed(2)} с → --start ${start.toFixed(2)}`);
    start ??= 0;
  }
  const input = ['-i', args.video];
  if (start !== undefined) input.unshift('-ss', String(start));
  if (args.duration !== undefined) input.unshift('-t', String(args.duration));
  const [w, h] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', args.video], { encoding: 'utf8' })
    .trim().split(',').map(Number);
  let filters = '';
  for (const raw of args.box ?? []) {
    const [x, y, bw, bh] = raw.split('=>')[0].split(',').map((n) => Math.round(Number(n)));
    filters += `drawbox=x=${x}:y=${y}:w=${bw}:h=${bh}:color=0xFF2D55:t=${Math.max(4, Math.round(w / 200))},`;
  }
  let sourceWidth = w;
  let sourceHeight = h;
  if (typeof args.crop === 'string') {
    const [x, y, cw, ch] = args.crop.split(',').map(Number);
    filters += `crop=${even(cw)}:${even(ch)}:${x}:${y},`;
    sourceWidth = even(cw);
    sourceHeight = even(ch);
  }
  const portrait = sourceHeight > sourceWidth;
  encode(input, filters, Math.min(Number(args.width ?? (portrait ? 720 : 1440)), sourceWidth));
}

// Time of the first frame that differs from the previous one (scene score), minus 0.4 s of lead-in.
function firstChange(video) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-i', video, '-vf', "select='gt(scene,0.003)',showinfo", '-f', 'null', '-'], { encoding: 'utf8' });
  const t = result.stderr.match(/pts_time:([0-9.]+)/)?.[1];
  return t === undefined ? null : Math.max(0, Number(t) - 0.4);
}

// Encodes to GIF (shrinking until it fits --max-mb) or MP4.
function encode(input, preFilters, width) {
  if (asMp4) {
    run([...input, '-vf', `${preFilters}fps=30,scale=${even(width)}:-2:flags=lanczos,format=yuv420p`,
      '-c:v', 'libx264', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart', '-an', args.out]);
    return report();
  }
  const attempts = [
    [fps, width], [Math.min(fps, 12), width], [Math.min(fps, 12), Math.round(width * 0.85)], [10, Math.round(width * 0.72)],
  ];
  for (const [rate, w] of attempts) {
    const palette = 'split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle';
    run([...input, '-vf', `${preFilters}fps=${rate},scale=${w}:-1:flags=lanczos,${palette}`, '-loop', '0', args.out]);
    const mb = statSync(args.out).size / 1024 / 1024;
    if (mb <= maxMb) return report(`${w}px, ${rate} fps`);
    console.error(`${mb.toFixed(1)} МБ при ${w}px/${rate} fps > ${maxMb} МБ, ужимаю…`);
  }
  report();
  console.warn(`GIF всё ещё больше ${maxMb} МБ: сократи сценарий, добавь --clip или сохрани в .mp4.`);
}

// 9 frames of the finished file (first and last included) tiled 3×3, saved outside the repo.
function contactSheet() {
  const out = typeof args.sheet === 'string' ? args.sheet : workPath(`${basename(args.out).replace(/\.\w+$/, '')}.sheet.png`);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-show_entries', 'format=duration', '-of', 'default=nw=1', args.out], { encoding: 'utf8' });
  const total = Number(probe.stdout.match(/nb_read_frames=(\d+)/)?.[1] ?? 0);
  const duration = Number(probe.stdout.match(/duration=([0-9.]+)/)?.[1] ?? 0);
  if (!total) return console.warn('Лист кадров не собрал: ffprobe не посчитал кадры.');
  const count = Math.min(9, total);
  const picks = [...new Set(Array.from({ length: count }, (_, i) => Math.round((i * (total - 1)) / Math.max(1, count - 1))))];
  const select = picks.map((n) => `eq(n\\,${n})`).join('+');
  const cols = Math.min(3, picks.length);
  const rows = Math.ceil(picks.length / cols);
  const result = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', args.out, '-vf',
    `select='${select}',scale=480:-2:flags=lanczos,tile=${cols}x${rows}:padding=8:margin=8:color=white`,
    '-fps_mode', 'passthrough', '-frames:v', '1', out], { encoding: 'utf8' });
  if (result.status !== 0) return console.warn(`Лист кадров не собрал: ${result.stderr.trim().split('\n').pop()}`);
  console.log(`Лист кадров: ${out}\n  ${picks.length} кадров по порядку (≈ ${(duration / Math.max(1, picks.length - 1)).toFixed(1)} с между ними), последний — финальное состояние. Открой его и проверь, что сценарий дошёл до конца.`);
}

function run(params) {
  const result = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...params], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`ffmpeg: ${result.stderr.trim().split('\n').slice(-3).join(' ')}`);
}

function probeWidth(file) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim());
}

function report(detail = '') {
  const mb = statSync(args.out).size / 1024 / 1024;
  console.log(`${resolve(args.out)} (${mb.toFixed(1)} МБ${detail ? `, ${detail}` : ''})`);
}

function even(n) {
  return Math.max(2, Math.round(n / 2) * 2);
}

// Screenshots don't include the system cursor, so draw one that also pulses on click.
function cursorScript() {
  const install = () => {
    if (document.getElementById('pr-cursor')) return;
    const dot = document.createElement('div');
    dot.id = 'pr-cursor';
    Object.assign(dot.style, {
      position: 'fixed', left: '-40px', top: '-40px', width: '22px', height: '22px', marginLeft: '-11px', marginTop: '-11px',
      borderRadius: '50%', background: 'rgba(255,45,85,.35)', border: '2px solid #ff2d55', zIndex: '2147483647',
      pointerEvents: 'none', transition: 'transform .12s ease',
    });
    document.documentElement.append(dot);
    addEventListener('mousemove', (e) => { dot.style.left = `${e.clientX}px`; dot.style.top = `${e.clientY}px`; }, true);
    addEventListener('mousedown', () => { dot.style.transform = 'scale(.6)'; }, true);
    addEventListener('mouseup', () => { dot.style.transform = 'scale(1)'; }, true);
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', install);
  else install();
}
