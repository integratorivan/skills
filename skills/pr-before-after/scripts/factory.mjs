import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  realpathSync,
  lstatSync,
} from 'node:fs';
import { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = dirname(fileURLToPath(import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const call = (cwd, bin, args) =>
  execFileSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16000000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
const git = (cwd, ...args) => call(cwd, 'git', ['--no-optional-locks', ...args]);
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const publicText = (value, n = 240) => {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (
    /<\/?(?:details|summary)|\/Users\/|\/private\/|\/tmp\/|https?:|\b(?:token|secret|password|authorization|bearer)\s*[:=]|[\w.+-]+@[\w.-]+\.[a-z]+/iu.test(
      text,
    )
  )
    throw Error('В описании обнаружены непубличные данные или разметка');
  return text.length <= n ? text : text.slice(0, n - 1).replace(/\s+\S*$/u, '') + '…';
};
const markdown = (text) => publicText(text).replace(/[<>\[\]*`]/gu, '');
const tableCell = (value, n = 140) => markdown(publicText(value, n)).replace(/\|/gu, '/');
const exclude = (path) =>
  /(?:^|\/)(?:docs\/pr|node_modules|__tests__|tests?)\/|\.(?:test|spec|e2e)\.[^/]+$/u.test(path);
const generated = (path) =>
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|packages\/api-contracts\/index\.d\.ts)$|\.generated\./u.test(
    path,
  );

export function changes(cwd, base, sha) {
  const fields = git(
    cwd,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--numstat',
    '-z',
    '--find-renames',
    base,
    sha,
    '--',
  ).split('\0');
  const stats = { added: 0, deleted: 0, count: 0, implementation: 0, generated: 0, tests: 0 };
  for (let i = 0; fields[i]; i++) {
    const [add, del, ...rest] = fields[i].split('\t');
    let file = rest.join('\t');
    if (!file) {
      i++;
      file = fields[++i];
    }
    if (file.startsWith('docs/pr/')) continue;
    stats.count++;
    stats.added += Number(add) || 0;
    stats.deleted += Number(del) || 0;
    stats[exclude(file) ? 'tests' : generated(file) ? 'generated' : 'implementation'] +=
      (Number(add) || 0) + (Number(del) || 0);
  }
  return { stats };
}

function required(text, n, label) {
  if (typeof text !== 'string' || !text.trim() || text.trim().length > n)
    throw Error('Проверь ' + label + ' · 1–' + n + ' символов');
  return publicText(text, n);
}

export function focusFiles(cwd, base, sha, items) {
  if (items === undefined || (Array.isArray(items) && !items.length)) return [];
  if (!Array.isArray(items) || items.length > 4)
    throw Error('Нужны 1–4 файла в focusFiles');
  const touched = new Set(
    git(cwd, 'diff', '--name-only', '-z', '--no-renames', base, sha, '--')
      .split('\0')
      .filter(Boolean),
  );
  const seen = new Set();
  return items.map((item, i) => {
    const rawPath = item?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim())
      throw Error('Проверь путь файла focusFiles #' + (i + 1));
    const path = publicText(rawPath, 160);
    if (
      !/^[^/\n\r:\0`\\]+(?:\/[^/\n\r:\0`\\]+)*$/u.test(path) ||
      path.split('/').some((seg) => seg === '..' || seg === '.')
    )
      throw Error('Некорректный путь в focusFiles: ' + path);
    if (!touched.has(path)) throw Error('Файл вне diff в focusFiles: ' + path);
    if (seen.has(path)) throw Error('Повтор файла в focusFiles: ' + path);
    seen.add(path);
    const note = markdown(required(item?.note, 160, 'пояснение focusFiles'));
    return { path, note };
  });
}

function revisionDelta(data) {
  const fresh = Array.isArray(data.revision?.checks)
    ? data.revision.checks.filter((c) => c?.fresh)
    : [];
  if (!fresh.length) return [];
  const cases = data.rounds?.at(-1)?.review?.cases ?? [];
  return fresh.map((c) => {
    const matched = cases.find((x) => x.id === c.id && x.state === 'PASS');
    const commit = (shaPattern.test(c.sha ?? '') ? c.sha : data.sha).slice(0, 8);
    return {
      finding: tableCell(c.detail || c.finding || c.id, 140),
      commit,
      check: tableCell(matched?.observed?.trim() || c.check || 'PASS', 140),
    };
  });
}

export function moduleMap(cwd, base, sha, architecture) {
  if (!architecture) throw Error('Для сравнения нужна карта ответственности');
  const touched = new Set(
    git(cwd, 'diff', '--name-only', '-z', '--no-renames', base, sha, '--').split('\0'),
  );
  let relevant = false;
  function side(nodes, ref) {
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 4)
      throw Error('Нужны 1–4 узла карты на каждой версии');
    return nodes.map((node, i) => {
      const { path, anchor } = node;
      if (
        typeof path !== 'string' ||
        !/^[^/\n\r:\0]+(?:\/[^/\n\r:\0]+)*$/u.test(path) ||
        path.split('/').includes('..') ||
        typeof anchor !== 'string' ||
        anchor.trim().length < 3 ||
        anchor.length > 180 ||
        /[\r\n]/u.test(anchor)
      )
        throw Error('Проверь путь и фрагмент кода для узла ' + i);
      const content = git(cwd, 'show', ref + ':' + path);
      const lines = content.split('\n');
      const line = lines.findIndex((line) => line.includes(anchor.trim())) + 1;
      if (!line) throw Error('На ' + ref.slice(0, 8) + ' нет опоры для узла ' + path);
      if (lines.slice(line).some((line) => line.includes(anchor.trim())))
        throw Error('Для ' + path + ' нужен однозначный фрагмент кода');
      if (touched.has(path)) relevant = true;
      const owner = required(node.owner, 46, 'название модуля');
      const role = required(node.role, 108, 'роль модуля');
      const via = node.via ? required(node.via, 48, 'связь модулей') : '';
      if (i === nodes.length - 1 && via) throw Error('После последнего узла нет перехода');
      return { owner, role, via, source: publicText(basename(path), 64), line };
    });
  }
  const before = side(architecture.before, base);
  const after = side(architecture.after, sha);
  if (!relevant) throw Error('Карта не затрагивает изменённый код');
  if (
    JSON.stringify(before.map((x) => [x.owner, x.role, x.via])) ===
    JSON.stringify(after.map((x) => [x.owner, x.role, x.via]))
  )
    throw Error('На карте не видно, что изменилось');
  return {
    before,
    after,
    question: required(architecture.question, 88, 'вопрос'),
    cohesion: required(architecture.cohesion, 180, 'ответственность'),
    coupling: required(architecture.coupling, 180, 'связь и цена'),
  };
}

function publicMultiline(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw Error('Проверь ' + label + ' · 1–' + max + ' символов');
  const text = value.replace(/\r\n?/gu, '\n').trim();
  if (
    /<\/?(?:details|summary|script|iframe)|\/Users\/|\/private\/|\/tmp\/|\b(?:token|secret|password|authorization|bearer)\s*[:=]|[\w.+-]+@[\w.-]+\.[a-z]+/iu.test(
      text,
    )
  )
    throw Error('В схеме обнаружены непубличные данные или разметка');
  return text;
}

export function verifyAnchors(cwd, base, sha, anchors) {
  if (!Array.isArray(anchors) || !anchors.length || anchors.length > 12)
    throw Error('Для схемы нужны 1–12 опорных строк кода');
  const touched = new Set(
    git(cwd, 'diff', '--name-only', '-z', '--no-renames', base, sha, '--').split('\0'),
  );
  let relevant = false;
  const verified = anchors.map((item, i) => {
    const { path, ref, anchor } = item ?? {};
    if (
      typeof path !== 'string' ||
      !/^[^/\n\r:\0]+(?:\/[^/\n\r:\0]+)*$/u.test(path) ||
      path.split('/').includes('..') ||
      !['base', 'head'].includes(ref) ||
      typeof anchor !== 'string' ||
      anchor.trim().length < 3 ||
      anchor.length > 180 ||
      /[\r\n]/u.test(anchor)
    )
      throw Error('Проверь путь и фрагмент кода для опоры ' + i);
    const rev = ref === 'base' ? base : sha;
    const lines = git(cwd, 'show', rev + ':' + path).split('\n');
    const line = lines.findIndex((x) => x.includes(anchor.trim())) + 1;
    if (!line) throw Error('На ' + rev.slice(0, 8) + ' нет опоры для ' + path);
    if (lines.slice(line).some((x) => x.includes(anchor.trim())))
      throw Error('Для ' + path + ' нужен однозначный фрагмент кода');
    if (touched.has(path)) relevant = true;
    return { path, ref, line };
  });
  return { verified, relevant };
}

export function renderDiagrams(cwd, dir, base, sha, diagrams) {
  if (!Array.isArray(diagrams) || diagrams.length > 4)
    throw Error('Нужно от 0 до 4 отдельных схем');
  if (!diagrams.length) return [];
  let anyRelevant = false;
  const specs = diagrams.map((d, i) => {
    const title = required(d?.title, 96, 'заголовок схемы');
    const alt = required(d?.alt, 200, 'подпись схемы');
    const layout = d?.layout ?? 'auto';
    if (!['auto', 'split', 'stack', 'unified'].includes(layout))
      throw Error('Неизвестный layout схемы: ' + layout);
    const hasDiff = Boolean(d?.before?.trim() || d?.after?.trim());
    const hasSrc = Boolean(d?.src?.trim());
    if (hasDiff === hasSrc)
      throw Error('Для схемы ' + (i + 1) + ' передай либо before и after, либо один src');
    const before = hasDiff ? publicMultiline(d.before, 6000, 'схема Было') : '';
    const after = hasDiff ? publicMultiline(d.after, 6000, 'схема Стало') : '';
    if (hasDiff && before === after) throw Error('На схеме ' + (i + 1) + ' не видно изменений');
    const src = hasSrc ? publicMultiline(d.src, 6000, 'схема') : '';
    const { relevant } = verifyAnchors(cwd, base, sha, d.anchors);
    if (relevant) anyRelevant = true;
    return { title, alt, layout, before, after, src };
  });
  if (!anyRelevant) throw Error('Схемы не затрагивают изменённый код');
  return specs.map((spec, i) => {
    const num = String(10 + i).padStart(2, '0');
    const name = num + '-code.png';
    const out = join(dir, name);
    const args = [join(scripts, 'diagram.mjs'), '--lang', 'ru', '--title', spec.title, '--layout', spec.layout, '--out', out];
    if (spec.src) {
      const srcFile = join(dir, num + '-src.mmd');
      writeFileSync(srcFile, spec.src + '\n', { mode: 0o600 });
      args.push('--src', srcFile);
    } else {
      const beforeFile = join(dir, num + '-before.mmd');
      const afterFile = join(dir, num + '-after.mmd');
      writeFileSync(beforeFile, spec.before + '\n', { mode: 0o600 });
      writeFileSync(afterFile, spec.after + '\n', { mode: 0o600 });
      args.push('--before', beforeFile, '--after', afterFile);
    }
    call(cwd, 'node', args);
    return { name, alt: spec.alt };
  });
}

function concise(value) {
  const text = publicText(value, 400);
  if (text.length <= 138) return text;
  const sentences = text.match(/.*?[.!?](?=\s+|$)/gu) ?? [];
  let fact = '';
  for (const sentence of sentences) {
    if ((fact + sentence).length > 138) break;
    fact += sentence;
  }
  return fact.trim() || publicText(text, 138);
}

function figures(data) {
  const { cwd, sha, base, rounds, tips, summary } = data;
  if (
    !shaPattern.test(sha) ||
    !shaPattern.test(base) ||
    !rounds?.length ||
    rounds.at(-1).sha !== sha ||
    rounds.at(-1).review.verdict !== 'ACCEPT' ||
    rounds.at(-1).review.cases.some((c) => c.state !== 'PASS')
  )
    throw Error('Для пакета нужна принятая версия');
  const facts = changes(cwd, base, sha);
  const publicCases = (r) => r.review.cases.filter((c) => !/^HOLDOUT-/u.test(c.id));
  const frames = rounds.map((r) => {
    const { added, deleted } = r.sha === sha ? facts.stats : changes(cwd, base, r.sha).stats;
    const visible = publicCases(r);
    return {
      added,
      deleted,
      human: Boolean(r.human),
      total: visible.length,
      failures: visible.filter((c) => c.state === 'FAIL').map((c) => c.id),
    };
  });
  const final = rounds.at(-1).review;
  const finalVisible = publicCases(rounds.at(-1));
  const ids = new Set(frames.flatMap((r) => r.failures));
  if ([...ids].some((id) => !finalVisible.some((c) => c.id === id && c.state === 'PASS')))
    throw Error('Выполнены не все возвраты');
  const followed = finalVisible.filter((c) => ids.has(c.id));
  const selected = ids.size ? followed : finalVisible;
  const scenarios = selected.map((c) => {
    const failure = rounds
      .flatMap(publicCases)
      .find((x) => x.id === c.id && x.state === 'FAIL');
    return {
      id: publicText(c.id, 64),
      issue: failure ? concise(failure.observed) : '',
      text: concise(c.observed),
    };
  });
  const advice = tips.map((t) => ({
    reason: publicText(t.reasons.join(' · '), 115),
    summary: publicText(t.warning ? 'Заключение не подтверждено' : t.headline || t.groups[0], 195),
    action: publicText(
      t.warning
        ? ''
        : t.sha === sha
          ? 'После совета код не менялся.'
          : t.action || 'Передано исполнителю. Применение отдельно не подтверждено.',
      160,
    ),
  }));
  const brief = {};
  for (const [field, n] of Object.entries({ heading: 86, before: 160, after: 160, risk: 160 })) {
    brief[field] = publicText(summary[field], n);
    if (!brief[field]) throw Error('Не хватает поля ' + field);
  }
  const notes = [];
  if (summary.cohesion?.trim()) notes.push('**Где живёт правило:** ' + markdown(required(summary.cohesion, 220, 'ответственность')));
  if (summary.coupling?.trim()) notes.push('**Связи:** ' + markdown(required(summary.coupling, 220, 'связь и цена')));
  const focus = focusFiles(cwd, base, sha, summary.focusFiles);
  const delta = revisionDelta(data);
  const useDiagrams = Array.isArray(data.diagrams);
  const architecture = useDiagrams ? null : moduleMap(cwd, base, sha, summary.architecture);
  return {
    sha,
    base,
    architecture,
    notes,
    focusFiles: focus,
    delta,
    ...facts,
    summary: brief,
    rounds: frames,
    advice,
    scenarios,
    extra: final.cases.length - selected.length,
    retry: publicText(data.retry || '', 155),
  };
}

function image(path) {
  if (
    !lstatSync(path).isFile() ||
    realpathSync(path) !== join(realpathSync(dirname(path)), basename(path))
  )
    throw Error('Нужен обычный файл');
  const buf = readFileSync(path);
  const format =
    (path.endsWith('.png') && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') ||
    (path.endsWith('.gif') && buf.subarray(0, 4).toString() === 'GIF8');
  if (!format || buf.length > 12 * 1024 * 1024) throw Error('Проверь формат и размер медиа');
  return digest(path);
}

function render(cwd, template, src, out) {
  call(cwd, 'node', [
    join(scripts, 'report.mjs'),
    '--html',
    join(scripts, '../assets/' + template + '.html'),
    '--width',
    '800',
    '--data',
    src,
    '--out',
    out,
  ]);
}

export function standaloneMap(dir, data) {
  const cwd = process.cwd();
  const resolveCommit = (ref) =>
    git(cwd, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
  const base = resolveCommit(data.base),
    sha = resolveCommit(data.sha || 'HEAD');
  if (Array.isArray(data.diagrams)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return renderDiagrams(cwd, dir, base, sha, data.diagrams);
  }
  const architecture = moduleMap(cwd, base, sha, data.architecture);
  const summary = {
    before: required(data.before, 160, 'было'),
    after: required(data.after, 160, 'стало'),
  };
  const source = join(dir, 'map.render.json');
  write(source, { sha, base, section: 'code', architecture, summary, ...changes(cwd, base, sha) });
  render(cwd, 'factory', source, join(dir, '10-code.png'));
}

export function coverageData(dir, keys) {
  const file = join(dir, 'coverage.json');
  if (!existsSync(file) || !lstatSync(file).isFile())
    throw Error('Для набора функций нужен coverage.json');
  const data = json(file);
  const labels = data.groups?.flatMap((group) => group.items) ?? [];
  const items = new Map(labels.map((item) => [item.key, item]));
  if (
    !keys.length ||
    keys.length !== items.size ||
    items.size !== labels.length ||
    keys.some((key) => items.get(key)?.state !== 'pass' || !items.get(key)?.label?.trim())
  )
    throw Error('Карта не покрывает все подтверждённые функции');
  publicText(JSON.stringify(data), Number.MAX_SAFE_INTEGER);
  return file;
}

export function pack(dir, data) {
  const { cwd, base, sha, branch, target, media = [] } = data;
  const fig = figures(data);
  const folder = 'docs/pr/factory-' + sha.slice(0, 12);
  const files = [];
  const attach = (name, alt) =>
    files.push({ name, alt: markdown(alt), digest: image(join(dir, name)) });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (media.length && media[0].purpose === 'entry')
    throw Error('Сначала покажи результат, а не место входа');
  if (data.catalog?.length) {
    const src = coverageData(data.artifacts, data.catalog);
    if (!media.some((item) => item.purpose === 'result'))
      throw Error('Нужен пример фактического результата для набора функций');
    const chart = '00-result.png';
    render(cwd, 'feature-coverage', src, join(dir, chart));
    attach(
      chart,
      'Проверенный охват функций · ' + data.catalog.length + ' из ' + data.catalog.length,
    );
  }
  for (const [i, item] of media.entries()) {
    if (!/^[a-zA-Z0-9_-]+\.(?:png|gif)$/u.test(item.file) || !item.alt?.trim())
      throw Error('Для каждого медиа нужны имя и подпись');
    const src = join(data.artifacts, item.file);
    image(src);
    const name = String(i + 1).padStart(2, '0') + '-result.' + item.file.split('.').at(-1);
    copyFileSync(src, join(dir, name));
    attach(name, item.alt);
  }
  if (Array.isArray(data.diagrams)) {
    for (const diagram of renderDiagrams(cwd, dir, base, sha, data.diagrams)) {
      attach(diagram.name, diagram.alt);
    }
  } else {
    const src = join(dir, 'code.json');
    write(src, { ...fig, section: 'code' });
    render(cwd, 'factory', src, join(dir, '10-code.png'));
    attach('10-code.png', fig.summary.before + ' → ' + fig.summary.after);
  }
  {
    const src = join(dir, 'factory.json');
    write(src, { ...fig, section: 'factory' });
    render(cwd, 'factory', src, join(dir, '20-factory.png'));
    attach(
      '20-factory.png',
      'Независимая приёмка, раундов ' +
        fig.rounds.length +
        '. ' +
        (fig.advice.at(-1)?.summary ?? 'Упроститель не запускался.'),
    );
  }
  const last = data.rounds.at(-1);
  const tests = last.checks.filter(
    (c) => c.kind === 'test' && c.counts?.groups && c.stage !== 'ci-unit',
  );
  const outcomes = tests.map(
    (t) =>
      (t.stage.endsWith('browser') ? 'Браузер' : t.stage.endsWith('database') ? 'БД' : 'Тесты') +
      ' ' +
      t.counts.pass +
      '/' +
      t.counts.tests +
      (t.counts.skipped ? ' (пропущено ' + t.counts.skipped + ')' : ''),
  );
  const manifest = {
    base,
    sha,
    cwd,
    branch,
    target,
    folder,
    files,
    title: markdown(fig.summary.heading),
    lead: markdown(fig.summary.after),
    ...(fig.focusFiles.length && { focusFiles: fig.focusFiles }),
    ...(fig.delta.length && { delta: fig.delta }),
    notes: fig.notes,
    risk: markdown(fig.summary.risk),
    checked: outcomes.length
      ? outcomes.join(' · ')
      : 'Сценарии приёмки ' + last.review.cases.length,
  };
  write(join(dir, 'manifest.json'), manifest);
  writeFileSync(join(dir, 'preview.md'), body(manifest, ''));
  return manifest;
}

function body(m, prefix) {
  const media = m.files.map(
    (f) => '![' + f.alt + '](' + prefix + (prefix ? m.folder + '/' : '') + f.name + ')',
  );
  const blocks = [m.lead];
  if (m.delta?.length) {
    blocks.push(
      [
        '| Замечание | Коммит | Проверка |',
        '| --- | --- | --- |',
        ...m.delta.map((d) => '| ' + d.finding + ' | `' + d.commit + '` | ' + d.check + ' |'),
      ].join('\n'),
    );
  }
  if (m.focusFiles?.length) {
    blocks.push(
      [
        '**Куда смотреть глазами:**',
        ...m.focusFiles.map((f) => '- `' + f.path + '` — ' + f.note),
      ].join('\n'),
    );
  }
  blocks.push(...media, ...(m.notes ?? []), '**' + m.checked + '**. ' + m.risk);
  return blocks.join('\n\n') + '\n';
}

export function origin(cwd) {
  const remote = git(cwd, 'config', '--get', 'remote.origin.url');
  const parts = remote.match(
    /^(?:https:\/\/|ssh:\/\/git@|git@)(github\.com|gitlab\.com)[:/]([\w./-]+?)(?:\.git)?$/u,
  );
  if (!parts || parts[2].split('/').includes('..'))
    throw Error('Нужен подтверждённый адрес GitLab или GitHub в origin');
  return { host: parts[1], url: 'https://' + parts[1] + '/' + parts[2] };
}

export function finalize(dir) {
  const m = json(join(dir, 'manifest.json'));
  const { cwd, files, sha, base, branch, target, folder } = m;
  if (!shaPattern.test(sha) || folder !== 'docs/pr/factory-' + sha.slice(0, 12))
    throw Error('Пакет повреждён');
  const repo = origin(cwd);
  if (
    !target ||
    !branch ||
    ['develop', 'master', 'main', target].includes(branch) ||
    git(cwd, 'branch', '--show-current') !== branch
  )
    throw Error('Ожидалась отдельная ветка автора');
  git(cwd, 'check-ref-format', 'refs/heads/' + target);
  if (
    git(cwd, 'ls-remote', '--exit-code', 'origin', 'refs/heads/' + target).split(/\s/u)[0] !== base
  )
    throw Error('Целевая ветка обновилась. Требуется приёмка на новой базе.');
  if (git(cwd, 'status', '--porcelain', '--untracked-files=normal'))
    throw Error('Ветка изменилась после приёмки');
  const paths = files.map((f) => {
    if (
      !/^\d{2,}-(?:code|factory|result)\.(?:png|gif)$/u.test(f.name) ||
      image(join(dir, f.name)) !== f.digest
    )
      throw Error('Отличается содержимое пакета');
    return folder + '/' + f.name;
  });
  let mediaSha = git(cwd, 'rev-parse', 'HEAD');
  if (mediaSha === sha) {
    for (const rel of ['docs', 'docs/pr', folder]) {
      const path = join(cwd, rel);
      if (existsSync(path) && !lstatSync(path).isDirectory())
        throw Error('Небезопасный путь к медиа');
      if (!existsSync(path)) mkdirSync(path);
    }
    for (const [i, path] of paths.entries())
      copyFileSync(join(dir, files[i].name), join(cwd, path), 1);
    git(cwd, 'add', '--', ...paths);
    git(
      cwd,
      'commit',
      '--only',
      '-m',
      'Показать изменение кода и независимую приёмку',
      '--',
      ...paths,
    );
    mediaSha = git(cwd, 'rev-parse', 'HEAD');
  }
  const changed = git(cwd, 'diff', '--name-only', '-z', sha, mediaSha, '--')
    .split('\0')
    .filter(Boolean);
  if (
    git(cwd, 'rev-parse', mediaSha + '^') !== sha ||
    changed.length !== files.length ||
    changed.some((x) => !paths.includes(x)) ||
    files.some((f, i) => image(join(cwd, paths[i])) !== f.digest) ||
    git(cwd, 'status', '--porcelain')
  )
    throw Error('В финальном коммите разрешены только проверенные изображения');
  const prefix = repo.url + (repo.host === 'github.com' ? '/blob/' : '/-/raw/') + mediaSha + '/';
  const text = body(m, prefix);
  writeFileSync(
    join(dir, 'body.md'),
    repo.host === 'github.com' ? text.replace(/\.(png|gif)\)/gu, '.$1?raw=true)') : text,
  );
  const out = {
    repo: repo.url,
    mediaSha,
    title: m.title,
    branch,
    target,
    body: join(dir, 'body.md'),
  };
  write(join(dir, 'ready.json'), out);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, path] = process.argv.slice(2);
  if (cmd === 'pack') pack(dirname(path), json(path));
  else if (cmd === 'map') standaloneMap(dirname(resolve(path)), json(path));
  else if (cmd === 'finalize') console.log(JSON.stringify(finalize(resolve(path))));
  else throw Error('factory.mjs map PATH/map.json | pack PACKAGE/input.json | finalize PACKAGE');
}
