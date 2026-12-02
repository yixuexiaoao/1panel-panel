import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getContainerSettings, updateContainerSettings } from '../server/container-settings.js';

async function fixture(run) {
  const id = 'a'.repeat(64);
  const state = {
    id, isFromApp: false, isFromCompose: false, rejectUpdate: false, updates: [],
    info: {
      name: 'standalone', image: 'alpine:3.21', hostname: 'custom-host', domainName: '', dns: ['1.1.1.1'],
      networks: [{ network: 'bridge', aliases: ['test-alias'], ipv4: '', ipv6: '', driverOpts: {} }],
      publishAllPorts: false, exposedPorts: [], tty: true, openStdin: false, workingDir: '/work', user: '1000',
      cmd: ['sleep', 'infinity'], entrypoint: ['/init'], cpuShares: 512, nanoCPUs: 0.5, memory: 0,
      privileged: false, autoRemove: false, volumes: [{ type: 'volume', sourceDir: 'data', containerDir: '/data', mode: 'rw', shared: '' }],
      extraHosts: [{ hostname: 'internal', ip: '127.0.0.2' }], labels: ['owner=test'], env: ['ORIGINAL=unchanged'], restartPolicy: 'unless-stopped',
    },
    inspect: {
      Id: id, Name: '/standalone', Config: { ExposedPorts: {} }, NetworkSettings: {}, Mounts: [],
      HostConfig: { MemorySwap: 0, AutoRemove: false, PortBindings: {}, RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 } },
    },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const reply = (data, code = 200, message = '') => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code, data, message }));
      };
      if (req.url === '/api/v2/containers/search') return reply({ total: 1, items: [{ name: 'standalone', containerID: state.id, isFromApp: state.isFromApp, isFromCompose: state.isFromCompose }] });
      if (req.url === '/api/v2/containers/info') return reply(state.info);
      if (req.url === '/api/v2/containers/inspect') return reply(JSON.stringify(state.inspect));
      if (req.url === '/api/v2/containers/update') {
        state.updates.push(body);
        return state.rejectUpdate ? reply(null, 500, 'invalid env PRIVATE=do-not-return') : reply(null);
      }
      reply(null, 404, 'not found');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run({ state, panel: { url: `http://127.0.0.1:${server.address().port}`, apiKey: 'test-only' } });
  } finally {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }
}

test('容器设置保留最新完整配置、变量的等号换行与空值，空数组可清空变量', async () => {
  await fixture(async ({ state, panel }) => {
    const result = await getContainerSettings(panel, 'standalone');
    assert.equal(result.containerId, state.id);
    assert.equal(result.nanoCPUs, 0.5);
    state.info.labels.push('updated=since-open');
    const env = ['BARE_KEY', 'EMPTY=', 'WITH_EQUALS=a=b', 'MULTILINE=line1\nline2'];
    const update = await updateContainerSettings(panel, 'standalone', { env, nanoCPUs: 1.5, memory: 512 }, result.containerId);
    assert.equal(update.status, 'submitted');
    assert.match(update.taskID, /^[0-9a-f-]{36}$/u);
    assert.deepEqual(state.updates[0], { ...state.info, env, nanoCPUs: 1.5, memory: 512, taskID: update.taskID, forcePull: false });
    await updateContainerSettings(panel, 'standalone', { env: [] }, result.containerId);
    assert.deepEqual(state.updates[1].env, []);
    const unchanged = await updateContainerSettings(panel, 'standalone', { image: state.info.image }, result.containerId);
    assert.equal(unchanged.status, 'unchanged');
    assert.equal(state.updates.length, 2);
  });
});

test('容器设置拒绝托管对象、旧 ID、无法保留配置及非法字段，原生错误脱敏', async () => {
  await fixture(async ({ state, panel }) => {
    state.isFromCompose = true;
    await assert.rejects(getContainerSettings(panel, 'standalone'), /Compose/u);
    state.isFromCompose = false;
    await assert.rejects(updateContainerSettings(panel, 'standalone', { env: [] }, 'old-id'), /已被替换/u);
    state.inspect.HostConfig.MemorySwap = -1;
    await assert.rejects(getContainerSettings(panel, 'standalone'), /交换内存/u);
    state.inspect.HostConfig.MemorySwap = 0;
    await assert.rejects(updateContainerSettings(panel, 'standalone', { privileged: true }, state.id), /不支持/u);
    await assert.rejects(updateContainerSettings(panel, 'standalone', { env: ['=BAD'] }, state.id), /第 1 行/u);
    await assert.rejects(updateContainerSettings(panel, 'standalone', { memory: -1 }, state.id), /内存/u);
    state.rejectUpdate = true;
    await assert.rejects(updateContainerSettings(panel, 'standalone', { env: [] }, state.id), (error) => {
      assert.doesNotMatch(error.message, /PRIVATE|do-not-return/u);
      assert.match(error.taskID, /^[0-9a-f-]{36}$/u);
      return true;
    });
    assert.equal(state.updates.length, 1);
  });
});
