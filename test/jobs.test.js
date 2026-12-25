import test from 'node:test';
import assert from 'node:assert/strict';
import { createJobs } from '../server/jobs.js';

test('只淘汰最早完成的任务，保留执行中和刚完成的长任务', async () => {
  const jobs = createJobs();
  const run = (worker) => jobs.run({ title: '巡检' }, [{ serverId: '1', name: '测试' }], worker);
  const gate = Promise.withResolvers();
  const slow = run(() => gate.promise);
  const first = run(() => { throw new Error('连接失败'); });
  await first.promise;
  for (let i = 0; i < 49; i++) await run(() => '完成').promise;
  assert.equal(jobs.list().length, 51);
  assert.equal(jobs.get(slow.id).status, 'running');
  assert.equal(jobs.get(first.id).status, 'failed');
  gate.resolve('完成');
  await slow.promise;
  assert.equal(jobs.list().length, 50);
  assert.equal(jobs.get(first.id), undefined);
  assert.equal(jobs.get(slow.id).status, 'success');
  assert.equal(jobs.list().at(-1).id, slow.id);
});
