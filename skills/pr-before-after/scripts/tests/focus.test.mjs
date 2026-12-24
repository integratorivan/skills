import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { drawMarks, launchBrowser, parseMark } from '../lib.mjs';
import { renderPair } from '../pair.mjs';

let browser, page;
before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage({ offline: true });
});
after(async () => browser?.close());

// Deliberately synthetic: compare the rendered contours against known UI geometry.
function shot(blocks, width = 300, height = 180, scale = 1) {
  return page.evaluate(({ blocks, width, height, scale }) => {
    const c = document.createElement('canvas');
    c.width = width * scale;
    c.height = height * scale;
    const ctx = c.getContext('2d');
    ctx.scale(scale, scale);
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    for (const [x, y, w, h, color = '#222'] of blocks) {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
    }
    return c.toDataURL();
  }, { blocks, width, height, scale });
}

async function pair(a, b, options = {}) {
  await page.setContent('<!doctype html><body></body>');
  await page.evaluate(renderPair, {
    rows: [{before: await a, after: await b}], captions: [], scale: 1, maxWidth: Infinity, diff: true, ...options,
  });
  return page.locator('.shot').evaluateAll(shots => shots.map(shot =>
    [...shot.querySelectorAll('.box')].map(box => [box.offsetLeft, box.offsetTop, box.offsetWidth, box.offsetHeight])));
}

const bars = [[10, 10, 50, 14], [10, 57, 91, 13], [10, 109, 80, 14]];
const none = [[], []];
test('identical images', async () => assert.deepEqual(await pair(shot(bars), shot(bars)), none));
test('one value changes in place', async () => {
  const box = [154, 57, 35, 13];
  const result = await pair(shot([...bars, box]), shot([...bars, [...box, '#ccc']]));
  assert.deepEqual(result, [[[150, 53, 43, 21]], [[150, 53, 43, 21]]]);
});
test('inserted row, following content moves down', async () => {
  const more = [bars[0], [10, 34, 65, 14], [10, 87, 91, 13], [10, 139, 80, 14]];
  assert.deepEqual(await pair(shot(bars), shot(more, 300, 210)), [[], [[6, 30, 73, 22]]]);
});
for (const [label, other] of [
  ['scrollbar only', [[293, 45, 4, 66]]],
  ['multiple unrelated changes', [[160, 10, 42, 14], [130, 120, 45, 13]]],
  ['large panel', [[80, 25, 190, 132]]],
  ['theme change', [[0, 0, 300, 180]]],
]) test(label, async () => assert.deepEqual(await pair(shot(bars), shot([...bars, ...other])), none));
test('width mismatch', async () => assert.deepEqual(await pair(shot(bars), shot(bars, 310)), none));
test('scrolled dialog with multiple distractors, crop at 2x and shrink', async () => {
  const a = shot([...bars, [285, 8, 5, 95]], 300, 180, 2);
  const b = shot([[21, 44, 49, 18], [148, 77, 41, 12], [285, 63, 5, 95]], 300, 180, 2);
  const focus = {before:[10, 57, 91, 13], after:[148, 77, 41, 12]};
  assert.deepEqual(await pair(a, b, {scale:2, diff:false, focus, crop:[6, 21, 280, 145], maxWidth:140}),
    [[[0, 14, 52, 15]], [[67, 24, 29, 14]]]);
});
test('new element only, nothing drawn in empty space', async () => {
  const result = await pair(shot([]), shot(bars), {diff:false, focus:{after:bars[1]}});
  assert.deepEqual(result, [[], [[6, 53, 99, 21]]]);
});
test('reject clipped target', async () => {
  await assert.rejects(pair(shot([]), shot(bars), {diff:false, crop:[20, 0, 250, 150], focus:{after:bars[1]}}), /focus-after/);
});
test('same visible label twice must not silently pick the first', async () => {
  await page.setContent('<button>Save</button><button>Save</button>');
  await assert.rejects(drawMarks(page, [parseMark('button')]), /одного видимого/);
  await assert.rejects(drawMarks(page, [parseMark('body :: Save')]), /несколько раз/);
});
test('hidden duplicate and adjacent text are outside the marked substring', async () => {
  await page.setContent('<button hidden>Save</button><button>Save the report</button>');
  await drawMarks(page, [parseMark('button :: Save')]);
  const frame = await page.locator('[data-pr-marks] rect').boundingBox();
  const button = await page.locator('button:visible').boundingBox();
  assert.ok(frame.width < button.width * 0.65 && frame.width > 20);
});
