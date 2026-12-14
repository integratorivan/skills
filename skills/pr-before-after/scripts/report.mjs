// Export a trusted self-contained HTML scene to a static PR image, with no server.
// node report.mjs --html /tmp/scene.html --out docs/pr/example/counts.png [--width 800] [--theme light|dark]
// --data samples.json fills __PR_DATA__ in a JSON script block. --save-html scene.html keeps that variant.
// @media print should expose the main result and remove controls. Use the same input data as in chat.
// Inline styles, scripts and images only. For async charts set data-pending on <html> until ready.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { launchBrowser, parseArgs, runMain } from './lib.mjs';

runMain(async () => {
  const args = parseArgs(process.argv.slice(2), { options: ['html', 'out', 'width', 'theme', 'data', 'save-html'] });
  const width = Number(args.width ?? 800);
  const theme = args.theme ?? 'light';
  if (!/\.html?$/i.test(args.html) || !/\.png$/i.test(args.out)) {
    throw new Error('Укажи --html scene.html и --out scene.png');
  }
  if (!Number.isInteger(width) || width < 320 || width > 1600 || !['light', 'dark'].includes(theme)) {
    throw new Error('Нужны ширина 320–1600 и тема light или dark.');
  }
  let html = await readFile(args.html, 'utf8');
  const save = args['save-html'];
  if (save !== undefined && (!/\.html?$/i.test(save) || resolve(save) === resolve(args.html))) {
    throw new Error('Для --save-html нужен отдельный файл .html.');
  }
  if (args.data !== undefined) {
    const marker = '<script type="application/json" id="pr-data">__PR_DATA__</script>';
    if (!html.includes(marker)) throw new Error('В шаблоне нет блока ' + marker);
    const data = JSON.parse(await readFile(args.data, 'utf8'));
    const json = JSON.stringify(data).replaceAll('<', '\\u003c');
    html = html.replace(marker, () => marker.replace('__PR_DATA__', () => json));
  }
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      viewport: { width, height: 240 }, deviceScaleFactor: 2, colorScheme: theme,
      reducedMotion: 'reduce', offline: true, serviceWorkers: 'block',
    });
    const errors = new Set();
    page.on('pageerror', error => errors.add(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.add(message.text());
    });
    await page.route('**/*', route => {
      errors.add('Внешний ресурс. Встрой данные и стили в HTML.');
      return route.abort();
    });
    await page.emulateMedia({ media: 'print' });
    await page.setContent(html, { timeout: 10000 });
    await page.waitForSelector('html:not([data-pending])', { state: 'attached', timeout: 10000 });
    const issues = await page.evaluate(async () => {
      await document.fonts.ready;
      const problems = [];
      const visible = el => el.getClientRects().length > 0;
      const images = Array.from(document.images).filter(visible);
      for (const img of images) {
        try { await img.decode(); } catch { problems.push('Не удалось загрузить изображение'); }
      }
      if (!document.body.innerText.trim() && !document.querySelector('svg,canvas') && !images.length) {
        problems.push('Пустой отчёт');
      }
      if (document.documentElement.scrollWidth > innerWidth) problems.push('Контент выходит за ширину кадра');
      return problems;
    });
    const png = await page.screenshot({ fullPage: true, animations: 'disabled', timeout: 10000 });
    if (errors.size || issues.length) throw new Error([...errors, ...issues].join(' · '));
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, png);
    if (save) {
      await mkdir(dirname(save), { recursive: true });
      await writeFile(save, html);
    }
    console.log(args.out);
  } finally {
    await browser.close();
  }
});
