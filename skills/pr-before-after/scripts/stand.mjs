#!/usr/bin/env node
// Start the "before" and "after" copies of an app side by side, wait until every port answers, and stop
// all of them (whole process groups) on Ctrl+C or kill — no dev servers left hanging after the PR.
//
//   node stand.mjs \
//     --run "api-before:3001 => cd ../repo-pr-before && PORT=3001 pnpm --filter api dev" \
//     --run "web-before:5174 => cd ../repo-pr-before && pnpm vite --port 5174 --config /tmp/vite.before.mjs" \
//     --run "web-after:5173 => pnpm dev"
//
// Run it in the background. It prints "ГОТОВО" with the URLs once every port answers; each command's
// output goes to its own log file (paths printed at start). If a command exits early, the stand stops
// and prints the tail of that command's log.
//   node stand.mjs --stop        stop every stand started from this directory
//
// "name:port => command": the port is what to wait for (omit it for workers without a port).
// Options: --timeout 180 (seconds to wait for the ports)
// After the first stand that works, save the commands (ports, env, temporary configs) in the project's
// agent memory, so the next PR starts from them instead of rediscovering proxies and origins.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { HintedError, parseArgs, reportError, runMain, workPath } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), { options: ['timeout'], flags: ['stop'], repeatable: ['run'] });
const id = createHash('sha1').update(process.cwd()).digest('hex').slice(0, 8);
// One pid file per stand, so two stands started from the same folder do not clobber each other.
const pidFile = workPath(`stand-${id}-${process.pid}.json`);

runMain(async () => {
  if (args.stop) return stop();
  const runs = (args.run ?? []).map(parseRun);
  if (!runs.length) throw new Error('Нужен хотя бы один --run "имя:порт => команда". Подробности в начале файла.');
  for (const r of runs) if (r.port && (await answers(r.port))) throw new Error(`Порт ${r.port} (${r.name}) уже занят: lsof -nP -iTCP:${r.port} -sTCP:LISTEN покажет кем. Останови его или выбери другой порт.`);

  const children = [];
  const shutdown = (code = 0) => {
    for (const c of children) {
      try {
        process.kill(-c.child.pid, 'SIGTERM');
      } catch {}
    }
    setTimeout(() => {
      for (const c of children) {
        try {
          process.kill(-c.child.pid, 'SIGKILL');
        } catch {}
      }
      rmSync(pidFile, { force: true });
      process.exit(code);
    }, 1500);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => shutdown(0));

  for (const r of runs) {
    const log = workPath(`stand-${id}-${process.pid}-${r.name}.log`);
    const fd = openSync(log, 'w');
    const child = spawn('sh', ['-c', r.command], { detached: true, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    const entry = { ...r, log, child, exited: null };
    child.on('exit', (code, signal) => (entry.exited = code ?? signal));
    children.push(entry);
    console.log(`${r.name}: ${r.command}\n  лог: ${log}`);
  }
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, groups: children.map((c) => c.child.pid) }));

  const deadline = Date.now() + Number(args.timeout ?? 180) * 1000;
  const pending = new Set(children.filter((c) => c.port));
  while (pending.size) {
    for (const c of children) {
      if (c.exited !== null) {
        const tail = readFileSync(c.log, 'utf8').trimEnd().split('\n').slice(-15);
        reportAndStop(new HintedError(`${c.name} завершился с кодом ${c.exited} до готовности. Лог: ${c.log}`, ['Последние строки:', ...tail.map((l) => `  ${l}`)]));
        return;
      }
    }
    for (const c of [...pending]) if (await answers(c.port)) pending.delete(c);
    if (pending.size && Date.now() > deadline) {
      reportAndStop(new Error(`Не дождался портов ${[...pending].map((c) => `${c.name}:${c.port}`).join(', ')} за ${args.timeout ?? 180} с. Логи: ${[...pending].map((c) => c.log).join(', ')}`));
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`ГОТОВО: ${children.filter((c) => c.port).map((c) => `${c.name} → http://localhost:${c.port}`).join(', ')}`);
  console.log(`Остановить: kill ${process.pid}  (или node stand.mjs --stop из этой папки)`);
  setInterval(() => {
    for (const c of children) {
      if (c.exited !== null && !c.reported) {
        c.reported = true;
        console.error(`⚠ ${c.name} упал (код ${c.exited}). Лог: ${c.log}`);
      }
    }
  }, 1000);

  function reportAndStop(error) {
    reportError(error);
    shutdown(1);
  }
});

function parseRun(rule) {
  const m = rule.match(/^\s*([\w.-]+)(?::(\d+))?\s*=>\s*([\s\S]+)$/);
  if (!m) throw new Error(`--run "${rule}": нужен формат "имя:порт => команда"`);
  return { name: m[1], port: m[2] ? Number(m[2]) : null, command: m[3].trim() };
}

function answers(port) {
  const tryHost = (host) => new Promise((ok) => {
    const socket = net.connect({ port, host });
    socket.once('connect', () => (socket.destroy(), ok(true)));
    socket.once('error', () => ok(false));
    socket.setTimeout(400, () => (socket.destroy(), ok(false)));
  });
  return tryHost('127.0.0.1').then((v4) => v4 || tryHost('::1'));
}

function stop() {
  const dir = dirname(pidFile);
  const files = readdirSync(dir).filter((f) => f.startsWith(`stand-${id}-`) && f.endsWith('.json'));
  if (!files.length) return console.log('Стенд из этой папки не запущен.');
  for (const file of files) {
    const { pid, groups } = JSON.parse(readFileSync(`${dir}/${file}`, 'utf8'));
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      for (const g of groups) {
        try {
          process.kill(-g, 'SIGTERM');
        } catch {}
      }
      rmSync(`${dir}/${file}`, { force: true });
    }
    console.log(`Стенд остановлен (pid ${pid}).`);
  }
}
