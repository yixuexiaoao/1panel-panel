// 本地演示：启动 3 个模拟面板 + 本程序，数据放在临时目录，不接触任何真实服务器。
// 用法：node test/demo.js   然后访问 http://localhost:8090 ，账号 admin，密码见下方 DEMO_PASSWORD
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { createMockPanel } from './mock-panel.js';

const DEMO_PASSWORD = 'demo-only-password';
const KEY = 'demo-api-key';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opf-demo-'));
const cfg = { ...loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: DEMO_PASSWORD, PORT: process.env.PORT || '8090', POLL_INTERVAL: '20' }), upgradePollMs: 1000 };
const app = createApp(cfg);

const panels = [
  ['香港-01', '生产', createMockPanel({ apiKey: KEY, version: 'v2.0.5', newVersion: 'v2.0.6', latestVersion: 'v2.5.2', testVersion: 'v2.6.0-beta.1', upgradeDelayMs: 4000 }), KEY],
  ['东京-02', '生产', createMockPanel({ apiKey: KEY, version: 'v2.0.6', newVersion: 'v2.0.6', latestVersion: 'v2.5.2', upgradeDelayMs: 4000 }), KEY],
  ['测试机', '测试', createMockPanel({ apiKey: KEY, upgradeDelayMs: 4000 }), 'wrong-key'],
];
for (const [name, group, panel, key] of panels) {
  if (name === '香港-01') panel.state.clock.failures = ['failed to read server response: read udp 192.0.2.2:49830->192.0.2.3:123: i/o timeout'];
  if (name === '东京-02') panel.state.ssls = panel.state.ssls.slice(1);
  panel.state.files = [
    { path: '/workspace', name: 'workspace', isDir: true, isSymlink: false },
    { path: '/workspace/readme.txt', name: 'readme.txt', isDir: false, isSymlink: false, content: '1Panel Fleet 本地演示\n' },
  ];
  const records = Array.from({ length: 21 }, (_, i) => ({
    id: 100 + i, startTime: new Date(Date.now() - (i + 1) * 3600000).toISOString(),
    status: i === 0 ? 'Failed' : 'Success', message: i === 0 ? '模拟巡检超时' : '巡检完成',
  }));
  panel.state.cronjobs = [
    { id: 1, name: '演示巡检', type: 'shell', spec: '0 3 * * *', status: 'Disable', script: 'echo check' },
    { id: 2, name: '每小时巡检', type: 'shell', spec: '0 * * * *', status: 'Enable', script: 'echo hourly',
      records, lastRecordStatus: records[0].status, lastRecordTime: records[0].startTime },
  ];
  const url = await panel.listen();
  app.store.addServer({ name, url, group, note: '', keyId: '', skipTls: false, apiKeyEnc: app.store.encrypt(key) });
}
const port = await app.listen(cfg.port, '127.0.0.1');
console.log(`demo ready: http://127.0.0.1:${port}`);
