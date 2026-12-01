#!/usr/bin/env node
// Capture one window of a native macOS app (desktop apps on GPUI/Tauri/Electron, simulators) by PID,
// app name or window title, instead of a full-screen grab and hand cropping.
//
//   node window.mjs --app Stepan --front --out /tmp/raw-after.png
//   node window.mjs --launch "./target/release/stepan --page changes" --wait 20 --size 1280x900 --out /tmp/raw-before.png
//   node window.mjs --list                      # visible windows: id, pid, app, title, size
// Then mark it like any image:  node shoot.mjs --image /tmp/raw-after.png --grid --out /tmp/grid.png   (read coordinates)
//                               node shoot.mjs --image /tmp/raw-after.png --box "x,y,w,h => Новое" --out docs/pr/…
//
// Options: --pid <n> | --app <name> | --title <substring> | --launch "<command>" (run with sh; killed after the
//          shot unless --keep)  --env KEY=VAL (repeatable, for --launch)  --cwd <dir>
//          --wait 15      seconds to wait for the window to appear (polls; no fixed sleeps)
//          --settle 1.5   seconds after it appears, for the first paint
//          --size 1280x900  resize the window first (System Events: needs Accessibility permission)
//          --front        raise the window first: macOS does not repaint covered windows, so a covered
//                         window is captured with a stale frame
//          --crop x,y,w,h crop in image pixels (2x on Retina)
// Drive the app to the right screen with launch flags or env (a debug "--page"/"--open" flag), not with
// synthetic clicks: macOS often blocks them. Use the same flags for the "before" build; if the base branch
// lacks such a flag, backporting only that flag is fine — say so in the PR.
//
// Needs the Screen Recording permission for the terminal. On a locked screen (or without the permission)
// macOS answers "could not create image from display": no window shot is possible in this session — use
// CLI output (shoot.mjs --text) and diagrams, and say in the PR why there is no screenshot.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { HintedError, parseArgs, runMain } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), {
  options: ['pid', 'app', 'title', 'launch', 'cwd', 'wait', 'settle', 'size', 'crop', 'out'],
  flags: ['front', 'keep', 'list'],
  repeatable: ['env'],
});

runMain(async () => {
  if (process.platform !== 'darwin') throw new Error('window.mjs работает только на macOS. На Linux/Windows сними окно системной утилитой и размечай через shoot.mjs --image.');
  if (args.list) {
    for (const w of windows()) console.log(`${w.id}\tpid ${w.pid}\t${w.app}\t${w.title || '—'}\t${w.bounds.Width}×${w.bounds.Height}`);
    return;
  }
  if (typeof args.out !== 'string' || !(args.pid || args.app || args.title || args.launch)) {
    throw new Error('Нужны --out и одно из --pid, --app, --title, --launch (или --list). Подробности в начале файла.');
  }
  let child = null;
  if (typeof args.launch === 'string') {
    const env = { ...process.env };
    for (const pair of args.env ?? []) env[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1);
    // exec: the shell becomes the app, so its PID is the window owner's PID.
    const command = /[;&|]/.test(args.launch) ? args.launch : `exec ${args.launch}`;
    child = spawn('sh', ['-c', command], { cwd: args.cwd ?? process.cwd(), env, detached: true, stdio: 'ignore' });
    child.unref();
  }
  try {
    const target = await waitForWindow(child?.pid);
    if (args.front || args.size) {
      const script = [
        `tell application "System Events" to tell (first process whose unix id is ${target.pid})`,
        '  set frontmost to true',
        ...(args.size ? [`  set size of window 1 to {${String(args.size).split('x').join(', ')}}`] : []),
        'end tell',
      ].join('\n');
      const raise = spawnSync('osascript', ['-e', script], { encoding: 'utf8' });
      if (raise.status !== 0) console.warn(`⚠ Не удалось ${args.size ? 'изменить размер окна' : 'поднять окно'}: ${raise.stderr.trim().split('\n').pop()} (нужно разрешение Accessibility для терминала).`);
    }
    await sleep(Number(args.settle ?? 1.5) * 1000);
    capture(target.id);
    const info = spawnSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', args.out], { encoding: 'utf8' }).stdout;
    const [w, h] = [info.match(/pixelWidth: (\d+)/)?.[1], info.match(/pixelHeight: (\d+)/)?.[1]];
    console.log(`${resolve(args.out)} (${target.app}${target.title ? ` — ${target.title}` : ''}, ${w}×${h})`);
  } finally {
    if (child && !args.keep) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
    }
  }
});

function windows() {
  const jxa = `ObjC.import('CoreGraphics');
    const info = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID));
    JSON.stringify((ObjC.deepUnwrap(info) || []).filter((w) => w.kCGWindowLayer === 0).map((w) => ({
      id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, app: w.kCGWindowOwnerName, title: w.kCGWindowName || '', bounds: w.kCGWindowBounds })))`;
  const result = spawnSync('osascript', ['-l', 'JavaScript', '-e', jxa], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Не получил список окон: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

function descendants(pid) {
  const all = new Set([pid]);
  let frontier = [pid];
  while (frontier.length) {
    const next = [];
    for (const p of frontier) {
      const out = spawnSync('pgrep', ['-P', String(p)], { encoding: 'utf8' }).stdout;
      for (const c of out.split('\n').filter(Boolean).map(Number)) if (!all.has(c)) (all.add(c), next.push(c));
    }
    frontier = next;
  }
  return all;
}

async function waitForWindow(launchedPid) {
  const deadline = Date.now() + Number(args.wait ?? 15) * 1000;
  for (;;) {
    const list = windows().filter((w) => w.bounds.Width > 40 && w.bounds.Height > 40);
    const pids = launchedPid ? descendants(launchedPid) : null;
    const match = list.find((w) =>
      (pids ? pids.has(w.pid) : true) &&
      (args.pid ? w.pid === Number(args.pid) : true) &&
      (args.app ? w.app.toLowerCase().includes(String(args.app).toLowerCase()) : true) &&
      (args.title ? w.title.toLowerCase().includes(String(args.title).toLowerCase()) : true));
    if (match) return match;
    if (Date.now() > deadline) {
      const near = list.slice(0, 12).map((w) => `${w.id}  pid ${w.pid}  ${w.app}  ${w.title || '—'}`);
      throw new HintedError(`Окно не появилось за ${args.wait ?? 15} с.`, [
        'Видимые окна сейчас:', ...near.map((l) => `  ${l}`),
        'Увеличь --wait, проверь, что приложение запустилось (--keep и смотри его лог), или выбери окно по --pid/--app/--title.',
      ]);
    }
    await sleep(400);
  }
}

function capture(id) {
  const raw = typeof args.crop === 'string' ? `${args.out}.full.png` : args.out;
  const shot = spawnSync('screencapture', ['-x', '-o', `-l${id}`, raw], { encoding: 'utf8' });
  if (shot.status !== 0 || !existsSync(raw)) {
    throw new HintedError(`screencapture не снял окно: ${(shot.stderr || shot.stdout).trim() || `код ${shot.status}`}`, [
      'Экран заблокирован или у терминала нет разрешения Screen Recording (System Settings → Privacy & Security).',
      'В этой сессии снимок окна невозможен: покажи изменение выводом CLI (shoot.mjs --text) и диаграммой и напиши в PR, почему скриншота нет.',
    ]);
  }
  if (raw === args.out) return;
  const [x, y, w, h] = args.crop.split(',').map(Number);
  const crop = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-vf', `crop=${w}:${h}:${x}:${y}`, `${args.out}.tmp.png`], { encoding: 'utf8' });
  rmSync(raw, { force: true });
  if (crop.status !== 0) throw new Error(`ffmpeg crop: ${crop.stderr.trim()}`);
  renameSync(`${args.out}.tmp.png`, args.out);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
