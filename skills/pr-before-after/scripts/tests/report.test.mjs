import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from '../lib.mjs';

const path = name => fileURLToPath(new URL(name, import.meta.url));
async function scene(t, template, data) {
  const dir = mkdtempSync(join(tmpdir(), 'report-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  writeFileSync(join(dir,'data.json'), JSON.stringify(data));
  execFileSync(process.execPath, [path('../report.mjs'), '--html',path('../../assets/'+template+'.html'),
    '--data',join(dir,'data.json'), '--save-html',join(dir,'out.html'), '--out',join(dir,'out.png'), '--width','390']);
  assert.equal(readFileSync(join(dir,'out.png')).readUInt32BE(16),780);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true,viewport:{width:320,height:900}});
  await page.setContent(readFileSync(join(dir,'out.html'),'utf8'));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  return page;
}

test('distributions preserve zero, switch samples, print without tabs and escape text', async t => {
  const source = '</script><script>window.injected=true</script>$&';
  const page = await scene(t,'distribution',{context:'test',unit:'ms',source,series:[
    {label:'one',cuts:[1,2],before:[2,0],after:[0]},
    {label:'two',cuts:[1,3],before:[5,1,2],after:[2,1]},
  ]});
  assert.equal(await page.textContent('footer'),source);
  assert.equal(await page.evaluate(()=>window.injected),undefined);
  assert.match(await page.textContent('#headline'),/1 → 0/);
  await page.getByText('two',{exact:true}).click();
  assert.match(await page.textContent('#headline'),/2 → 1,5/);
  assert.match(await page.textContent('#tail'),/5 ms → 2 ms/);
  assert.equal(await page.locator('svg path').count(),2);
  await page.emulateMedia({media:'print'});
  assert.equal(await page.locator('nav').isVisible(),false);
});

test('file selection updates counts, map and ranked paths together', async t => {
  const page = await scene(t,'treemap',{title:'diff',source:'test',files:[
    {name:'a.ts',add:10,del:4,group:'api'}, {name:'b.ts',add:0,del:6,group:'web'},
  ]});
  assert.equal(await page.locator('#map button').count(),2);
  await page.getByText('web',{exact:true}).click();
  assert.deepEqual(await page.locator('.stats b').allTextContents(),['1','0','6','6']);
  assert.equal(await page.locator('#map button').count(),1);
  assert.equal(await page.textContent('li span'),'b.ts');
  assert.match(await page.textContent('output'),/b.ts/);
});
