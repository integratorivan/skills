#!/usr/bin/env node
// Log in through the app's own form once and save the session (Playwright storageState) for
// shoot.mjs / record.mjs, instead of writing a one-off login script every time.
//
//   node auth.mjs --url http://localhost:5173/login \
//     --fill "label=Почта => demo@example.com" --fill "label=Пароль => env:DEMO_PASSWORD" \
//     --submit "role=button[name=Войти]" --out /tmp/auth-5173.json
//   node shoot.mjs --url http://localhost:5173/reports --storage-state /tmp/auth-5173.json --out …
//
// Values: plain text, env:VAR (from the environment) or file:.env.demo-credentials#KEY (a dotenv file).
// Secrets are never printed. A session rarely carries over to another port: localStorage is per origin
// (host:port) and the "before" copy's API often has its own session store, so make a file per port.
//
// Options: --submit <selector>  (default: Enter in the last field)
//          --wait <selector>    (an element that appears after login)
//          --wait-url <glob>    (default: any URL that is not a login page)
//          --check <url>        (after login, open it and fail if it still redirects to the login page)
//          --setup steps.mjs    (what flags can't do: SSO button, OTP; export default async ({ page, context }) => {})
//          --viewport --timeout --theme --locale --cookie --local-storage
// Keep the file in the scratch dir, never commit it, delete it after the work.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  HintedError, act, launchBrowser, locate, newContext, openPage, parseArgs, parseMark, prepareContext, runMain, runSetup,
} from './lib.mjs';

const args = parseArgs(process.argv.slice(2), {
  options: ['url', 'out', 'submit', 'wait', 'wait-url', 'check', 'setup', 'viewport', 'timeout', 'theme', 'locale', 'scale', 'goto-timeout'],
  repeatable: ['fill', 'cookie', 'local-storage'],
});
const LOGIN = /(^|\/)(log-?in|sign-?in|signin|auth|sso)(\/|$)/i;

runMain(async () => {
  if (typeof args.url !== 'string' || typeof args.out !== 'string' || (!args.fill?.length && !args.setup)) {
    throw new Error('Нужны --url, --out и хотя бы одно --fill "селектор => значение" (или --setup). Подробности в начале файла.');
  }
  const browser = await launchBrowser();
  try {
    const context = await newContext(browser, args);
    await prepareContext(context, args);
    const page = await context.newPage();
    await openPage(page, { ...args, 'allow-login': true, wait: undefined });
    const startPath = new URL(page.url()).pathname;
    let last = null;
    for (const rule of args.fill ?? []) {
      const { selector, label } = parseMark(rule);
      last = await locate(page, selector);
      await last.fill(secret(label));
    }
    await runSetup(args.setup, { page, context });
    if (typeof args.submit === 'string') await act(page, args.submit, 'click');
    else if (last) await last.press('Enter');

    try {
      if (typeof args.wait === 'string') await locate(page, args.wait);
      else if (typeof args['wait-url'] === 'string') await page.waitForURL(args['wait-url'], { timeout: 15_000 });
      else await page.waitForURL((url) => !LOGIN.test(url.pathname) && url.pathname !== startPath, { timeout: 15_000 });
    } catch {
      const alert = await page.locator('[role=alert], .error, [aria-invalid=true]').allInnerTexts().catch(() => []);
      throw new HintedError(`Вход не завершился: страница осталась на ${new URL(page.url()).pathname}.`, [
        ...(alert.filter(Boolean).length ? [`На странице: ${alert.filter(Boolean).join(' | ').slice(0, 200)}`] : []),
        'Проверь селекторы полей (--fill), кнопку (--submit) и сами данные. Если после входа URL не меняется, укажи --wait <селектор>.',
      ]);
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    if (typeof args.check === 'string') {
      const probe = await context.newPage();
      await probe.goto(args.check, { waitUntil: 'load' });
      if (LOGIN.test(new URL(probe.url()).pathname)) throw new Error(`Сессия не держится: ${args.check} всё равно ведёт на ${new URL(probe.url()).pathname}.`);
      await probe.close();
    }
    const state = await context.storageState({ path: args.out });
    const origin = new URL(page.url()).origin;
    console.log(`Сессия сохранена: ${resolve(args.out)} (${origin}, cookies: ${state.cookies.length}, localStorage: ${state.origins.length ? 'есть' : 'нет'})`);
    console.log(`Дальше: --storage-state ${args.out} в shoot.mjs/record.mjs для ${origin}. Для другого порта сделай отдельный файл (localStorage и база сессий у копий свои). Не коммить его.`);
  } finally {
    await browser.close();
  }
});

// env:VAR, file:path#KEY or the literal value. Never echoed.
function secret(value) {
  if (value.startsWith('env:')) {
    const name = value.slice(4);
    if (process.env[name] === undefined) throw new Error(`Переменной окружения ${name} нет.`);
    return process.env[name];
  }
  if (value.startsWith('file:')) {
    const [file, key] = value.slice(5).split('#');
    const text = readFileSync(file, 'utf8');
    const line = text.split('\n').find((l) => l.replace(/^\s*export\s+/, '').startsWith(`${key}=`));
    if (!line) throw new Error(`В ${file} нет ключа ${key}.`);
    return line.slice(line.indexOf('=') + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return value;
}
