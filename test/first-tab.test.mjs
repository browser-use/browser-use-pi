import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { BrowserUse, CDP } from '../dist/index.js';
import { openBrowser } from '../dist/browser.js';
import { startFixture } from './fixture.mjs';

// A dedicated browser starts with one empty tab. Hosts read that tab, so the work must happen in it.
const html = (title) => `data:text/html,<title>${title}</title>`;

/** A browser of its own per test, with its first tab's id and an agent on it. */
async function session(t, options = {}, prepare) {
  const external = await openBrowser();
  let agent;
  let cdp;
  t.after(async () => {
    await agent?.close().catch(() => {});
    if (agent) await rm(agent.workspace, { recursive: true, force: true });
    cdp?.close();
    await external.close();
  });
  cdp = await CDP.connect(external.endpoint);
  const pages = async () =>
    (await cdp.send('Target.getTargets')).targetInfos.filter((p) => p.type === 'page');
  const first = prepare ? await prepare(cdp, pages) : (await pages())[0].targetId;
  agent = await BrowserUse.create({
    model: 'openai/gpt-5.4',
    browser: { cdpUrl: external.endpoint },
    dedicatedBrowser: true,
    ...options,
  });
  const js = async (code) => {
    const { text } = await agent.execute(`JSON.stringify(await (async () => { ${code} })())`);
    return JSON.parse(text.trim().replace(/^'|'$/g, ''));
  };
  const titles = async () => (await pages()).map((p) => p.title).sort();
  const title = async (id) => (await pages()).find((p) => p.targetId === id)?.title;
  return { agent, cdp, external, first, js, pages, title, titles };
}

test('the first tabs.open works in the empty tab, later ones open new tabs, and cleanup keeps it', async (t) => {
  const s = await session(t);
  const a = await s.js(`page = await tabs.open('${html('one')}'); return page.targetId`);
  assert.equal(a, s.first);
  assert.deepEqual(await s.titles(), ['one']);
  assert.equal(s.agent.currentTarget, s.first);
  const b = await s.js(`return (await tabs.open('${html('two')}')).targetId`);
  assert.notEqual(b, s.first);
  assert.deepEqual(await s.titles(), ['one', 'two']);
  await s.agent.close();
  assert.deepEqual(await s.titles(), ['one'], 'Only the tab the agent created is closed.');
});

test('a new-tab page is taken over too, also by tabs.open() without a URL', async (t) => {
  const s = await session(t, {}, async (cdp, pages) => {
    const [initial] = await pages();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://newtab/' });
    await cdp.send('Target.closeTarget', { targetId: initial.targetId });
    return targetId;
  });
  const opened = await s.js(
    `const t = await tabs.open(); return [t.targetId, (await t.info()).url]`,
  );
  assert.deepEqual(opened, [s.first, 'about:blank']);
  assert.equal((await s.pages()).length, 1);
});

test('parallel tabs.open calls and `page` each get their own tab', async (t) => {
  const s = await session(t);
  const ids = await s.js(`
    const [a, b, c] = await Promise.all(['a', 'b', 'c'].map((n) => tabs.open('data:text/html,<title>' + n + '</title>')));
    await page.goto('${html('page')}');
    return [a.targetId, b.targetId, c.targetId, page.targetId]`);
  assert.equal(new Set(ids).size, 4);
  assert.equal(ids.filter((id) => id === s.first).length, 1);
  assert.deepEqual(await s.titles(), ['a', 'b', 'c', 'page']);
});

test('page.goto and tabs.open at the same time do not share the empty tab', async (t) => {
  const s = await session(t);
  const ids = await s.js(`
    const [, opened] = await Promise.all([page.goto('${html('page')}'), tabs.open('${html('opened')}')]);
    return [page.targetId, opened.targetId]`);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.includes(s.first));
  assert.deepEqual(await s.titles(), ['opened', 'page']);
});

test('an empty tab the agent opened on purpose is not taken over', async (t) => {
  const s = await session(t);
  const ids = await s.js(`
    await page.goto('${html('main')}');
    const { targetId: raw } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const blank = await tabs.open();
    const next = await tabs.open('${html('next')}');
    return [page.targetId, raw, blank.targetId, next.targetId]`);
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(await s.titles(), ['about:blank', 'about:blank', 'main', 'next']);
  // The same after a worker restart, which loses JavaScript state.
  await assert.rejects(s.agent.execute('while(true){}', { timeoutMs: 50 }), /exceeded/);
  const after = await s.js(`return (await tabs.open('${html('after')}')).targetId`);
  assert.ok(!ids.includes(after));
});

test('a page that only looked at the empty tab gives it up; one that changed it keeps it', async (t) => {
  const looked = await session(t);
  const ids = await looked.js(`
    await page.info(); await page.snapshot(); await page.screenshot();
    const opened = await tabs.open('${html('opened')}');
    await page.goto('${html('page')}');
    return [opened.targetId, page.targetId, (await opened.info()).title]`);
  assert.equal(ids[0], looked.first);
  assert.notEqual(ids[1], looked.first);
  assert.equal(ids[2], 'opened');

  const changed = await session(t);
  const kept = await changed.js(`
    await page.evaluate(() => { document.body.textContent = 'draft'; });
    const opened = await tabs.open('${html('opened')}');
    return [page.targetId, opened.targetId, await page.evaluate(() => document.body.textContent)]`);
  assert.equal(kept[0], changed.first);
  assert.notEqual(kept[1], changed.first);
  assert.equal(kept[2], 'draft');

  const held = await session(t);
  const got = await held.js(`
    const mine = await tabs.get((await tabs.list())[0].targetId);
    return [mine.targetId, (await tabs.open('${html('opened')}')).targetId]`);
  assert.equal(got[0], held.first);
  assert.notEqual(got[1], held.first, 'A tab the agent holds from tabs.get() is its own.');
});

test('a failed first tabs.open leaves the tab for the next try', async (t) => {
  const s = await session(t);
  await assert.rejects(
    s.agent.execute("await tabs.open('http://127.0.0.1:1/')"),
    /Navigation failed/,
  );
  assert.equal(await s.js(`return (await tabs.open('${html('retry')}')).targetId`), s.first);
  assert.deepEqual(await s.titles(), ['retry']);
});

test('a domain policy blocks the URL, and the allowed one then opens in the first tab', async (t) => {
  const fixture = await startFixture();
  t.after(() => fixture.close());
  const s = await session(t, { allowedDomains: ['127.0.0.1'] });
  await assert.rejects(s.agent.execute("await tabs.open('https://example.com/')"), /domain policy/);
  assert.equal((await s.pages()).length, 1);
  const opened = await s.js(
    `page = await tabs.open('${fixture.url}'); return [page.targetId, (await page.info()).url]`,
  );
  assert.deepEqual(opened, [s.first, `${fixture.url}/`]);
  // The policy guards the taken-over tab as it does a new one.
  await s.agent.execute(
    "await page.evaluate(() => { location.href = 'https://example.com/'; }); await new Promise((r) => setTimeout(r, 500))",
  );
  assert.doesNotMatch((await s.pages())[0].title, /Example Domain/);
  assert.equal((await s.pages()).length, 1);
});

for (const [name, code] of [
  ['tabs.open', 'page = await tabs.open(URL)'],
  ['page.goto', 'await page.goto(URL)'],
])
  test(`${name} falls back to a new tab when a domain policy keeps the new-tab page closed`, async (t) => {
    const fixture = await startFixture();
    t.after(() => fixture.close());
    const s = await session(t, { allowedDomains: ['127.0.0.1'] }, async (cdp, pages) => {
      const [initial] = await pages();
      const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://newtab/' });
      await cdp.send('Target.closeTarget', { targetId: initial.targetId });
      return targetId;
    });
    const [id, url] = await s.js(
      `${code.replace('URL', JSON.stringify(fixture.url))}; return [page.targetId, (await page.info()).url]`,
    );
    assert.notEqual(id, s.first);
    assert.equal(url, `${fixture.url}/`);
    assert.equal((await s.pages()).length, 2);
  });

test('reconnect() keeps the takeover for an unused empty tab and never retakes a used one', async (t) => {
  const s = await session(t);
  await s.agent.execute('await page.info(); await reconnect()');
  assert.equal(await s.js(`page = await tabs.open(); return page.targetId`), s.first);
  await s.agent.execute('await reconnect()');
  const ids = await s.js(
    `const t = await tabs.open('${html('second')}'); await page.info(); return [page.targetId, t.targetId]`,
  );
  assert.equal(ids[0], s.first, 'page stays on the tab it had.');
  assert.notEqual(ids[1], s.first);
});

test('a worker restart during the first tabs.open does not leave the first tab behind', async (t) => {
  const s = await session(t);
  await assert.rejects(
    s.agent.execute('await tabs.open(); while(true){}', { timeoutMs: 3000 }),
    /exceeded/,
  );
  assert.equal(await s.js(`return (await tabs.open('${html('again')}')).targetId`), s.first);
  assert.equal((await s.pages()).length, 1);
});

test("the user's own browser is unchanged: tabs.open never touches its empty tab", async (t) => {
  const s = await session(t, { dedicatedBrowser: false });
  const opened = await s.js(`return (await tabs.open('${html('agent')}')).targetId`);
  assert.notEqual(opened, s.first);
  assert.deepEqual(await s.titles(), ['about:blank', 'agent']);
  await s.agent.close();
  assert.deepEqual(
    (await s.pages()).map((p) => p.targetId),
    [s.first],
  );
});
