import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { coverageData, pack, finalize, moduleMap, origin, verifyAnchors } from '../factory.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'compare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'src'),
    dir = join(root, 'report');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.name', 'Test'],
    ['user.email', 'test@example.test'],
    ['commit.gpgsign', 'false'],
  ])
    git('config', key, value);
  const file = join(cwd, 'view.mjs');
  const write = (text) => writeFileSync(file, text);
  const commit = () => {
    git('add', '--', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  write('export function shown(id){ return true; }\n');
  const base = commit();
  const remote = join(root, 'bare.git');
  git('clone', '-q', '--bare', cwd, remote);
  const url = 'https://gitlab.com/fixture/readonly.git';
  git('remote', 'add', 'origin', url);
  git('config', 'url.file://' + remote + '.insteadOf', url);
  const branch = 'feat/display';
  git('switch', '-q', '-c', branch);
  write('export function shown(id){ return Boolean(id); }\n');
  const sha = commit();
  const node = (role, anchor) => ({ owner: 'Доска', role, path: 'view.mjs', anchor, via: '' });
  const architecture = {
    question: 'Кто решает, что задача появилась?',
    before: [node('Принимает любой переход', 'return true;')],
    after: [node('Проверяет id', 'return Boolean(id);')],
    cohesion: 'Проверка остаётся в доске.',
    coupling: 'Нового вызова API нет.',
  };
  const summary = {
    heading: 'Учитывать только найденную задачу',
    before: 'Любой переход учитывался.',
    after: 'Без задачи счётчик не меняется.',
    risk: 'Проверена одна точка входа.',
    architecture,
  };
  const cases = ['MAIN', 'NEGATIVE', 'NEIGHBOR'].map((id) => ({
    id,
    observed: 'В отчёте верный счётчик.',
    state: 'PASS',
  }));
  const rounds = [
    {
      sha,
      review: { verdict: 'ACCEPT', cases },
      checks: [{ kind: 'test', stage: 'test', counts: { groups: 1, pass: 3, tests: 3 } }],
    },
  ];
  return {
    dir,
    git,
    write,
    remote,
    input: { cwd, base, sha, branch, target: 'main', summary, rounds, tips: [], media: [] },
  };
}

test('sides come from the right Git revisions, a missing anchor or a false acceptance cannot be published', (t) => {
  const { input, dir } = fixture(t);
  const { cwd, sha, base, summary } = input;
  const map = moduleMap(cwd, base, sha, summary.architecture);
  assert.equal(map.before[0].line, 1);
  assert.equal(map.after[0].line, 1);
  assert.throws(() => moduleMap(cwd, sha, base, summary.architecture), /опоры/);
  assert.throws(
    () => pack(dir, { ...input, summary: { ...summary, after: '<details>long</details>' } }),
    /непубличные/,
  );
  assert.throws(
    () => pack(dir, { ...input, summary: { ...summary, risk: 'В папке /Users/demo' } }),
    /непубличные/,
  );
  assert.throws(
    () => pack(dir, { ...input, media: [{ file: '../oops.png', alt: 'кадр' }] }),
    /имя/,
  );
  assert.throws(() => pack(dir, { ...input, rounds: [] }), /принятая/);
  assert.throws(
    () => pack(dir, { ...input, rounds: [{ sha, review: { verdict: 'RETURN' } }] }),
    /принятая/,
  );
});

test('actual PNGs and a short visible body, verified hashes, media-only idempotent finalization on a local bare remote', (t) => {
  const { dir, input, git, remote } = fixture(t);
  assert.equal(origin(input.cwd).url, 'https://gitlab.com/fixture/readonly');
  const manifest = pack(dir, input);
  assert.deepEqual(
    manifest.files.map((f) => f.name),
    ['10-code.png', '20-factory.png'],
  );
  assert.ok(manifest.files.every((f) => readFileSync(join(dir, f.name)).length > 15000));
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  assert.doesNotMatch(read('preview.md'), /details|summary|Users|\.log/iu);
  assert.ok(read('preview.md').length < 650);
  const code = join(dir, '10-code.png'),
    backup = join(dir, 'untouched.png');
  copyFileSync(code, backup);
  copyFileSync(join(dir, '20-factory.png'), code);
  assert.throws(() => finalize(dir), /содержимое/);
  copyFileSync(backup, code);
  assert.equal(git('rev-parse', 'HEAD'), input.sha);
  const { mediaSha } = finalize(dir);
  assert.equal(git('rev-parse', 'HEAD^'), input.sha);
  assert.equal(finalize(dir).mediaSha, mediaSha);
  assert.equal(read('body.md').split(mediaSha).length, 3);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'main'), input.base);
  git('--git-dir=' + remote, 'fetch', '-q', input.cwd, mediaSha + ':refs/heads/main');
  assert.throws(() => finalize(dir), /ветка обновилась/);
});

test('result, full coverage, code and process are visible without expanding a section', (t) => {
  const { dir, input } = fixture(t);
  const artifacts = join(dir, 'author');
  mkdirSync(artifacts, { recursive: true });
  const file = join(artifacts, 'coverage.json');
  const catalog = ['card', 'agents'];
  const items = catalog.map((key, i) => ({ key, label: i ? 'Агенты' : 'Карточка', state: 'pass' }));
  const write = (list, title = 'Обе функции отражены в отчёте') =>
    writeFileSync(
      file,
      JSON.stringify({
        title,
        source: 'Тестовые данные',
        label: 'Охват',
        groups: [{ title: 'Функции', items: list }],
      }),
    );
  const data = { ...input, artifacts, catalog };
  assert.throws(() => coverageData(artifacts, catalog), /coverage/);
  write([items[0]]);
  assert.throws(() => coverageData(artifacts, catalog), /покрывает/);
  write([items[0], items[0]]);
  assert.throws(() => coverageData(artifacts, catalog), /покрывает/);
  write([items[0], { ...items[1], state: 'unknown' }]);
  assert.throws(() => coverageData(artifacts, catalog), /покрывает/);
  write(items, '/Users/demo');
  assert.throws(() => coverageData(artifacts, catalog), /непубличные/);
  write(items);
  assert.equal(coverageData(artifacts, catalog), file);
  assert.throws(() => pack(dir, data), /фактического результата/);
  assert.throws(() => pack(dir, { ...data, media: [{ purpose: 'entry' }] }), /Сначала/);
  const sample = join(artifacts, 'view.png');
  const map = join(dir, 'map.json');
  writeFileSync(map, JSON.stringify({ base: input.base, sha: input.sha, ...input.summary }));
  execFileSync(
    process.execPath,
    [new URL('../factory.mjs', import.meta.url).pathname, 'map', map],
    { cwd: input.cwd },
  );
  copyFileSync(join(dir, '10-code.png'), sample);
  const manifest = pack(dir, {
    ...data,
    media: [{ file: 'view.png', alt: 'Пример', purpose: 'result' }],
  });
  assert.deepEqual(
    manifest.files.map((f) => f.name),
    ['00-result.png', '01-result.png', '10-code.png', '20-factory.png'],
  );
  const body = readFileSync(join(dir, 'preview.md'), 'utf8');
  assert.doesNotMatch(body, /details|summary/iu);
  assert.ok(body.indexOf('00-result.png') < body.indexOf('10-code.png'));
});

test('separate Mermaid/Pele diagrams render via diagram.mjs, verify Git anchors and support empty diagrams for copy fixes', (t) => {
  const { dir, input, git } = fixture(t);
  const { cwd, base, sha, summary } = input;
  const publicSummary = {
    heading: summary.heading,
    before: summary.before,
    after: summary.after,
    cohesion: 'Проверка id собрана в функции shown.',
    coupling: 'Новых зависимостей между слоями нет.',
    risk: summary.risk,
  };
  assert.throws(
    () =>
      verifyAnchors(cwd, base, sha, [
        { path: 'view.mjs', ref: 'base', anchor: 'Boolean(id)' },
      ]),
    /опоры/,
  );
  const diagrams = [
    {
      title: 'Поток открытия задачи',
      alt: 'Схема ветвления проверки id задачи',
      layout: 'split',
      before: 'flowchart LR\n  Open["Переход"] --> Shown["shown(id)"] --> Count["Счётчик +1"]',
      after:
        'flowchart LR\n  Open["Переход"] --> Shown["shown(id)"]\n  Shown -->|есть id| Count["Счётчик +1"]\n  Shown -->|нет id| Skip["Пропуск"]',
      anchors: [
        { path: 'view.mjs', ref: 'base', anchor: 'return true;' },
        { path: 'view.mjs', ref: 'head', anchor: 'return Boolean(id);' },
      ],
    },
    {
      title: 'Последовательность проверки',
      alt: 'Последовательность вызовов при проверке id',
      src: 'sequenceDiagram\n  UI->>View: shown(id)\n  alt id задан\n    View-->>UI: true\n  else пусто\n    View-->>UI: false\n  end',
      anchors: [{ path: 'view.mjs', ref: 'head', anchor: 'export function shown(id)' }],
    },
  ];
  const manifest = pack(dir, { ...input, summary: publicSummary, diagrams });
  assert.deepEqual(
    manifest.files.map((f) => f.name),
    ['10-code.png', '11-code.png', '20-factory.png'],
  );
  assert.ok(manifest.files.every((f) => readFileSync(join(dir, f.name)).length > 10000));
  const preview = readFileSync(join(dir, 'preview.md'), 'utf8');
  assert.match(preview, /Где живёт правило/);
  assert.match(preview, /10-code\.png/);
  assert.match(preview, /11-code\.png/);
  const { mediaSha } = finalize(dir);
  assert.equal(git('rev-parse', 'HEAD^'), sha);
  assert.equal(readFileSync(join(dir, 'body.md'), 'utf8').split(mediaSha).length, 4);

  const emptyDir = join(dir, 'copy-only');
  git('reset', '--hard', '-q', sha);
  const copyManifest = pack(emptyDir, { ...input, summary: publicSummary, diagrams: [] });
  assert.deepEqual(
    copyManifest.files.map((f) => f.name),
    ['20-factory.png'],
  );
});
