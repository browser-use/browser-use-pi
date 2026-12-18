import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CDP } from '../dist/cdp.js';
import { CaptchaWatch } from '../dist/captcha.js';
import { BrowserUse } from '../dist/index.js';

/** A WebSocket CDP endpoint that answers the BrowserUse domain as `handle` says. Text frames only. */
async function fakeBrowser(handle) {
  const commands = [];
  const sockets = new Set();
  // Each discovery request and WebSocket dial, as [path, User-Agent].
  const dials = [];
  const server = createServer((req, res) => {
    dials.push([req.url, req.headers['user-agent']]);
    // Answer with fixed tokens only, so the response holds no request text.
    const token = new URL(req.url, url).searchParams.get('token') === 'u' ? 'u' : 't';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: `${url}?token=${token}` }));
  });
  server.on('upgrade', (req, socket) => {
    dials.push([req.url, req.headers['user-agent']]);
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        let length = buffer[1] & 127;
        let offset = 2;
        if (length === 126) [length, offset] = [buffer.readUInt16BE(2), 4];
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        const opcode = buffer[0] & 15;
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) return socket.end();
        if (opcode !== 1) continue;
        const message = JSON.parse(data.toString());
        commands.push(message.params ? [message.method, message.params] : [message.method]);
        // An answer may be a promise, to delay or withhold the response.
        void Promise.resolve(handle(message, emit)).then((answer) =>
          socket.write(
            frame(
              answer.error
                ? { id: message.id, error: answer.error }
                : { id: message.id, result: answer },
            ),
          ),
        );
      }
    });
  });
  const frame = (value) => {
    const data = Buffer.from(JSON.stringify(value));
    const head =
      data.length < 126
        ? Buffer.from([0x81, data.length])
        : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
    return Buffer.concat([head, data]);
  };
  /** Without a delay the event goes out at once, ahead of the answer to the command being handled. */
  const emit = (method, params, delayMs) => {
    const write = () => {
      for (const socket of sockets) socket.write(frame({ method, params }));
    };
    if (delayMs === undefined) write();
    else setTimeout(write, delayMs);
  };
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${server.address().port}/devtools/browser/fake`;
  return {
    url,
    commands,
    dials,
    emit,
    async connect() {
      const cdp = await CDP.connect(url, 1000);
      return { cdp, watch: new CaptchaWatch(cdp) };
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const started = {
  targetId: 'T1',
  vendor: 'recaptcha',
  url: 'https://example.com/login',
  startedAt: 1,
};
const finished = (success) => ({ ...started, durationMs: 40, finishedAt: 2, success });
/** A cloud browser with the solver off, which starts a solve once it is switched on. */
const solverOff = (onEnable) => {
  let enabled = false;
  return (message, emit) => {
    if (message.method === 'BrowserUse.getCaptchaSolverEnabled') return { enabled };
    if (message.method === 'BrowserUse.setCaptchaSolverEnabled') {
      enabled = message.params.enabled;
      if (enabled) onEnable?.(emit);
      return { enabled };
    }
    return { error: { code: -32601, message: `'${message.method}' wasn't found` } };
  };
};
test('passive solver events are reported once after completion', async () => {
  const fake = await fakeBrowser(solverOff());
  const { cdp, watch } = await fake.connect();
  try {
    fake.emit('BrowserUse.captchaSolverStarted', started);
    await cdp.send('BrowserUse.getCaptchaSolverEnabled', {});
    assert.match(watch.note(), /Captcha solver running/);
    fake.emit('BrowserUse.captchaSolverFinished', finished(true));
    await cdp.send('BrowserUse.getCaptchaSolverEnabled', {});
    assert.match(watch.note(), /finished: solved/);
    assert.equal(watch.note(), '');
  } finally {
    cdp.close();
    await fake.close();
  }
});

test('cdpHeaders go on each discovery request and WebSocket dial, and the token stays', async () => {
  const answers = {
    'Target.createTarget': { targetId: 'T9' },
    'Target.attachToTarget': { sessionId: 'S9' },
    'Target.getTargets': { targetInfos: [] },
  };
  const solver = solverOff((emit) => emit('BrowserUse.captchaSolverFinished', finished(true), 20));
  const fake = await fakeBrowser(
    (message, emit) => answers[message.method] ?? solver(message, emit),
  );
  const http = `${fake.url.replace('ws:', 'http:').replace(/\/devtools.*/, '')}/?token=`;
  const workspace = await mkdtemp(join(tmpdir(), 'bu-captcha-test-'));
  const agent = await BrowserUse.create({
    model: 'openai/gpt-5.4',
    browser: { cdpUrl: `${http}t` },
    cdpHeaders: { 'User-Agent': 'browser-use-internal/test' },
    browserSwitching: true,
    workspace,
  });
  try {
    await agent.execute("await browser.send('Target.getTargets', {})");
    // The new tab makes the close path dial again to close it.
    await agent.execute(`await reconnect(${JSON.stringify(`${http}u`)}); await tabs.open()`);
  } finally {
    await agent.close();
    await fake.close();
    await rm(workspace, { recursive: true, force: true });
  }
  const ua = 'browser-use-internal/test';
  const dial = (token) => [
    [`/json/version?token=${token}`, ua],
    [`/devtools/browser/fake?token=${token}`, ua],
  ];
  // The first cell, the reconnect, and the close path each discover and dial once.
  assert.deepEqual(fake.dials, [...dial('t'), ...dial('u'), ...dial('u')]);
  await assert.rejects(
    BrowserUse.create({ model: 'openai/gpt-5.4', cdpHeaders: { 'User-Agent': 1 } }),
    /cdpHeaders must map names to strings/,
  );
});

test('invalid captchaSolver setting is rejected', async () => {
  await assert.rejects(
    BrowserUse.create({
      model: 'openai/gpt-5.4',
      browser: { kind: 'cloud', apiKey: 'k', captchaSolver: 'no' },
    }),
    /captchaSolver must be true or false/,
  );
});
