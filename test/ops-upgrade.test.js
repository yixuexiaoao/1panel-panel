import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { createApp, resolveUpgradeTarget } from '../server/app.js';
import { requestText, PanelError } from '../server/panel.js';
import { HttpError } from '../server/util.js';
import { createMockPanel } from './mock-panel.js';

const API_KEY = 'ops-test-api-key';
const PASSWORD = 'ops-test-password';

async function withEnv(panelSpecs, extraCfg, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opf-ops-'));
  const panels = [];
  let app;
  try {
    for (const spec of panelSpecs) {
      const panel = createMockPanel({ apiKey: API_KEY, ...spec });
      const url = await panel.listen();
      panels.push({ panel, url, spec });
    }
    const cfg = {
      ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: PASSWORD, POLL_INTERVAL: '0' }),
      upgradePollMs: 30,
      upgradeTimeoutMs: 5000,
      commandPollMs: 5,
      ntpRetryDelayMs: 5,
      ...extraCfg,
    };
    app = createApp(cfg, () => {});
    const base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;

    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'opf' },
      body: JSON.stringify({ username: 'admin', password: PASSWORD }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    const call = async (method, url, body) => {
      const res = await fetch(`${base}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'opf', Cookie: cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text), res };
    };

    const waitJob = async (id) => {
      for (let i = 0; i < 120; i++) {
        const { json } = await call('GET', `/api/jobs/${id}`);
        if (json.data.status !== 'running') return json.data;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`job ${id} timeout`);
    };

    const addServer = async (name, url, extra = {}) => {
      const r = await call('POST', '/api/servers', { name, url, apiKey: API_KEY, ...extra });
      assert.equal(r.status, 200);
      return r.json.data;
    };

    await fn({ dir, base, app, panels, call, waitJob, addServer });
  } finally {
    if (app) await app.close();
    await Promise.all(panels.map((p) => p.panel.close()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('resolveUpgradeTarget 单元测试：通道选择、版本号归一化与非法输入拦截', () => {
  const crossMinor = { newVersion: '', latestVersion: 'v2.5.2', testVersion: 'v2.6.0-beta.1' };
  assert.equal(resolveUpgradeTarget(crossMinor, 'auto'), 'v2.5.2');
  assert.equal(resolveUpgradeTarget(crossMinor, 'new'), '');
  assert.equal(resolveUpgradeTarget(crossMinor, 'latest'), 'v2.5.2');
  assert.equal(resolveUpgradeTarget(crossMinor, 'test'), 'v2.6.0-beta.1');

  const both = { newVersion: 'v2.0.6', latestVersion: 'v2.5.2', testVersion: 'v2.6.0-rc.1' };
  assert.equal(resolveUpgradeTarget(both, 'auto'), 'v2.0.6');
  assert.equal(resolveUpgradeTarget(both, 'new'), 'v2.0.6');
  assert.equal(resolveUpgradeTarget(both, 'latest'), 'v2.5.2');
  assert.equal(resolveUpgradeTarget(both, 'test'), 'v2.6.0-rc.1');

  assert.equal(resolveUpgradeTarget(crossMinor, 'auto', '2.5.2'), 'v2.5.2');
  assert.equal(resolveUpgradeTarget(crossMinor, 'new', ' v2.5.2 '), 'v2.5.2');
  assert.equal(resolveUpgradeTarget(crossMinor, 'auto', '2.6.0-beta.1'), 'v2.6.0-beta.1');

  for (const invalid of ['bad', 'v1.2', '1.2.3;rm', 123]) {
    assert.throws(
      () => resolveUpgradeTarget(crossMinor, 'auto', invalid),
      (err) => err instanceof HttpError && err.status === 400,
    );
  }
});

test('POST /api/upgrade/check 与 POST /api/upgrade/notes：保留字段、按需检查与更新说明', async () => {
  await withEnv(
    [
      { version: 'v2.0.5', newVersion: 'v2.0.6', latestVersion: 'v2.5.2', testVersion: 'v2.6.0-beta.1', releaseNote: '### 默认说明\n- 修复问题' },
      { version: 'v2.0.6', newVersion: 'v2.0.6', latestVersion: 'v2.5.2', testVersion: 'v2.6.0-rc.1', releaseNote: '### 节点二说明' },
    ],
    {},
    async ({ panels, call, addServer }) => {
      panels[0].panel.state.releaseNotes = { 'v2.5.2': '### v2.5.2 更新说明\n- 跨次版本功能' };
      const s1 = await addServer('节点一', panels[0].url);
      const s2 = await addServer('节点二', panels[1].url);

      const p2CallsBefore = panels[1].panel.state.calls.length;
      const checkedOne = await call('POST', '/api/upgrade/check', { serverIds: [s1.id] });
      assert.equal(checkedOne.status, 200);
      assert.equal(checkedOne.json.data.length, 1);
      assert.equal(checkedOne.json.data[0].serverId, s1.id);
      assert.equal(checkedOne.json.data[0].upgrade.newVersion, 'v2.0.6');
      assert.equal(checkedOne.json.data[0].upgrade.latestVersion, 'v2.5.2');
      assert.equal(checkedOne.json.data[0].upgrade.testVersion, 'v2.6.0-beta.1');
      assert.equal(checkedOne.json.data[0].upgrade.releaseNote, '### 默认说明\n- 修复问题');
      assert.equal(panels[1].panel.state.calls.length, p2CallsBefore, '指定 serverIds 时不应检查未选中服务器');

      const servers = (await call('GET', '/api/servers')).json.data;
      const cached = servers.find((s) => s.id === s1.id);
      assert.equal(cached.status.upgrade.testVersion, 'v2.6.0-beta.1');
      assert.equal(cached.status.upgrade.releaseNote, '### 默认说明\n- 修复问题');

      const checkedAll = await call('POST', '/api/upgrade/check', {});
      assert.equal(checkedAll.status, 200);
      assert.equal(checkedAll.json.data.length, 2);
      assert.ok(panels[1].panel.state.calls.slice(p2CallsBefore).some((c) => c.key === 'GET /core/settings/upgrade'));

      const notes = await call('POST', '/api/upgrade/notes', { serverId: s1.id, version: '2.5.2' });
      assert.equal(notes.status, 200);
      assert.deepEqual(notes.json.data, { version: 'v2.5.2', releaseNote: '### v2.5.2 更新说明\n- 跨次版本功能' });

      assert.equal((await call('POST', '/api/upgrade/notes', { serverId: s1.id, version: 'bad' })).status, 400);
      assert.equal((await call('POST', '/api/upgrade/notes', { serverId: s1.id, version: '1.2.3;rm' })).status, 400);
    },
  );
});

test('确认后升级目标变化时拒绝提交，重试沿用原计划，已到目标版本则跳过', async () => {
  await withEnv([{ version: 'v2.0.5', newVersion: 'v2.0.7', upgradeDelayMs: 40 }], {},
    async ({ panels, call, waitJob, addServer }) => {
      const s = await addServer('升级节点', panels[0].url);
      const state = panels[0].panel.state;
      const plan = { serverIds: [s.id], expectedVersions: { [s.id]: 'v2.0.6' } };
      const post = (body) => call('POST', '/api/upgrade', body);
      assert.equal((await post({ ...plan, expectedVersions: {} })).status, 400);
      assert.equal((await post({ ...plan, channel: 'invalid' })).status, 400);
      const changed = await waitJob((await post(plan)).json.data.id);
      assert.equal(changed.status, 'failed');
      assert.match(changed.items[0].message, /目标已变化/);
      assert.deepEqual(changed.retry.payload.expectedVersions, plan.expectedVersions);
      const submissions = () => state.calls.filter((c) => c.key === 'POST /core/settings/upgrade');
      assert.equal(submissions().length, 0);
      state.newVersion = 'v2.0.6';
      const retry = await post({ ...changed.retry.payload, serverIds: [s.id] });
      assert.equal((await waitJob(retry.json.data.id)).status, 'success');
      assert.equal(state.version, 'v2.0.6');
      const repeat = await waitJob((await post(plan)).json.data.id);
      assert.match(repeat.items[0].message, /已是目标版本/);
      assert.equal(submissions().length, 1);
    });
});

test('批量容器操作合并同机目标、去重并拒绝无效条目', async () => {
  await withEnv([{}], {}, async ({ panels, call, addServer }) => {
    const s = await addServer('容器节点', panels[0].url);
    const state = panels[0].panel.state;
    const target = (names) => ({ serverId: s.id, names });
    for (const action of ['operate', 'upgrade']) {
      const post = (targets) => call('POST', '/api/containers/' + action, { operation: 'pause', image: 'test:1', targets });
      for (const invalid of [null, target([]), target('nginx'), target([' nginx']), target(['a'.repeat(256)])]) {
        assert.equal((await post([target(['nginx']), invalid])).status, 400);
      }
      const result = await post([target(['nginx', 'nginx']), target(['redis'])]);
      assert.equal(result.json.data.status, 'success');
      const calls = state.calls.filter((c) => c.key === 'POST /containers/' + action);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body.names, ['nginx', 'redis']);
    }
    const resumed = await call('POST', '/api/containers/operate', { targets: [target(['nginx'])], operation: 'unpause' });
    assert.equal(resumed.json.data.title, '恢复容器');
    assert.equal(state.containers[0].state, 'running');
  });
});

test('增强版批量升级：跨次版本自动升级与自定义目标版本', async () => {
  await withEnv(
    [
      { version: 'v2.0.6', newVersion: 'v2.0.6', latestVersion: 'v2.5.2', upgradeDelayMs: 40 },
      { version: 'v2.0.5', newVersion: 'v2.0.6', latestVersion: 'v2.5.2', upgradeDelayMs: 40 },
    ],
    {},
    async ({ panels, call, waitJob, addServer }) => {
      const s1 = await addServer('跨版本机', panels[0].url);
      const s2 = await addServer('指定版本机', panels[1].url);

      const autoJob = await call('POST', '/api/upgrade', { serverIds: [s1.id] });
      assert.equal(autoJob.status, 200);
      const autoDone = await waitJob(autoJob.json.data.id);
      assert.equal(autoDone.status, 'success');
      assert.match(autoDone.items[0].message, /升级成功：v2\.0\.6 → v2\.5\.2/);
      assert.equal(panels[0].panel.state.version, 'v2.5.2');

      const customJob = await call('POST', '/api/upgrade', { serverIds: [s2.id], targetVersion: '2.4.0' });
      assert.equal(customJob.status, 200);
      const customDone = await waitJob(customJob.json.data.id);
      assert.equal(customDone.status, 'success');
      assert.match(customDone.items[0].message, /升级成功：v2\.0\.5 → v2\.4\.0/);
      assert.equal(panels[1].panel.state.version, 'v2.4.0');

      assert.equal((await call('POST', '/api/upgrade', { serverIds: [s2.id], targetVersion: 'v1.2' })).status, 400);
    },
  );
});

test('增强版批量升级：滚动遇错停止跳过后续服务器并附带 retry 元数据', async () => {
  await withEnv(
    [
      { version: 'v2.0.5', newVersion: 'v2.0.6', upgradeDelayMs: 40 },
      { version: 'v2.0.5', newVersion: 'v2.0.6', upgradeDelayMs: 40 },
    ],
    {},
    async ({ panels, call, waitJob, addServer }) => {
      const s1 = await addServer('主节点', panels[0].url);
      const s2 = await addServer('备节点', panels[1].url);

      // 模拟第一台在升级执行时失败
      panels[0].panel.state.auth.enabled = false;
      const p2CallsBefore = panels[1].panel.state.calls.length;

      const posted = await call('POST', '/api/upgrade', {
        serverIds: [s1.id, s2.id],
        channel: 'auto',
        rolling: true,
        stopOnError: true,
      });
      assert.equal(posted.status, 200);
      assert.deepEqual(posted.json.data.retry, {
        endpoint: '/api/upgrade',
        payload: { channel: 'auto', targetVersion: '', rolling: true, stopOnError: true },
      });

      const done = await waitJob(posted.json.data.id);
      assert.equal(done.status, 'failed');
      assert.equal(done.items[0].status, 'failed');
      assert.equal(done.items[1].status, 'failed');
      assert.match(done.items[1].message, /前序服务器 主节点 升级失败，已按策略跳过/);
      assert.equal(panels[1].panel.state.version, 'v2.0.5');
      assert.equal(panels[1].panel.state.calls.slice(p2CallsBefore).filter((c) => c.key === 'POST /core/settings/upgrade').length, 0);
      assert.deepEqual(done.retry, {
        endpoint: '/api/upgrade',
        payload: { channel: 'auto', targetVersion: '', rolling: true, stopOnError: true },
      });
    },
  );
});

test('增强版批量升级：new 通道在当前分支已是最新时提示切换稳定版通道', async () => {
  await withEnv(
    [{ version: 'v2.0.6', newVersion: 'v2.0.6', latestVersion: 'v2.5.2' }],
    {},
    async ({ panels, call, waitJob, addServer }) => {
      const s1 = await addServer('分支最新机', panels[0].url);
      const posted = await call('POST', '/api/upgrade', { serverIds: [s1.id], channel: 'new' });
      assert.equal(posted.status, 200);
      const done = await waitJob(posted.json.data.id);
      assert.equal(done.status, 'success');
      assert.match(done.items[0].message, /当前分支已是最新 v2\.0\.6.*v2\.5\.2.*可切换最新稳定版通道升级/);
      assert.equal(panels[0].panel.state.version, 'v2.0.6');
    },
  );
});

test('POST /api/servers/import：批量导入、重复跳过、非法隔离与凭据脱敏', async () => {
  await withEnv([{}, {}, {}], {}, async ({ dir, panels, call, addServer }) => {
    await addServer('已存在节点', panels[0].url);

    assert.equal((await call('POST', '/api/servers/import', { items: [] })).status, 400);

    const secretA = 'import-secret-key-A';
    const secretB = 'import-secret-key-B';
    const secretBad = 'import-secret-key-BAD';
    const res = await call('POST', '/api/servers/import', {
      items: [
        { name: '新节点-A', url: `${panels[1].url}/entrance`, apiKey: API_KEY, group: '生产', note: '批量导入' },
        { name: '重复已存在', url: panels[0].url, apiKey: secretA },
        { name: '同批重复', url: panels[1].url, apiKey: secretB },
        { name: '', url: panels[2].url, apiKey: secretBad },
        { name: '非法协议', url: 'ftp://127.0.0.1:10086', apiKey: secretBad },
        { name: '新节点-B', url: panels[2].url, apiKey: API_KEY, skipTls: true },
      ],
    });
    assert.equal(res.status, 200);
    const { added, skipped, errors } = res.json.data;
    assert.equal(added.length, 2);
    assert.deepEqual(added.map((s) => s.name), ['新节点-A', '新节点-B']);
    assert.equal(added[0].url, panels[1].url);
    assert.equal(added[0].status.state, 'online');
    assert.equal(added[1].skipTls, true);

    assert.equal(skipped.length, 2);
    assert.deepEqual(skipped.map((s) => s.index), [1, 2]);
    assert.equal(errors.length, 2);
    assert.deepEqual(errors.map((e) => e.index), [3, 4]);

    const audit = await call('GET', '/api/audit');
    assert.equal(audit.status, 200);
    assert.ok(audit.json.data.some((a) => a.action === '批量导入服务器' && a.detail.includes('新增 2 台')));

    const disk = fs.readFileSync(path.join(dir, 'data.json'), 'utf8');
    for (const content of [res.text, audit.text, disk]) {
      for (const secret of [API_KEY, secretA, secretB, secretBad]) {
        assert.ok(!content.includes(secret), '响应、审计与落盘文件均不得包含明文 API Key');
      }
    }
  });
});

test('GET /api/servers/:id/containers/logs 与 requestText：容器/Compose 日志、参数校验与截断', async () => {
  await withEnv([{}], {}, async ({ panels, call, addServer }) => {
    const s1 = await addServer('日志机', panels[0].url);
    panels[0].panel.state.containerLogs = Array.from(
      { length: 15 },
      (_, i) => `2026-01-01T10:00:${String(i).padStart(2, '0')}.000000000Z [INFO] line-${String(i + 1).padStart(2, '0')}`,
    ).join('\n');

    const cLogs = await call('GET', `/api/servers/${s1.id}/containers/logs?type=container&name=nginx&tail=10&since=1h&timestamp=true`);
    assert.equal(cLogs.status, 200);
    assert.equal(cLogs.json.data.container, 'nginx');
    assert.equal(cLogs.json.data.type, 'container');
    assert.equal(cLogs.json.data.tail, 10);
    assert.equal(cLogs.json.data.since, '1h');
    const cLines = cLogs.json.data.logs.split('\n');
    assert.equal(cLines.length, 10);
    assert.match(cLines[0], /^2026-01-01T.*line-06$/);
    assert.match(cLines.at(-1), /line-15$/);
    assert.deepEqual(panels[0].panel.state.calls.at(-1).body, {
      container: 'nginx',
      containerType: 'container',
      since: '1h',
      tail: 10,
      timestamp: true,
    });

    const composePath = '/opt/1panel/docker/compose/app/docker-compose.yml';
    const compLogs = await call('GET', `/api/servers/${s1.id}/containers/logs?type=compose&name=${encodeURIComponent(composePath)}&tail=12&since=24h&timestamp=false`);
    assert.equal(compLogs.status, 200);
    assert.equal(compLogs.json.data.type, 'compose');
    const compLines = compLogs.json.data.logs.split('\n');
    assert.equal(compLines.length, 12);
    assert.equal(compLines[0], '[INFO] line-04');

    for (const badUrl of [
      `/api/servers/${s1.id}/containers/logs?type=container&name=bad%20name`,
      `/api/servers/${s1.id}/containers/logs?type=container&name=../etc`,
      `/api/servers/${s1.id}/containers/logs?type=compose&name=relative/path`,
      `/api/servers/${s1.id}/containers/logs?type=compose&name=/opt/../bad`,
      `/api/servers/${s1.id}/containers/logs?type=container&name=nginx&since=30m`,
      `/api/servers/${s1.id}/containers/logs?type=container&name=nginx&tail=9`,
      `/api/servers/${s1.id}/containers/logs?type=container&name=nginx&tail=2001`,
      `/api/servers/${s1.id}/containers/logs?type=container&name=nginx&tail=12.5`,
    ]) {
      assert.equal((await call('GET', badUrl)).status, 400, badUrl);
    }
  });

  // 直接测试 requestText 超过 maxBytes 的截断与错误响应
  const rawServer = http.createServer((req, res) => {
    if (req.url === '/api/v2/long') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('A'.repeat(200));
      return;
    }
    if (req.url === '/api/v2/auth-fail') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 401, message: 'API 接口密钥错误' }));
      return;
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('upstream error');
  });
  await new Promise((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
  try {
    const target = { url: `http://127.0.0.1:${rawServer.address().port}`, apiKey: API_KEY };
    const truncated = await requestText(target, 'POST', '/long', {}, { maxBytes: 64 });
    assert.equal(truncated, `${'A'.repeat(64)}\n…（日志过长，已截断）`);
    await assert.rejects(
      requestText(target, 'POST', '/auth-fail', {}),
      (err) => err instanceof PanelError && /API Key 不正确/.test(err.message),
    );
    await assert.rejects(
      requestText(target, 'POST', '/fail', {}),
      (err) => err instanceof PanelError && /HTTP 500/.test(err.message),
    );
  } finally {
    await new Promise((resolve) => { rawServer.close(resolve); rawServer.closeAllConnections(); });
  }
});

test('GET /api/images、POST /api/images/remove 与 POST /api/containers/prune', async () => {
  await withEnv([{}], {}, async ({ panels, call, waitJob, addServer }) => {
    const s1 = await addServer('镜像机', panels[0].url);
    panels[0].panel.state.images[0].extraInternalField = 'should-not-leak';

    const list = await call('GET', `/api/images?server=${s1.id}`);
    assert.equal(list.status, 200);
    assert.equal(list.json.data.length, 1);
    assert.equal(list.json.data[0].items.length, 2);
    assert.deepEqual(Object.keys(list.json.data[0].items[0]).sort(), ['createdAt', 'id', 'isUsed', 'size', 'tags']);

    const filtered = await call('GET', `/api/images?server=${s1.id}&name=alpine`);
    assert.deepEqual(filtered.json.data[0].items.map((x) => x.tags[0]), ['alpine:3.19']);

    assert.equal((await call('POST', '/api/images/remove', { targets: [] })).status, 400);
    assert.equal((await call('POST', '/api/images/remove', { targets: [{ serverId: s1.id, ids: [''] }] })).status, 400);

    // 未加 force 删除使用中镜像应失败
    const failRm = await call('POST', '/api/images/remove', {
      targets: [{ serverId: s1.id, ids: ['sha256:111111111111'] }],
      force: false,
    });
    assert.equal(failRm.status, 200);
    assert.equal(failRm.json.data.status, 'failed');
    assert.match(failRm.json.data.items[0].message, /正在被容器使用/);

    // 删除未使用镜像应等待异步任务完成并从 state.images 移除
    const okRm = await call('POST', '/api/images/remove', {
      targets: [{ serverId: s1.id, ids: ['sha256:222222222222'] }],
      force: false,
    });
    assert.equal(okRm.status, 200);
    assert.equal(okRm.json.data.status, 'success');
    assert.match(okRm.json.data.items[0].message, /已删除 1 个镜像/);
    assert.ok(!panels[0].panel.state.images.some((img) => img.id === 'sha256:222222222222'));

    // Docker 清理校验与执行
    assert.equal((await call('POST', '/api/containers/prune', { serverIds: [s1.id], pruneType: 'invalid' })).status, 400);

    panels[0].panel.state.images.push(
      { id: 'sha256:333333333333', tags: ['busybox:latest'], size: 4_000_000, isUsed: false, createdAt: '2026-01-03 00:00:00' },
      { id: 'sha256:444444444444', tags: ['<none>:<none>'], size: 2_000_000, isUsed: false, createdAt: '2026-01-04 00:00:00' },
    );

    const pruneUntagged = await call('POST', '/api/containers/prune', {
      serverIds: [s1.id],
      pruneType: 'image',
      withTagAll: false,
    });
    assert.equal(pruneUntagged.status, 200);
    assert.deepEqual(pruneUntagged.json.data.retry, {
      endpoint: '/api/containers/prune',
      payload: { pruneType: 'image', withTagAll: false },
    });
    assert.equal((await waitJob(pruneUntagged.json.data.id)).status, 'success');
    assert.ok(!panels[0].panel.state.images.some((img) => img.id === 'sha256:444444444444'));
    assert.ok(panels[0].panel.state.images.some((img) => img.id === 'sha256:333333333333'));

    const pruneAllUnused = await call('POST', '/api/containers/prune', {
      serverIds: [s1.id],
      pruneType: 'image',
      withTagAll: true,
    });
    assert.deepEqual(pruneAllUnused.json.data.retry, {
      endpoint: '/api/containers/prune',
      payload: { pruneType: 'image', withTagAll: true },
    });
    assert.equal((await waitJob(pruneAllUnused.json.data.id)).status, 'success');
    assert.ok(!panels[0].panel.state.images.some((img) => img.id === 'sha256:333333333333'));
    assert.ok(panels[0].panel.state.images.some((img) => img.id === 'sha256:111111111111'));

    for (const pruneType of ['container', 'buildcache', 'network', 'volume']) {
      const r = await call('POST', '/api/containers/prune', { serverIds: [s1.id], pruneType });
      assert.equal(r.status, 200);
      assert.equal(r.json.data.retry.payload.pruneType, pruneType);
      assert.equal((await waitJob(r.json.data.id)).status, 'success');
    }
  });
});

test('GET /api/ssl 与 POST /api/ssl/renew：严格脱敏、剩余天数与逐台隔离续签', async () => {
  await withEnv([{}, {}], {}, async ({ panels, call, waitJob, addServer }) => {
    panels[0].panel.state.ssls[0].acmeAccount = { id: 1, key: 'MOCK-ACME-SECRET' };
    panels[0].panel.state.ssls[0].dnsAccount = { secret: 'MOCK-DNS-SECRET' };
    panels[0].panel.state.ssls.push({
      id: 3,
      primaryDomain: 'nodate.example.com',
      domains: '',
      provider: 'selfSigned',
      status: 'init',
      autoRenew: false,
      startDate: '',
      expireDate: '0001-01-01T00:00:00Z',
      message: '',
      description: '未签发',
      organization: '',
      privateKey: 'MOCK-PRIVATE-KEY-DO-NOT-LEAK',
      pem: 'MOCK-PEM-DO-NOT-LEAK',
    });
    panels[1].panel.state.ssls = [
      {
        ...panels[1].panel.state.ssls[0],
        id: 1,
        primaryDomain: 'renew2.example.com',
        domains: '',
      },
    ];

    const s1 = await addServer('证书节点一', panels[0].url);
    const s2 = await addServer('证书节点二', panels[1].url);

    const sslRes = await call('GET', `/api/ssl?server=${s1.id}`);
    assert.equal(sslRes.status, 200);
    for (const forbidden of [
      'privateKey',
      'pem',
      'acmeAccount',
      'dnsAccount',
      'MOCK-PRIVATE-KEY-DO-NOT-LEAK',
      'MOCK-PEM-DO-NOT-LEAK',
      'MOCK-ACME-SECRET',
      'MOCK-DNS-SECRET',
    ]) {
      assert.ok(!sslRes.text.includes(forbidden), `SSL 响应绝对不得包含 ${forbidden}`);
    }

    const items = sslRes.json.data[0].items;
    assert.equal(items.length, 3);
    const soon = items.find((x) => x.primaryDomain === 'soon.example.com');
    const okCert = items.find((x) => x.primaryDomain === 'ok.example.com');
    const noDate = items.find((x) => x.primaryDomain === 'nodate.example.com');
    assert.ok(soon.daysLeft >= 6 && soon.daysLeft <= 8);
    assert.ok(okCert.daysLeft >= 74 && okCert.daysLeft <= 76);
    assert.equal(noDate.daysLeft, null);

    const domainFiltered = await call('GET', `/api/ssl?server=${s1.id}&domain=soon`);
    assert.deepEqual(domainFiltered.json.data[0].items.map((x) => x.primaryDomain), ['soon.example.com']);

    assert.equal((await call('POST', '/api/ssl/renew', { targets: [] })).status, 400);
    assert.equal((await call('POST', '/api/ssl/renew', { targets: [{ serverId: s1.id, sslId: 0 }] })).status, 400);

    // 模拟 s1 证书 1 续签失败，证书 2 与 s2 证书 1 成功，验证隔离报告
    panels[0].panel.state.ssls[0].obtainError = 'DNS 验证失败';
    const partial = await call('POST', '/api/ssl/renew', {
      targets: [
        { serverId: s1.id, sslId: 1, domain: 'soon.example.com' },
        { serverId: s1.id, sslId: 2, domain: 'ok.example.com' },
        { serverId: s2.id, sslId: 1, domain: 'renew2.example.com' },
      ],
    });
    assert.equal(partial.status, 200);
    const partialDone = await waitJob(partial.json.data.id);
    assert.equal(partialDone.status, 'failed');
    assert.equal(partialDone.items[0].status, 'failed');
    assert.match(partialDone.items[0].message, /续签部分失败：成功 1，失败 1.*soon\.example\.com（DNS 验证失败）/);
    assert.equal(partialDone.items[1].status, 'success');
    assert.match(partialDone.items[1].message, /已续签 1 个证书：renew2\.example\.com/);

    // 修复错误后单独续签即将过期证书，验证剩余天数更新到约 90 天
    delete panels[0].panel.state.ssls[0].obtainError;
    const renewed = await call('POST', '/api/ssl/renew', {
      targets: [{ serverId: s1.id, sslId: 1, domain: 'soon.example.com' }],
    });
    assert.equal(renewed.status, 200);
    const renewDone = await waitJob(renewed.json.data.id);
    assert.equal(renewDone.status, 'success');
    assert.match(renewDone.items[0].message, /已续签 1 个证书：soon\.example\.com/);

    const after = await call('GET', `/api/ssl?server=${s1.id}&domain=soon`);
    assert.ok(after.json.data[0].items[0].daysLeft >= 88);
  });
});
