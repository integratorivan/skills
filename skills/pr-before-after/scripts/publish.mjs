#!/usr/bin/env node
// Commit the PR media, push, pin every link in the PR body to that commit's SHA, and create or update the PR/MR.
// Safe to re-run after adding or re-shooting media: old SHA links are rewritten to the new commit.
// Every later change to an open PR's media or description goes through this script too.
//
//   node publish.mjs --dir docs/pr/<slug> --body pr.md --create --title "Отчёты: экспорт в CSV"
//
// In the body, reference media by their repo path (docs/pr/<slug>/01-x-after.png): plain paths, old
// GitHub blob/…?raw=true links and GitLab /-/raw/ links to the same folder are all rewritten. Only
// paths with a media extension count as links, so "картинки лежат в `docs/pr/<slug>/`" is just text.
//
// Steps: optimize large PNGs (lossless-looking palette, kept only if SSIM ≥ 0.995) → commit the folder
// alone → push (output goes to a log file, so a pre-push hook that runs CI for minutes and prints
// megabytes neither breaks the push nor buries the error) → check every referenced file exists in
// that commit and the commit is on the remote → rewrite links in the body file (in place) → create
// the PR/MR (--create) or update it (gh pr edit, falls back to gh api when the token lacks
// read:project; glab mr update --description-file) → warn if the PR conflicts with its base.
//
// Options: --pr <number>        PR/MR to update (default: the one for the branch, if any)
//          --create             no PR/MR yet: create it from the body file (no shell quoting of the body)
//          --title "…"          title for --create (default: subject of the branch's first commit)
//          --base develop       target branch for --create (default: the base most recent merged PRs used,
//                               else the repo's default branch)
//          --draft              create as draft
//          --remote origin      remote to push to and to build links for (repos with GitHub + GitLab remotes)
//          --branch <name>      remote branch to push to and look the PR up by (default: the local branch name)
//          --host github|gitlab override host detection (self-hosted GitHub Enterprise, unusual GitLab URLs)
//          --force-with-lease   push after a rebase or amend
//          --message "docs(pr): add before/after media"
//          --no-verify          git commit --no-verify: ONLY when a hook rejects a commit that has nothing but media
//          --push-no-verify     git push --no-verify: ONLY when the pre-push hook fails on errors that already
//                               exist in the base branch; say so in the PR. Environment problems are fixed, not skipped.
//          --optimize-only      shrink PNGs in --dir and exit (when media go into the same commit as the code)
//          --no-optimize  --no-push  --no-pr  --dry-run (print the body, change nothing)
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { HintedError, parseArgs, reportError, workPath } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), {
  options: ['dir', 'body', 'pr', 'title', 'base', 'remote', 'branch', 'host', 'message'],
  flags: ['create', 'draft', 'force-with-lease', 'no-verify', 'push-no-verify', 'optimize-only', 'no-optimize', 'no-push', 'no-pr', 'dry-run'],
});
const warnings = [];
if (typeof args.dir !== 'string' || (typeof args.body !== 'string' && !args['optimize-only'])) fail('Нужны --dir docs/pr/<slug> и --body pr.md. Подробности в начале файла.');
const dir = posix.normalize(args.dir).replace(/^\.\//, '').replace(/\/$/, '');
if (!existsSync(dir)) fail(`Папки ${dir} нет.`);
const remote = typeof args.remote === 'string' ? args.remote : 'origin';
const dry = Boolean(args['dry-run']);

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30 }).trim();
const tryRun = (cmd, a) => {
  try {
    return { ok: true, out: execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30 }).trim() };
  } catch (error) {
    return { ok: false, out: `${error.stderr ?? ''}${error.stdout ?? ''}`.trim() || error.message };
  }
};

// 1. Sizes. GitHub shows images up to 10 MB, but every PNG also lands in the repo history forever.
const media = readdirSync(dir).filter((f) => /\.(png|gif|jpe?g|webp|svg|mp4|webm|mov)$/i.test(f)).sort();
if (!media.length) fail(`В ${dir} нет медиафайлов.`);
const paletteRejected = new Set();
if (!args['no-optimize'] && !dry) for (const f of media.filter((f) => /\.png$/i.test(f))) optimizePng(join(dir, f));
let total = 0;
for (const f of media) {
  const size = statSync(join(dir, f)).size;
  total += size;
  if (/\.gif$/i.test(f) && size > 10 * 1024 * 1024) warnings.push(`${f}: ${mb(size)} — GitHub не покажет GIF больше 10 МБ. Уменьши --width/--fps или сократи сценарий.`);
  else if (/\.png$/i.test(f) && size > 800 * 1024) {
    const card = !/-(before|after)(-dark)?\.png$/i.test(f);
    const why = paletteRejected.has(f) ? ' (палитра испортила бы градиенты, поэтому не ужата)' : '';
    warnings.push(`${f}: ${mb(size)}${why} — ${card ? 'пересобери карточку с pair.mjs --crop или --max-width 1000' : 'сними с --clip или --scale 1.5'}.`);
  }
}
if (total > 8 * 1024 * 1024) warnings.push(`Всего ${mb(total)} медиа: оставь в PR главное, остальное — в <details> или не коммить.`);
if (args['optimize-only']) {
  printWarnings();
  console.log(`PNG в ${dir} ужаты. Закоммить их вместе с кодом, запушь и запусти publish.mjs --no-push.`);
  process.exit(0);
}
if (!existsSync(args.body)) fail(`Файла ${args.body} нет.`);

// 2. Commit only the media folder, so unrelated staged work stays out of the docs commit.
const remoteUrl = tryRun('git', ['config', '--get', `remote.${remote}.url`]);
if (!remoteUrl.ok || !remoteUrl.out) fail(`Нет remote "${remote}". Укажи --remote.`);
const repo = parseRemote(remoteUrl.out);
if (!dry) {
  git('add', '--', dir);
  const staged = tryRun('git', ['diff', '--cached', '--quiet', '--', dir]);
  if (!staged.ok) {
    const message = typeof args.message === 'string' ? args.message : 'docs(pr): add before/after media';
    const commit = tryRun('git', ['commit', ...(args['no-verify'] ? ['--no-verify'] : []), '-m', message, '--', dir]);
    if (!commit.ok) {
      fail('git commit не прошёл.', [
        ...commit.out.split('\n').slice(-15),
        '',
        'Что делать:',
        '  хук отвергает коммит, в котором только картинки → перезапусти с --no-verify;',
        '  хук падает из-за окружения (нет браузера Playwright, переменной, сервиса) → почини окружение;',
        '  хук нашёл проблему в коде → исправь её.',
      ]);
    }
    console.log(`Коммит: ${git('log', '-1', '--format=%h %s')}`);
  }
}
const sha = git('log', '-1', '--format=%H', '--', dir);
if (!sha) fail(`${dir} ещё не закоммичена.`);

// 3. Push and make sure the media commit is really on the remote branch.
const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
const remoteBranch = typeof args.branch === 'string' ? args.branch : branch;
if (!dry && !args['no-push']) push();
if (!dry) {
  // git push updates the remote-tracking ref, so this checks what the remote accepted without a network call.
  if (!tryRun('git', ['merge-base', '--is-ancestor', sha, `refs/remotes/${remote}/${remoteBranch}`]).ok) {
    warnings.push(`Коммит ${sha.slice(0, 8)} не найден в ${remote}/${remoteBranch}: ссылки не откроются, пока ветка не запушена.`);
  }
}

// 4. Rewrite links in the body.
const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const linkPattern = new RegExp(
  `(?:https?://[^\\s)"'<>\`]*?/(?:blob|-/raw|raw)/[0-9a-f]{7,40}/|\\.?/)?${escaped}/([^\\s)"'<>?#\`*]+?\\.(?:png|gif|jpe?g|webp|svg|mp4|webm|mov))(?:\\?raw=true)?`,
  'gi',
);
const referenced = new Set();
const body = readFileSync(args.body, 'utf8').replace(linkPattern, (_, file) => {
  referenced.add(file);
  return mediaUrl(`${dir}/${file}`);
});
const missing = [...referenced].filter((f) => !tryRun('git', ['cat-file', '-e', `${sha}:${dir}/${f}`]).ok);
if (missing.length) fail(`В коммите ${sha.slice(0, 8)} нет файлов, на которые ссылается описание: ${missing.join(', ')}`, ['Проверь имена файлов в описании и что они лежат в --dir.']);
const unused = media.filter((f) => !referenced.has(f));
if (unused.length) warnings.push(`Файлы есть в ${dir}, но в описании не упомянуты: ${unused.join(', ')}`);
if (!referenced.size) warnings.push(`В ${args.body} нет ни одной ссылки на ${dir}/…: пиши в описании пути вида ${dir}/01-scene-after.png.`);

if (dry) {
  console.log(body);
  printWarnings();
  process.exit(0);
}
writeFileSync(args.body, body);
console.log(`Ссылки: ${referenced.size} → ${repo.kind === 'github' ? 'GitHub' : 'GitLab'} @ ${sha.slice(0, 8)} (${args.body} обновлён)`);

// 5. Create or update the PR/MR, then check it merges cleanly.
if (!args['no-pr']) {
  const number = updateReview();
  if (number) checkConflicts(number);
}
noteVisibility();
printWarnings();

function push() {
  const log = workPath(`push-${remoteBranch.replace(/[^\w.-]+/g, '_')}-${Date.now()}.log`);
  const hasUpstream = tryRun('git', ['rev-parse', '--abbrev-ref', '@{u}']).ok;
  const params = [
    'push', ...(hasUpstream ? [] : ['-u']), ...(args['force-with-lease'] ? ['--force-with-lease'] : []),
    ...(args['push-no-verify'] ? ['--no-verify'] : []), remote, `HEAD:refs/heads/${remoteBranch}`,
  ];
  console.log(`Пушу в ${remote}/${remoteBranch}. pre-push хуки могут идти минуты; полный вывод: ${log}`);
  const fd = openSync(log, 'w');
  const result = spawnSync('git', params, { stdio: ['ignore', fd, fd] });
  closeSync(fd);
  if (result.status === 0) {
    if (args['push-no-verify']) warnings.push('Push прошёл без pre-push хука (--push-no-verify): напиши в PR, какие проверки пропущены и почему.');
    return;
  }
  const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
  const key = lines.filter((l) => /not ok|✗|✘|FAIL|Error|error:|required|EADDRINUSE|rejected|denied|hook/i.test(l)).slice(-8);
  // Order matters for agents reading `| tail -N`: log tail first, then the error lines, advice, and the cause last.
  const hints = ['Последние строки лога:', ...lines.slice(-12).map((l) => `  ${l.slice(0, 200)}`), ''];
  if (key.length) hints.push('Строки с ошибками:', ...key.map((l) => `  ${l.slice(0, 200)}`), '');
  if (lines.some((l) => /non-fast-forward|fetch first|stale info/i.test(l))) {
    hints.push('Ветка на remote ушла вперёд или ты переписал историю: после rebase/amend добавь --force-with-lease, иначе сначала git pull.');
  } else {
    hints.push(
      'Если упал pre-push хук:',
      '  не хватает окружения (переменной, БД, браузера Playwright) → почини и запусти publish снова;',
      '  порты заняты хуком соседней сессии → дождись его и повтори;',
      '  хук падает на ошибках, которые уже есть в базовой ветке → --push-no-verify и строка об этом в PR;',
      '  хук идёт много минут → запусти publish.mjs в фоне и дождись уведомления.',
    );
  }
  fail(`git push не прошёл (код ${result.status ?? result.signal}). Ссылки в ${args.body} не тронуты. Полный лог: ${log}`, hints);
}

function mediaUrl(path) {
  return repo.kind === 'github'
    ? `https://${repo.host}/${repo.path}/blob/${sha}/${path}?raw=true`
    : `https://${repo.host}/${repo.path}/-/raw/${sha}/${path}`;
}

function updateReview() {
  if (repo.kind === 'github') {
    const number = typeof args.pr === 'string' ? args.pr : tryRun('gh', ['pr', 'view', remoteBranch, '--repo', repo.path, '--json', 'number', '-q', '.number']).out;
    if (!/^\d+$/.test(number ?? '')) return createReview();
    const edit = tryRun('gh', ['pr', 'edit', number, '--repo', repo.path, '--body-file', args.body]);
    if (edit.ok) {
      console.log(`PR #${number} обновлён.`);
      return number;
    }
    // gh pr edit also reads projects and fails on tokens without read:project; the REST call does not.
    const api = tryRun('gh', ['api', '-X', 'PATCH', `repos/${repo.path}/pulls/${number}`, '-F', `body=@${args.body}`, '--silent']);
    if (api.ok) {
      console.log(`PR #${number} обновлён через gh api (gh pr edit: ${edit.out.split('\n')[0]}).`);
      return number;
    }
    warnings.push(`Не удалось обновить PR #${number}:\n${api.out}`);
    return number;
  }
  let iid = typeof args.pr === 'string' ? args.pr : '';
  if (!iid) {
    const view = tryRun('glab', ['mr', 'view', remoteBranch, '--output', 'json']);
    try {
      iid = String(JSON.parse(view.out).iid ?? '');
    } catch {}
  }
  if (!/^\d+$/.test(iid)) return createReview();
  const update = tryRun('glab', ['mr', 'update', iid, '--description-file', args.body]);
  if (update.ok) console.log(`MR !${iid} обновлён.`);
  else warnings.push(`Не удалось обновить MR !${iid}:\n${update.out}`);
  return iid;
}

function createReview() {
  const kind = repo.kind === 'github' ? 'PR' : 'MR';
  if (!args.create) {
    console.log(`${kind} для ветки ${remoteBranch} нет. Создай его этим же скриптом: добавь --create --title "…" (и --base <ветка>, если база не ${baseBranch().name}).`);
    return '';
  }
  const base = baseBranch();
  const title = typeof args.title === 'string' ? args.title : defaultTitle(base.name);
  console.log(`Создаю ${kind}: ${remoteBranch} → ${base.name} (${base.why}), «${title}»`);
  const created = repo.kind === 'github'
    ? tryRun('gh', ['pr', 'create', '--repo', repo.path, '--head', remoteBranch, '--base', base.name, '--title', title, '--body-file', args.body, ...(args.draft ? ['--draft'] : [])])
    : tryRun('glab', ['mr', 'create', '--repo', `https://${repo.host}/${repo.path}`, '--source-branch', remoteBranch, '--target-branch', base.name,
      '--title', title, '--description-file', args.body, '--yes', ...(args.draft ? ['--draft'] : [])]);
  if (!created.ok) fail(`Не удалось создать ${kind}.`, created.out.split('\n').slice(-10));
  const number = created.out.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1] ?? '';
  console.log(`${kind} создан: ${created.out.split('\n').filter((l) => /https?:\/\//.test(l)).pop() ?? created.out}`);
  return number;
}

// Where feature PRs actually go: the base most recent merged PRs used (repos that merge into develop),
// else the default branch.
function baseBranch() {
  if (typeof args.base === 'string') return { name: args.base, why: '--base' };
  const recent = repo.kind === 'github'
    ? tryRun('gh', ['pr', 'list', '--repo', repo.path, '--state', 'merged', '--limit', '15', '--json', 'baseRefName', '-q', '.[].baseRefName'])
    : tryRun('glab', ['mr', 'list', '--merged', '--per-page', '15', '--output', 'json']);
  let names = [];
  if (recent.ok) {
    names = repo.kind === 'github'
      ? recent.out.split('\n').filter(Boolean)
      : (() => {
          try {
            return JSON.parse(recent.out).map((mr) => mr.target_branch).filter(Boolean);
          } catch {
            return [];
          }
        })();
  }
  if (names.length) {
    const counts = names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map());
    const [name, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    return { name, why: `${n} из ${names.length} последних смерженных ${repo.kind === 'github' ? 'PR' : 'MR'} шли туда` };
  }
  const head = tryRun('git', ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
  if (head.ok && head.out) return { name: head.out.replace(`${remote}/`, ''), why: 'ветка по умолчанию' };
  return { name: 'main', why: 'не нашёл ветку по умолчанию, укажи --base' };
}

function defaultTitle(base) {
  const subjects = tryRun('git', ['log', '--reverse', '--format=%s', `${remote}/${base}..HEAD`]);
  const first = subjects.ok ? subjects.out.split('\n').find((s) => s && !/^docs\(pr\)/.test(s)) : '';
  return first || remoteBranch;
}

// GitHub computes mergeability lazily: UNKNOWN right after a push, so ask a few times.
function checkConflicts(number) {
  const message = (base) =>
    `${repo.kind === 'github' ? `PR #${number}` : `MR !${number}`} конфликтует с ${base || 'базовой веткой'}: git fetch ${remote} && git merge ${remote}/${base || '<база>'}, реши конфликты, закоммить и запусти publish.mjs ещё раз. Merge, а не rebase: так SHA-ссылки на картинки остаются рабочими.`;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (repo.kind === 'github') {
      const view = tryRun('gh', ['pr', 'view', number, '--repo', repo.path, '--json', 'mergeable,mergeStateStatus,baseRefName']);
      let state = {};
      try {
        state = JSON.parse(view.out);
      } catch {
        return;
      }
      if (state.mergeable === 'CONFLICTING' || state.mergeStateStatus === 'DIRTY') return void warnings.push(message(state.baseRefName));
      if (state.mergeable && state.mergeable !== 'UNKNOWN') return;
    } else {
      const view = tryRun('glab', ['mr', 'view', number, '--output', 'json']);
      let mr = {};
      try {
        mr = JSON.parse(view.out);
      } catch {
        return;
      }
      if (mr.has_conflicts || mr.detailed_merge_status === 'conflict' || mr.merge_status === 'cannot_be_merged') return void warnings.push(message(mr.target_branch));
      if (!/checking|unchecked|preparing/.test(`${mr.detailed_merge_status ?? ''} ${mr.merge_status ?? ''}`)) return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
}

// Private repos: images open only for signed-in members, and anonymous curl gets 404/302. That is
// expected, so verification relies on git (cat-file + remote ancestry), not on HTTP.
function noteVisibility() {
  const visibility = repo.kind === 'github'
    ? tryRun('gh', ['repo', 'view', repo.path, '--json', 'visibility', '-q', '.visibility']).out
    : (() => {
        try {
          return JSON.parse(tryRun('glab', ['api', `projects/${encodeURIComponent(repo.path)}`]).out).visibility;
        } catch {
          return '';
        }
      })();
  if (/private|internal/i.test(visibility ?? '')) {
    console.log('Репозиторий приватный: картинки видят только участники, вошедшие в аккаунт. Проверка по HTTP без токена даст 404 — это нормально.');
  }
}

// The configured URL, not `git remote get-url` (that one applies insteadOf rewrites, e.g. to a local mirror).
function parseRemote(url) {
  const m = url.match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i);
  if (!m) fail(`Не разобрал адрес remote: ${url}. Ссылки строятся по адресу GitHub/GitLab; для зеркала укажи --remote.`);
  const [, host, path] = m;
  const kind = args.host === 'github' || args.host === 'gitlab' ? args.host : /github/i.test(host) ? 'github' : 'gitlab';
  return { host, path, kind };
}

function optimizePng(file) {
  const before = statSync(file).size;
  if (before < 200 * 1024) return;
  const out = join(tmpdir(), `pr-opt-${process.pid}-${Date.now()}.png`);
  try {
    const palette = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-vf',
      'split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a', out]);
    if (palette.status !== 0 || !existsSync(out)) return;
    const after = statSync(out).size;
    if (after > before * 0.8) return;
    // ffmpeg prints the SSIM summary to stderr.
    const ssimRun = spawnSync('ffmpeg', ['-i', file, '-i', out, '-lavfi', 'ssim', '-f', 'null', '-'], { encoding: 'utf8' });
    const ssim = Number(ssimRun.stderr.match(/All:([0-9.]+)/)?.[1] ?? 0);
    if (ssim < 0.995) {
      paletteRejected.add(posix.basename(file));
      return;
    }
    renameSync(out, file);
    console.log(`${posix.basename(file)}: ${mb(before)} → ${mb(after)} (SSIM ${ssim.toFixed(4)})`);
  } finally {
    rmSync(out, { force: true });
  }
}

function mb(bytes) {
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} МБ` : `${Math.round(bytes / 1024)} КБ`;
}

function printWarnings() {
  for (const w of warnings) console.warn(`⚠ ${w}`);
}

function fail(message, hints = []) {
  printWarnings();
  reportError(new HintedError(message, hints));
  process.exit(1);
}
