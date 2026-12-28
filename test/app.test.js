import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { createApp, buildContainerSpec } from '../server/app.js';
import { sign, request, diagnoseAuth, clockSkew, describeNonJson } from '../server/panel.js';
import { createStore } from '../server/store.js';
import { createMockPanel } from './mock-panel.js';

const API_KEY = 'test-api-key-not-real';
const PASSWORD = 'test-password';
let dataDir, app, base, panel, panelUrl, cookie;

function makeApp(extra = {}) {
  const cfg = { ...loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, POLL_INTERVAL: '0' }), upgradePollMs: 50, upgradeTimeoutMs: 5000, commandPollMs: 5, ntpRetryDelayMs: 5, ...extra };
  return createApp(cfg, () => {});
}

async function call(method, url, body, { auth = true, headers = {}, origin = base } = {}) {
  const res = await fetch(origin + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'opf', ...(auth ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json(), res };
}

async function waitJob(id) {
  for (let i = 0; i < 100; i++) {
    const { json } = await call('GET', `/api/jobs/${id}`);
    if (json.data.status !== 'running') return json.data;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('job timeout');
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opf-test-'));
  panel = createMockPanel({ apiKey: API_KEY });
  panelUrl = await panel.listen();
  app = makeApp();
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
});

after(async () => {
  await app.close();
  await panel.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('sign 与官方算法一致：md5("1panel"+key+timestamp)', () => {
  // 期望值由 printf '1panelabc1700000000' | md5sum 独立算出
  assert.equal(sign('abc', '1700000000'), '5e3f595789bd0e3d08669ea5e1f97219');
  assert.notEqual(sign('abc', '1700000000'), sign('abc', '1700000001'));
});

test('401 诊断：识别中 / 繁 / 英文案与键名，"API" 中的 "IP" 不会误判为白名单', () => {
  const cases = [
    ['Invalid API key', /API Key 不正确/],
    ['API 接口密钥错误', /API Key 不正确/],
    ['API 金鑰錯誤', /API Key 不正确/],
    ['ErrApiConfigKeyInvalid', /API Key 不正确/],
    ['API 接口时间戳错误', /时间戳无效/],
    ['Invalid API timestamp', /时间戳无效/],
    ['调用 API 接口 IP 不在白名单', /白名单内/],
    ['The API request IP is not on the whitelist', /白名单内/],
    ['API 接口禁止访问', /API Key 不正确，或面板未开启 API 接口/],
    ['API access disabled', /未开启 API 接口/],
    ['此接口禁止使用 API 接口调用', /不允许通过 API 调用/],
    ['API Key 已到期，请在面板的 API Key 管理中调整有效期或更换密钥。', /已过期/],
  ];
  for (const [msg, re] of cases) {
    const out = diagnoseAuth(msg);
    assert.match(out, re, msg);
    if (!/白名单/.test(msg) && !/whitelist/.test(msg)) assert.doesNotMatch(out, /白名单内/, msg);
  }
  // 未知文案：保留原文并给出排查清单
  assert.match(diagnoseAuth('ErrNotLogin'), /ErrNotLogin.*请确认面板已开启 API 接口/);
  // 识别成功时附带面板原文，便于排查
  assert.match(diagnoseAuth('API 接口禁止访问'), /（面板返回：API 接口禁止访问）$/);
  // 时间差：超过 60 秒才提示
  assert.match(diagnoseAuth('API 接口时间戳错误', 300), /本机时间比面板快约 300 秒/);
  assert.match(diagnoseAuth('API 接口时间戳错误', -90), /慢约 90 秒/);
  assert.doesNotMatch(diagnoseAuth('API 接口时间戳错误', 30), /约 \d+ 秒/);
  assert.equal(clockSkew('Thu, 01 Jan 2026 00:00:00 GMT', Date.parse('2026-01-01T00:05:00Z')), 300);
  assert.equal(clockSkew(undefined), null);
  assert.match(describeNonJson(401, 'text/html', ''), /安全入口路径/);
  assert.match(describeNonJson(200, '', '<!DOCTYPE html><html>'), /反向代理/);
  assert.match(describeNonJson(502, 'text/plain', 'bad gateway'), /非 JSON/);
});

test('401 诊断：对模拟面板逐项触发鉴权失败', async () => {
  const mock = createMockPanel({ apiKey: API_KEY });
  const url = await mock.listen();
  const fails = async (apiKey) => {
    try {
      await request({ url, apiKey }, 'POST', '/core/settings/search', {});
    } catch (e) {
      return e.message;
    }
    throw new Error('预期失败');
  };
  try {
    assert.match(await fails('wrong'), /API Key 不正确/);
    mock.state.auth.ipAllowed = false;
    assert.match(await fails(API_KEY), /出口 IP 不在面板的 API 白名单内/);
    mock.state.auth.enabled = false;
    assert.match(await fails(API_KEY), /未开启 API 接口/);
    Object.assign(mock.state.auth, { enabled: true, ipAllowed: true, clockOffsetSec: -600 });
    assert.match(await fails(API_KEY), /时间戳无效.*本机时间比面板快约 (59\d|60\d) 秒/);
    Object.assign(mock.state.auth, { clockOffsetSec: 0, html: true });
    assert.match(await fails(API_KEY), /返回了网页/);
    mock.state.auth.html = false;
    assert.equal((await request({ url, apiKey: API_KEY }, 'POST', '/core/settings/search', {})).systemVersion, 'v2.0.5');
  } finally {
    await mock.close();
  }
});

test('store 加解密往返，且密文不含明文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opf-store-'));
  const store = createStore({ dataDir: dir, secretKey: '' });
  const enc = store.encrypt('s3cret-value');
  assert.ok(!enc.includes('s3cret-value'));
  assert.equal(store.decrypt(enc), 's3cret-value');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧模板与命令审计自动迁移，重启后可读取模板且文件不含模拟凭据', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opf-migrate-'));
  const file = path.join(dir, 'data.json');
  const marker = 'mock-template-secret';
  const template = { id: 'old', name: '旧模板', script: `echo ${marker}`, params: [{ key: 'token', default: marker }] };
  const legacy = { servers: [], templates: [template], audit: [{ action: `执行命令：echo ${marker}`, detail: `测试机；脚本：echo ${marker}` }] };
  try {
    fs.writeFileSync(file, JSON.stringify(legacy));
    const cfg = { dataDir: dir, secretKey: '' };
    const store = createStore(cfg);
    const updated = store.updateTemplate('old', { script: `printf %s ${marker}` });
    const reopened = createStore(cfg);
    assert.deepEqual(reopened.listTemplates(), [updated]);
    assert.deepEqual(reopened.listAudit(), [{ action: '执行命令', detail: '测试机' }]);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(marker));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('未登录访问受保护接口返回 401', async () => {
  const r = await call('GET', '/api/servers', undefined, { auth: false });
  assert.equal(r.status, 401);
});

test('登录：错误密码 401，正确密码下发 HttpOnly Cookie', async () => {
  const bad = await call('POST', '/api/login', { username: 'admin', password: 'wrong' }, { auth: false });
  assert.equal(bad.status, 401);
  const good = await call('POST', '/api/login', { username: 'admin', password: PASSWORD }, { auth: false });
  assert.equal(good.status, 200);
  const set = good.res.headers.get('set-cookie');
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  cookie = set.split(';')[0];
  const me = await call('GET', '/api/me');
  assert.equal(me.json.data.user, 'admin');
});

test('缺少自定义请求头的写请求被拒绝（CSRF 防护）', async () => {
  const r = await call('POST', '/api/refresh', {}, { headers: { 'X-Requested-With': '' } });
  assert.equal(r.status, 403);
});

test('添加服务器：校验输入，成功后在线，响应与落盘都不含明文 API Key', async () => {
  assert.equal((await call('POST', '/api/servers', { name: '', url: panelUrl, apiKey: API_KEY })).status, 400);
  assert.equal((await call('POST', '/api/servers', { name: 'a', url: 'ftp://x', apiKey: API_KEY })).status, 400);
  assert.equal((await call('POST', '/api/servers', { name: 'a', url: panelUrl })).status, 400);

  const r = await call('POST', '/api/servers', { name: '测试机', url: panelUrl + '/some/entrance', apiKey: API_KEY, group: '生产' });
  assert.equal(r.status, 200);
  const s = r.json.data;
  assert.equal(s.url, panelUrl, '地址应归一化为 origin');
  assert.equal(s.status.state, 'online');
  assert.equal(s.status.version, 'v2.0.5');
  assert.equal(s.status.hostname, 'mock-host');
  assert.equal(s.status.mem.percent, 25);
  assert.deepEqual(s.status.containers, { running: 1, total: 2, exited: 1 });
  assert.equal(s.status.upgrade.newVersion, 'v2.0.6');
  assert.ok(!JSON.stringify(r.json).includes(API_KEY));
  assert.ok(!fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8').includes(API_KEY));
});

test('API Key 错误的服务器显示离线并给出可读原因', async () => {
  const r = await call('POST', '/api/servers', { name: '坏密钥', url: panelUrl, apiKey: 'wrong-key' });
  assert.equal(r.json.data.status.state, 'offline');
  assert.match(r.json.data.status.error, /API Key 不正确/);
  assert.equal((await call('DELETE', `/api/servers/${r.json.data.id}`)).status, 200);
});

test('连接不上的服务器显示离线', async () => {
  const r = await call('POST', '/api/servers', { name: '不可达', url: 'http://127.0.0.1:1', apiKey: 'x' });
  assert.equal(r.json.data.status.state, 'offline');
  assert.ok(r.json.data.status.error);
  await call('DELETE', `/api/servers/${r.json.data.id}`);
});

test('编辑服务器时 API Key 留空则保留原值', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  const r = await call('PUT', `/api/servers/${s.id}`, { name: '测试机-改', url: panelUrl, apiKey: '', group: '生产' });
  assert.equal(r.json.data.name, '测试机-改');
  assert.equal(r.json.data.status.state, 'online');
});

test('容器：列表、筛选、启停、升级镜像、创建、删除', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  let list = (await call('GET', '/api/containers?server=all')).json.data;
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].items.map((c) => c.name), ['nginx', 'redis']);

  list = (await call('GET', `/api/containers?server=${s.id}&state=running`)).json.data;
  assert.deepEqual(list[0].items.map((c) => c.name), ['nginx']);

  let job = (await call('POST', '/api/containers/operate', { operation: 'stop', targets: [{ serverId: s.id, names: ['nginx'] }] })).json.data;
  assert.equal(job.status, 'success');
  assert.equal(panel.state.containers.find((c) => c.name === 'nginx').state, 'exited');

  assert.equal((await call('POST', '/api/containers/operate', { operation: 'rm -rf', targets: [{ serverId: s.id, names: ['nginx'] }] })).status, 400);

  job = (await call('POST', '/api/containers/operate', { operation: 'start', targets: [{ serverId: s.id, names: ['nope'] }] })).json.data;
  assert.equal(job.status, 'failed');
  assert.match(job.items[0].message, /not found/);

  job = (await call('POST', '/api/containers/upgrade', { image: 'nginx:1.28', forcePull: true, targets: [{ serverId: s.id, names: ['nginx'] }] })).json.data;
  assert.equal(job.status, 'success');
  assert.equal(panel.state.containers.find((c) => c.name === 'nginx').imageName, 'nginx:1.28');

  job = (await call('POST', '/api/containers/create', {
    serverIds: [s.id],
    spec: { name: 'web', image: 'caddy:2', ports: '8080:80\n127.0.0.1:5353:53/udp', volumes: '/opt/web:/data:ro\nvol1:/cache', env: 'TZ=Asia/Shanghai', restartPolicy: 'always' },
  })).json.data;
  assert.equal(job.status, 'success');
  const created = panel.state.calls.findLast((c) => c.key === 'POST /containers').body;
  assert.ok(created.taskID);
  assert.deepEqual(created.exposedPorts[1], { hostIP: '127.0.0.1', hostPort: '5353', containerPort: '53', protocol: 'udp' });
  assert.deepEqual(created.volumes.map((v) => [v.type, v.mode]), [['bind', 'ro'], ['volume', 'rw']]);
  assert.equal(created.restartPolicy, 'always');

  job = (await call('POST', '/api/containers/operate', { operation: 'remove', targets: [{ serverId: s.id, names: ['web'] }] })).json.data;
  assert.equal(job.status, 'success');
  assert.ok(!panel.state.containers.some((c) => c.name === 'web'));
});

test('编辑独立容器使用原配置合并变更，等待重建结果并保护变量值', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  const url = `/api/servers/${server.id}/container-settings`;
  const read = (name) => call('GET', `${url}?name=${name}`);
  const update = async (containerId, patch) => {
    const posted = await call('POST', url, { name: 'nginx', containerId, patch });
    assert.equal(posted.status, 200);
    return (await waitJob(posted.json.data.id)).items[0];
  };
  assert.equal((await read('redis')).status, 409);
  const current = await read('nginx');
  assert.equal(current.status, 200);
  assert.deepEqual(current.json.data.env, ['APP_MODE=demo']);
  const { containerId } = current.json.data;
  const marker = 'fixture-secret-not-real';
  const env = [`FLAG= ${marker}=\n尾部 `, 'EMPTY='];
  const result = await update(containerId, { env, nanoCPUs: 1.25, memory: 256, restartPolicy: 'always' });
  assert.match(result.message, /已更新/);
  const sent = panel.state.calls.findLast((c) => c.key === 'POST /containers/update').body;
  assert.deepEqual(sent.env, env);
  assert.deepEqual(sent.exposedPorts, [{ hostIP: '0.0.0.0', hostPort: '80', containerPort: '80', protocol: 'tcp' }]);
  assert.deepEqual(sent.labels, ['example=keep']);
  assert.deepEqual(sent.dns, ['192.0.2.53']);
  assert.equal(sent.image, current.json.data.image);
  assert.equal(sent.restartPolicy, 'always');
  assert.equal(sent.nanoCPUs, 1.25);
  assert.equal(sent.memory, 256);
  const latest = (await read('nginx')).json.data;
  assert.notEqual(latest.containerId, containerId);
  const stale = await update(containerId, { env: [] });
  assert.match(stale.message, /已被替换/);
  panel.state.containerUpdateError = `upstream mentions ${marker}`;
  try {
    const failed = await update(latest.containerId, { env: [] });
    assert.equal(failed.status, 'failed');
    assert.match(failed.message, /面板任务失败/);
    assert.doesNotMatch(failed.message, new RegExp(marker));
  } finally {
    delete panel.state.containerUpdateError;
  }
  assert.doesNotMatch(JSON.stringify((await call('GET', '/api/audit')).json.data), new RegExp(marker));
  assert.doesNotMatch(JSON.stringify((await call('GET', '/api/containers')).json.data), new RegExp(marker));
});

test('buildContainerSpec 拒绝格式错误的输入', () => {
  assert.throws(() => buildContainerSpec({ name: 'bad name', image: 'a' }), /容器名称/);
  assert.throws(() => buildContainerSpec({ name: 'a', image: '' }), /镜像/);
  assert.throws(() => buildContainerSpec({ name: 'a', image: 'b', ports: '80' }), /端口映射/);
  assert.throws(() => buildContainerSpec({ name: 'a', image: 'b', volumes: 'nocolon' }), /挂载/);
  assert.throws(() => buildContainerSpec({ name: 'a', image: 'b', env: 'NOEQ' }), /环境变量/);
});

test('Compose：部署、列表、操作', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  assert.equal((await call('POST', '/api/composes/create', { serverIds: [s.id], name: 'Bad Name', file: 'services: {}' })).status, 400);
  assert.equal((await call('POST', '/api/composes/create', { serverIds: [], name: 'stack', file: 'services: {}' })).status, 400);
  let job = (await call('POST', '/api/composes/create', { serverIds: [s.id], name: 'stack', file: 'services:\n  a:\n    image: nginx' })).json.data;
  assert.equal(job.status, 'success');
  const list = (await call('GET', '/api/composes?server=all')).json.data;
  assert.equal(list[0].items[0].name, 'stack');
  job = (await call('POST', '/api/composes/operate', { serverId: s.id, name: 'stack', path: list[0].items[0].path, operation: 'restart' })).json.data;
  assert.equal(job.status, 'success');
  assert.equal((await call('POST', '/api/composes/operate', { serverId: s.id, name: 'stack', operation: 'delete' })).status, 400);
});

test('批量拉取镜像', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  const job = (await call('POST', '/api/images/pull', { serverIds: [s.id], image: 'redis:7' })).json.data;
  assert.equal(job.status, 'success');
  assert.deepEqual(panel.state.calls.findLast((c) => c.key === 'POST /containers/image/pull').body.imageName, ['redis:7']);
});

test('批量升级：提交后轮询到新版本才算成功，再次升级提示已是最新', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  let job = (await call('POST', '/api/upgrade', { serverIds: [s.id] })).json.data;
  assert.equal(job.status, 'running');
  job = await waitJob(job.id);
  assert.equal(job.status, 'success');
  assert.match(job.items[0].message, /升级成功：v2\.0\.5 → v2\.0\.6/);
  assert.equal(panel.state.version, 'v2.0.6');

  job = await waitJob((await call('POST', '/api/upgrade', { serverIds: [s.id] })).json.data.id);
  assert.match(job.items[0].message, /已是最新版本/);
});

test('升级超时判定为失败', async () => {
  const slow = createMockPanel({ apiKey: API_KEY, upgradeDelayMs: 60_000 });
  const url = await slow.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opf-slow-'));
  const cfg = { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: PASSWORD, POLL_INTERVAL: '0' }), upgradePollMs: 30, upgradeTimeoutMs: 200 };
  const app2 = createApp(cfg, () => {});
  const origin = `http://127.0.0.1:${await app2.listen(0, '127.0.0.1')}`;
  const login = await call('POST', '/api/login', { username: 'admin', password: PASSWORD }, { auth: false, origin });
  const headers = { Cookie: login.res.headers.get('set-cookie').split(';')[0] };
  const s = (await call('POST', '/api/servers', { name: 'slow', url, apiKey: API_KEY }, { auth: false, headers, origin })).json.data;
  const job = (await call('POST', '/api/upgrade', { serverIds: [s.id] }, { auth: false, headers, origin })).json.data;
  let final;
  for (let i = 0; i < 100; i++) {
    final = (await call('GET', `/api/jobs/${job.id}`, undefined, { auth: false, headers, origin })).json.data;
    if (final.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(final.status, 'failed');
  assert.match(final.items[0].message, /超时/);
  await app2.close();
  await slow.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('文件删除要求规范路径、拒绝符号链接，并校验远端文件类型', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  panel.state.files = [
    { path: '/sandbox', name: 'sandbox', isDir: true, isSymlink: false },
    { path: '/sandbox/link', name: 'link', isDir: true, isSymlink: true },
    { path: '/sandbox/file ', name: 'file ', isDir: false, isSymlink: false },
  ];
  const url = `/api/servers/${s.id}/files/delete`;
  const before = panel.state.calls.length;
  for (const invalidPath of ['/', '/sandbox', '/sandbox/.', '/sandbox/other/../file ']) {
    assert.equal((await call('POST', url, { path: invalidPath })).status, 400);
  }
  assert.equal(panel.state.calls.length, before);
  for (const body of [{ path: '/sandbox/link/file' }, { path: '/sandbox/link', isDir: true }, { path: '/sandbox/file ', isDir: true }]) {
    assert.equal((await call('POST', url, body)).status, 409);
  }
  assert.equal(panel.state.calls.slice(before).filter((c) => c.key === 'POST /files/del').length, 0);
  assert.equal((await call('POST', url, { path: '/sandbox/file ' })).status, 200);
  assert.deepEqual(panel.state.calls.at(-1).body, { path: '/sandbox/file ', isDir: false, forceDelete: false });
});

test('模拟面板联调：文件创建、保存、读取、重命名、列出及删除', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  panel.state.files = [{ path: '/sandbox', name: 'sandbox', isDir: true, isSymlink: false }];
  const files = `/api/servers/${server.id}/files`;
  const folder = '/sandbox/demo';
  const original = `${folder}/original.txt`;
  const renamed = `${folder}/renamed.txt`;
  const content = '模拟面板联调\n';
  assert.equal((await call('POST', `${files}/create`, { path: folder, isDir: true })).status, 200);
  assert.equal((await call('POST', `${files}/create`, { path: original })).status, 200);
  assert.equal((await call('POST', `${files}/save`, { path: original, content })).status, 200);
  assert.equal((await call('POST', `${files}/rename`, { oldName: original, newName: renamed })).status, 200);
  const detail = await call('GET', `${files}/content?path=${encodeURIComponent(renamed)}`);
  const { revision, ...file } = detail.json.data;
  assert.deepEqual(file, { path: renamed, content, size: Buffer.byteLength(content) });
  assert.match(revision, /^[a-f0-9]{64}$/);
  const list = await call('GET', `${files}?path=${encodeURIComponent(folder)}`);
  assert.equal(list.json.data.total, 1);
  assert.deepEqual(list.json.data.items.map(({ path }) => path), [renamed]);
  assert.equal((await call('POST', `${files}/delete`, { path: renamed })).status, 200);
  assert.equal((await call('POST', `${files}/delete`, { path: folder, isDir: true })).status, 200);
});

test('文件管理分页：保留总数与翻页信息，拒绝无效页码', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  panel.state.files = Array.from({ length: 101 }, (_, index) => ({
    name: `entry-${index}`, path: `/files/entry-${index}`, isDir: false, isSymlink: false,
  }));
  const url = `/api/servers/${server.id}/files?path=%2Ffiles`;
  const first = (await call('GET', url)).json.data;
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 100);
  assert.equal(first.total, 101);
  assert.equal(first.items.length, 100);
  const second = (await call('GET', `${url}&page=2`)).json.data;
  assert.equal(second.page, 2);
  assert.deepEqual(second.items.map((item) => item.name), ['entry-100']);
  assert.equal((await call('GET', `${url}&page=0`)).status, 400);
  assert.equal((await call('GET', `${url}&page=1.25`)).status, 400);
});

test('文件管理上传、下载、名称筛选和收藏保留原生格式', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  const files = `/api/servers/${server.id}/files`;
  panel.state.files = [
    { path: '/sandbox', name: 'sandbox', isDir: true, isSymlink: false },
    { path: '/sandbox/.hidden', name: '.hidden', isDir: false, isSymlink: false, content: 'hidden' },
  ];
  panel.state.favorites = [];
  const name = '联调.bin';
  const bytes = Buffer.from([0, 255, 13, 10, 65]);
  const upload = `${base}${files}/upload?${new URLSearchParams({ path: '/sandbox', name })}`;
  const send = (url, body = bytes) => fetch(url, { method: 'POST', headers: { Cookie: cookie, 'X-Requested-With': 'opf' }, body });
  assert.equal((await send(upload)).status, 200);
  assert.equal((await send(upload)).status, 409);
  assert.equal((await send(upload.replace(encodeURIComponent(name), 'invalid%0D%0A.bin'))).status, 400);
  assert.equal((await send(upload.replace(encodeURIComponent(name), 'empty.txt'), Buffer.alloc(0))).status, 200);
  const listUrl = `${files}?path=%2Fsandbox&showHidden=false&q=${encodeURIComponent('联调')}`;
  assert.deepEqual((await call('GET', listUrl)).json.data.items.map((item) => item.name), [name]);
  assert.equal((await call('GET', `${files}?path=%2Fsandbox&showHidden=false`)).json.data.total, 2);
  const download = await fetch(`${base}${files}/download?path=${encodeURIComponent(`/sandbox/${name}`)}`, { headers: { Cookie: cookie } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment;.*filename\*=UTF-8''%E8%81%94/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal((await fetch(`${base}${files}/download?path=%2Fsandbox%2Fempty.txt`)).status, 401);

  assert.equal((await call('POST', `${files}/favorites`, { path: '/sandbox' })).status, 200);
  assert.equal((await call('POST', `${files}/favorites`, { path: '/sandbox/empty.txt' })).status, 409);
  const favorites = (await call('GET', `${files}/favorites`)).json.data;
  assert.deepEqual(favorites, [{ id: panel.state.favorites[0].id, path: '/sandbox', name: 'sandbox' }]);
  assert.equal((await call('DELETE', `${files}/favorites/${favorites[0].id}`)).status, 200);
  assert.deepEqual((await call('GET', `${files}/favorites`)).json.data, []);
});

test('异步文件操作在任务完成后报告成功，校验移动、权限和归档目标', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  const files = `/api/servers/${server.id}/files`;
  panel.state.files = [
    { path: '/sandbox', name: 'sandbox', isDir: true, isSymlink: false },
    { path: '/sandbox/source.txt', name: 'source.txt', isDir: false, isSymlink: false, content: 'example' },
    { path: '/sandbox/next', name: 'next', isDir: true, isSymlink: false },
  ];
  const source = '/sandbox/source.txt';
  const next = '/sandbox/next';
  assert.equal((await call('POST', `${files}/mode`, { path: source, mode: '788' })).status, 400);
  assert.equal((await call('POST', `${files}/mode`, { path: source, mode: '0640' })).status, 200);
  assert.equal((await call('POST', `${files}/owner`, { path: source, user: 'testuser', group: 'testgroup' })).status, 200);
  assert.deepEqual(panel.state.files.slice(1, 2).map(({ mode, user, group }) => [mode, user, group]), [['640', 'testuser', 'testgroup']]);
  const submit = async (operation, body, expected = 'success') => {
    const r = await call('POST', `${files}/${operation}`, body);
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'running');
    const job = await waitJob(r.json.data.id);
    assert.equal(job.status, expected);
    return job;
  };
  await submit('transfer', { path: source, destination: next, operation: 'copy' });
  assert.ok(panel.state.files.some(({ path }) => path === `${next}/source.txt`));
  const conflict = await submit('transfer', { path: source, destination: next, operation: 'move' }, 'failed');
  assert.match(conflict.items[0].message, /同名/);
  await submit('compress', { path: source, destination: next, name: 'source.zip', format: 'zip' });
  const archive = `${next}/source.zip`;
  await submit('decompress', { path: archive, destination: `${next}/extracted`, format: 'zip' });
  const rejected = await submit('decompress', { path: archive, destination: next, format: 'zip' }, 'failed');
  assert.match(rejected.items[0].message, /必须为空/);
  assert.ok(panel.state.files.some(({ path }) => path === `${next}/extracted/展开.txt`));
});

test('文件保存核对远端内容，拒绝旧版本、符号链接和无效标识', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  const prefix = `/api/servers/${s.id}/files`;
  const path = '/test.txt';
  const entry = { path, name: 'test.txt', content: '原文\r\n', isDir: false, isSymlink: false };
  panel.state.files = [entry];
  const { revision } = (await call('GET', `${prefix}/content?path=/test.txt`)).json.data;
  const save = (content, version = revision) => call('POST', `${prefix}/save`, { path, content, revision: version });
  assert.equal((await save('第一次修改')).status, 200);
  const before = panel.state.calls.length;
  assert.equal((await save('旧窗口修改')).status, 409);
  assert.equal((await save('错误标识', '')).status, 400);
  entry.isSymlink = true;
  assert.equal((await call('POST', `${prefix}/save`, { path, content: '链接' })).status, 409);
  assert.equal(entry.content, '第一次修改');
  assert.ok(!panel.state.calls.slice(before).some((c) => c.key === 'POST /files/save'));
  entry.isSymlink = false;
  const latest = (await call('GET', `${prefix}/content?path=/test.txt`)).json.data;
  const results = await Promise.all([save('窗口一', latest.revision), save('窗口二', latest.revision)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(panel.state.calls.slice(before).filter((c) => c.key === 'POST /files/save').length, 1);
});

test('模拟面板联调：定时任务列表、暂停、执行、日志与删除', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  const prefix = `/api/servers/${server.id}`;
  panel.state.cronjobs = [{ id: 42, name: '模拟巡检', status: 'Enable', type: 'shell', script: 'echo check', secret: 'dummy' }];
  panel.state.command = { statuses: ['Success'] };
  const list = await call('GET', `${prefix}/cronjobs`);
  assert.equal(list.json.data[0].name, '模拟巡检');
  assert.ok(!Object.hasOwn(list.json.data[0], 'secret'));
  const cron = `${prefix}/cronjobs/42`;
  for (const enable of [undefined, 'false', 0, null]) {
    assert.equal((await call('POST', `${cron}/status`, { enable })).status, 400);
  }
  assert.equal((await call('POST', `${cron}/delete`, { cleanData: 'false' })).status, 400);
  assert.equal(panel.state.cronjobs[0].status, 'Enable');
  assert.equal((await call('POST', `${cron}/status`, { enable: false })).status, 200);
  assert.equal(panel.state.cronjobs[0].status, 'Disable');
  assert.equal((await call('POST', `${cron}/run`)).status, 200);
  const records = await call('GET', `${cron}/records`);
  assert.equal(records.json.data[0].status, 'Success');
  panel.state.cronjobs[0].records = Array.from({ length: 21 }, (_, i) => ({ id: 21 - i, status: 'Success', secret: 'dummy' }));
  const first = (await call('GET', `${cron}/records?page=1`)).json.data;
  assert.equal(first.items.length, 20);
  assert.equal(first.hasNext, true);
  const second = (await call('GET', `${cron}/records?page=2`)).json.data;
  assert.equal(second.hasNext, false);
  assert.deepEqual(second.items.map((item) => item.id), [1]);
  assert.ok(!Object.hasOwn(second.items[0], 'secret'));
  assert.equal((await call('GET', `${cron}/records?page=-1`)).status, 400);
  assert.equal((await call('GET', `${prefix}/records/42/log`)).json.data, '模拟输出');
  assert.equal((await call('POST', `${cron}/delete`, { cleanData: false })).status, 200);
  assert.deepEqual(panel.state.cronjobs, []);
});

test('批量命令：请求丢失后找回唯一任务，等待运行结束并清理，脚本不写入审计', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  const marker = 'mock-command-secret';
  const created = await call('POST', '/api/templates', {
    name: '测试模板', script: `echo ${marker} {{value}}`,
    params: [{ key: 'value', default: 'mock-param-secret', options: 'mock-param-secret,second-choice' }],
  });
  assert.equal(created.status, 200);
  const templateId = created.json.data.id;
  const update = await call('PUT', `/api/templates/${templateId}`, { ...created.json.data, name: '更新后的测试模板' });
  assert.equal(update.status, 200);
  assert.deepEqual(update.json.data.params, created.json.data.params);
  const list = await call('GET', '/api/templates');
  assert.equal(list.json.data.find(({ id }) => id === templateId).name, '更新后的测试模板');
  for (const options of [{ script: `echo ${marker}` }, { templateId }]) {
    panel.state.command = { statuses: ['Waiting', 'Running', 'Success'], dropCreateResponse: true,
      dropHandleResponse: true, dropRecordResponseAt: 2, dropDeleteResponse: true };
    const before = panel.state.calls.length;
    const r = await call('POST', '/api/commands/run', { ...options, serverIds: [s.id] });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, 'success');
    assert.equal(r.json.data.items[0].output, '模拟输出');
    const calls = panel.state.calls.slice(before);
    assert.equal(calls[0].body.spec, '0 0 31 2 *');
    for (const key of ['/cronjobs', '/cronjobs/handle', '/cronjobs/del']) {
      assert.equal(calls.filter((c) => c.key === `POST ${key}`).length, 1);
    }
    assert.equal(calls.filter((c) => c.key === 'POST /cronjobs/search/records').length, 4);
    assert.deepEqual(panel.state.cronjobs, []);
  }
  const audit = await call('GET', '/api/audit');
  assert.ok(audit.json.data.some((entry) => entry.action === '执行命令' && entry.detail.includes(templateId)));
  for (const contents of [JSON.stringify(audit.json), fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8')]) {
    assert.doesNotMatch(contents, /mock-(command|param)-secret/);
  }
  assert.equal((await call('DELETE', `/api/templates/${templateId}`)).status, 200);
});

test('批量命令：无法观察运行结果及清理失败时，返回停用的临时任务名称', async () => {
  const [s] = (await call('GET', '/api/servers')).json.data;
  const run = async (command) => {
    panel.state.command = command;
    panel.state.cronjobs = [];
    const { json } = await call('POST', '/api/commands/run', { script: 'echo test', serverIds: [s.id] });
    return json.data.items[0];
  };
  const interrupted = await run({ statuses: ['Running'], failRecordAt: 1 });
  assert.equal(interrupted.status, 'failed');
  assert.match(interrupted.message, /已保留停用的临时任务 fleet-cmd-/);
  assert.equal(panel.state.cronjobs[0].status, 'Disable');
  assert.equal(panel.state.calls.at(-1).key, 'POST /cronjobs/stop');

  const cleanupFailed = await run({ statuses: ['Success'], failDelete: true });
  assert.equal(cleanupFailed.status, 'failed');
  assert.match(cleanupFailed.message, /脚本已执行成功.*临时任务 fleet-cmd-.*清理未确认/);
  assert.equal(cleanupFailed.output, '模拟输出');
  assert.equal(panel.state.cronjobs[0].status, 'Disable');

  const commandFailed = await run({ statuses: ['Failed'] });
  assert.equal(commandFailed.status, 'failed');
  assert.match(commandFailed.message, /模拟失败/);
  assert.equal(commandFailed.output, '模拟输出');
  assert.deepEqual(panel.state.cronjobs, []);

  const logFailed = await run({ statuses: ['Success'], failLog: true });
  assert.equal(logFailed.status, 'failed');
  assert.match(logFailed.message, /结果为 Success.*读取输出失败/);
  assert.deepEqual(panel.state.cronjobs, []);
});

test('批量时钟巡检和同步：使用面板当前 NTP，逐台报告结果', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  const second = createMockPanel({ apiKey: API_KEY });
  const url = await second.listen();
  let secondId;
  try {
    const added = await call('POST', '/api/servers', { name: 'NTP 故障机', url, apiKey: API_KEY });
    assert.equal(added.status, 200);
    secondId = added.json.data.id;
    second.state.clock.syncError = 'NTP 服务不可达';
    panel.state.clock.offsetMs = 12_000;
    assert.equal((await call('POST', '/api/maintenance/time/sync', { serverIds: [] })).status, 400);
    assert.equal((await call('POST', '/api/maintenance/time/sync', { serverIds: [server.id] }, { headers: { 'X-Requested-With': '' } })).status, 403);
    const body = { serverIds: [server.id, secondId, server.id] };
    const check = () => call('POST', '/api/maintenance/time/check', body);
    const sampled = (await check()).json.data;
    assert.equal(sampled.length, 2);
    assert.equal(sampled[0].result.timeZone, 'Asia/Shanghai');
    assert.equal(sampled[0].result.ntpSite, 'pool.ntp.org');
    assert.ok(Math.abs(sampled[0].result.offsetSeconds - 12) <= 2);
    const reply = await call('POST', '/api/maintenance/time/sync', body);
    assert.equal(reply.status, 200);
    const job = await waitJob(reply.json.data.id);
    assert.deepEqual(job.items.map((item) => item.status), ['success', 'failed']);
    assert.match(job.items[1].message, /NTP 服务不可达/);
    assert.ok(Math.abs((await check()).json.data[0].result.offsetSeconds) <= 2);
    assert.equal(panel.state.calls.filter((item) => item.key === 'POST /toolbox/device/update/conf').length, 1);
    const audit = (await call('GET', '/api/audit')).json.data;
    assert.ok(audit.some((entry) => entry.action === '同步系统时间（完成）' && entry.detail === '成功 1 / 失败 1'));
    second.state.auth.ipAllowed = false;
    const after = (await check()).json.data;
    assert.ok(after[0].result);
    assert.match(after[1].error, /白名单/);
    const resources = await call('POST', '/api/maintenance/resources', body);
    assert.equal(resources.status, 200);
    assert.deepEqual(resources.json.data[0].result, { cpu: 12.5, memPercent: 25, diskPercent: 40, uptime: 90000 });
    assert.match(resources.json.data[1].error, /白名单/);
  } finally {
    if (secondId) await call('DELETE', `/api/servers/${secondId}`);
    await second.close();
  }
});

test('时间同步仅重试明确的 NTP 读超时，HTTP 断线结果不确定时不重试', async () => {
  const [server] = (await call('GET', '/api/servers')).json.data;
  const timeout = '服务错误: failed to read server response: read udp 192.0.2.2:49830->192.0.2.3:123: i/o timeout';
  const run = async () => {
    const r = await call('POST', '/api/maintenance/time/sync', { serverIds: [server.id] });
    assert.equal(r.status, 200);
    return (await waitJob(r.json.data.id)).items[0];
  };
  const attempts = () => panel.state.calls.filter((item) => item.key === 'POST /toolbox/device/update/conf').length;
  try {
    const before = attempts();
    panel.state.clock.failures = [timeout];
    assert.match((await run()).message, /重试成功/);
    assert.equal(attempts() - before, 2);
    panel.state.clock.failures = [timeout, timeout];
    const failed = await run();
    assert.equal(failed.status, 'failed');
    assert.match(failed.message, /连续两次.*UDP 123/);
    assert.equal(attempts() - before, 4);
    panel.state.clock.connectionLost = true;
    assert.match((await run()).message, /同步结果未确认/);
    assert.equal(attempts() - before, 5);
  } finally {
    delete panel.state.clock.failures;
    delete panel.state.clock.connectionLost;
  }
});

test('只读模式：可查看和刷新，变更操作被拒绝', async () => {
  await app.close();
  app = makeApp({ readOnly: true });
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  const login = await call('POST', '/api/login', { username: 'admin', password: PASSWORD }, { auth: false });
  cookie = login.res.headers.get('set-cookie').split(';')[0];
  const servers = (await call('GET', '/api/servers')).json.data;
  const settingsRoute = `/api/servers/${servers[0].id}/container-settings`;
  assert.equal((await call('GET', `${settingsRoute}?name=nginx`)).status, 403);
  assert.equal((await call('POST', settingsRoute, { name: 'nginx' })).status, 403);
  for (const endpoint of ['files/save', 'cronjobs/42/status', 'cronjobs/42/delete', 'cronjobs/42/run']) {
    assert.equal((await call('POST', `/api/servers/${servers[0].id}/${endpoint}`, {})).status, 403);
  }
  assert.equal((await call('POST', '/api/maintenance/time/check', { serverIds: [servers[0].id] })).status, 200);
  assert.equal((await call('POST', '/api/maintenance/resources', { serverIds: [servers[0].id] })).status, 200);
  assert.equal((await call('POST', '/api/maintenance/time/sync', { serverIds: [servers[0].id] })).status, 403);
  assert.equal(servers.length, 1, '重启后服务器记录应保留');
  assert.equal((await call('POST', '/api/refresh', {})).status, 200);
  assert.equal((await call('POST', '/api/upgrade', { serverIds: [servers[0].id] })).status, 403);
  assert.equal((await call('DELETE', `/api/servers/${servers[0].id}`)).status, 403);
  assert.equal((await call('POST', `/api/servers/${servers[0].id}/files/delete`, { path: '/sandbox/file' })).status, 403);
  assert.equal((await call('POST', `/api/servers/${servers[0].id}/files/upload?path=%2Fsandbox&name=a.bin`)).status, 403);
  assert.equal((await call('POST', `/api/servers/${servers[0].id}/files/favorites`, { path: '/sandbox' })).status, 403);
  assert.equal((await call('POST', '/api/commands/run', { serverIds: [servers[0].id], script: 'echo test' })).status, 403);
  assert.equal((await call('POST', '/api/containers/operate', { operation: 'stop', targets: [] })).status, 403);
  assert.equal((await call('POST', '/api/upgrade/check', { serverIds: [servers[0].id] })).status, 200);
  assert.equal((await call('POST', '/api/upgrade/notes', { serverId: servers[0].id, version: 'v2.0.6' })).status, 200);
  assert.equal((await call('GET', '/api/ssl')).status, 200);
  assert.equal((await call('GET', '/api/images')).status, 200);
  assert.equal((await call('GET', `/api/servers/${servers[0].id}/containers/logs?type=container&name=nginx`)).status, 200);
  assert.equal((await call('POST', '/api/servers/import', { items: [] })).status, 403);
  assert.equal((await call('POST', '/api/ssl/renew', { targets: [] })).status, 403);
  assert.equal((await call('POST', '/api/images/remove', { targets: [] })).status, 403);
  assert.equal((await call('POST', '/api/containers/prune', { serverIds: [servers[0].id], pruneType: 'image' })).status, 403);
});

test('操作日志有记录，静态资源与安全响应头正常', async () => {
  const audit = (await call('GET', '/api/audit')).json.data;
  assert.ok(audit.some((a) => a.action === '升级 1Panel'));
  assert.ok(audit.some((a) => a.action === '登录失败'));
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  const module = await fetch(base + '/server-tools.js');
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type'), /^text\/javascript/);
  const opsCenter = await fetch(base + '/ops-center.js');
  assert.equal(opsCenter.status, 200);
  assert.match(opsCenter.headers.get('content-type'), /^text\/javascript/);
  assert.equal((await fetch(base + '/container-settings.js')).status, 200);
  assert.equal((await fetch(base + '/../package.json')).status, 404);
  assert.equal((await fetch(base + '/server/app.js')).status, 404);
});

test('连续登录失败后锁定', async () => {
  let last;
  for (let i = 0; i < 6; i++) last = await call('POST', '/api/login', { username: 'admin', password: 'nope' }, { auth: false });
  assert.equal(last.status, 429);
});
