// 根据 1Panel v2.5.1 ContainerOperate / ContainerInfo / ContainerUpdate 契约实现。
// 更新会异步重建容器；仅以服务端刚读到的完整 DTO 合并用户修改。
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { request } from './panel.js';
import { HttpError } from './util.js';

const OPTIONS = { timeout: 30_000 };
const EDITABLE = new Set(['env', 'image', 'restartPolicy', 'nanoCPUs', 'memory']);
const POLICIES = new Set(['no', 'always', 'unless-stopped', 'on-failure']);
const DTO_FIELDS = [
  'name', 'image', 'hostname', 'domainName', 'dns', 'networks', 'publishAllPorts', 'exposedPorts',
  'tty', 'openStdin', 'workingDir', 'user', 'cmd', 'entrypoint', 'cpuShares', 'nanoCPUs', 'memory',
  'privileged', 'autoRemove', 'volumes', 'extraHosts', 'labels', 'env', 'restartPolicy',
];

function checkedName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/u.test(name)) {
    throw new HttpError(400, '容器名称无效');
  }
  return name;
}

async function findContainer(panel, name) {
  const pageSize = 100;
  for (let page = 1; ; page++) {
    const result = await request(panel, 'POST', '/containers/search', {
      page, pageSize, name, state: 'all', orderBy: 'name', order: 'ascending', filters: '', excludeAppStore: false,
    }, OPTIONS);
    if (result?.items == null && result?.total === 0) throw new HttpError(404, '容器不存在');
    if (!Array.isArray(result?.items)) throw new HttpError(502, '无法读取完整容器列表');
    const container = result.items.find((item) => item.name === name);
    if (container) {
      if (container.isFromApp !== false || container.isFromCompose !== false) {
        throw new HttpError(409, '此容器由应用商店或 Compose 管理，请在原面板的对应管理入口修改');
      }
      if (typeof container.containerID !== 'string' || !container.containerID) throw new HttpError(502, '面板未返回容器 ID');
      return container;
    }
    if (!result.items.length || page * pageSize >= result.total) throw new HttpError(404, '容器不存在');
    if (!Number.isSafeInteger(result.total) || result.total > 100_000) throw new HttpError(502, '容器列表分页信息无效');
  }
}

function cannotPreserve(detail) {
  throw new HttpError(409, `当前容器的${detail}无法通过此版本接口完整保留，请在原面板修改`);
}

function checkPreservation(info, inspect) {
  if (!inspect?.Config || !inspect.HostConfig || !inspect.NetworkSettings) throw new HttpError(502, '面板未返回完整容器检查信息');
  const config = inspect.Config;
  const host = inspect.HostConfig;
  // Docker 会把未显式指定的交换限制展开为内存限制的两倍，重建可保持该默认关系。
  if (host.MemorySwap && !(host.Memory > 0 && host.MemorySwap === host.Memory * 2)) cannotPreserve('交换内存限制');
  if (host.AutoRemove) cannotPreserve('退出自动删除设置');
  if (host.RestartPolicy?.Name === 'on-failure' && host.RestartPolicy.MaximumRetryCount !== 5) cannotPreserve('失败重启次数');
  if (!info.networks?.length) cannotPreserve('网络设置');
  const exposed = Object.keys(config.ExposedPorts || {}).sort();
  const bound = Object.keys(host.PortBindings || {}).filter((key) => host.PortBindings[key]?.length).sort();
  if (!isDeepStrictEqual(exposed, bound)) cannotPreserve('未绑定的暴露端口');
  if (Object.values(host.PortBindings || {}).flat().some((binding) => !binding.HostPort || binding.HostPort === '0')) {
    cannotPreserve('动态端口绑定');
  }
  for (const mount of host.Mounts || []) {
    if (Object.keys(mount).some((key) => !['Type', 'Source', 'Target', 'ReadOnly', 'BindOptions'].includes(key) && mount[key] != null)) {
      cannotPreserve('高级挂载选项');
    }
    if (mount.BindOptions && Object.keys(mount.BindOptions).some((key) => key !== 'Propagation' && mount.BindOptions[key])) {
      cannotPreserve('高级绑定挂载选项');
    }
  }
  for (const binding of host.Binds || []) {
    const mode = binding.split(':')[2];
    if (mode && mode.split(',').some((part) => !['ro', 'rw', 'private', 'rprivate', 'shared', 'rshared', 'slave', 'rslave'].includes(part))) {
      cannotPreserve('绑定挂载模式');
    }
  }
  if ((inspect.Mounts || []).some((mount) => !['bind', 'volume'].includes(mount.Type))) cannotPreserve('特殊挂载类型');
}

async function readCurrent(panel, name) {
  const container = await findContainer(panel, name);
  const info = await request(panel, 'POST', '/containers/info', { name }, OPTIONS);
  if (!info || DTO_FIELDS.some((field) => !Object.hasOwn(info, field)) || info.name !== name) {
    throw new HttpError(502, '面板容器配置不完整，请在原面板核对');
  }
  const raw = await request(panel, 'POST', '/containers/inspect', { id: container.containerID, type: 'container' }, OPTIONS);
  let inspect;
  try {
    inspect = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new HttpError(502, '面板容器检查信息无效');
  }
  if (inspect?.Id !== container.containerID || inspect.Name?.replace(/^\//u, '') !== name) {
    throw new HttpError(409, '容器已被替换，请刷新后重新编辑');
  }
  checkPreservation(info, inspect);
  const latest = await findContainer(panel, name);
  if (latest.containerID !== container.containerID) throw new HttpError(409, '容器已被替换，请刷新后重新编辑');
  return { container, info };
}

function checkedPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400, '容器修改参数无效');
  const fields = Object.keys(patch);
  if (!fields.length || fields.some((field) => !EDITABLE.has(field))) throw new HttpError(400, '包含不支持的容器设置');
  if (Object.hasOwn(patch, 'env')) {
    if (!Array.isArray(patch.env) || patch.env.length > 1000) throw new HttpError(400, '环境变量数量无效');
    for (const [index, value] of patch.env.entries()) {
      const key = typeof value === 'string' ? value.split('=', 1)[0] : '';
      if (!key || /[\r\n\0]/u.test(key) || value.includes('\0')) {
        throw new HttpError(400, `第 ${index + 1} 行环境变量格式无效`);
      }
    }
    if (Buffer.byteLength(JSON.stringify(patch.env)) > 512 * 1024) throw new HttpError(400, '环境变量内容过长');
  }
  if (Object.hasOwn(patch, 'image') && (typeof patch.image !== 'string' || !patch.image || patch.image.length > 300 || /[\s\0]/u.test(patch.image))) {
    throw new HttpError(400, '镜像名称无效');
  }
  if (Object.hasOwn(patch, 'restartPolicy') && !POLICIES.has(patch.restartPolicy)) throw new HttpError(400, '重启策略无效');
  for (const field of ['nanoCPUs', 'memory']) {
    if (Object.hasOwn(patch, field) && (typeof patch[field] !== 'number' || !Number.isFinite(patch[field]) || patch[field] < 0 ||
      patch[field] * (field === 'nanoCPUs' ? 1e9 : 1024 * 1024) > Number.MAX_SAFE_INTEGER)) {
      throw new HttpError(400, field === 'nanoCPUs' ? 'CPU 核数无效' : '内存限制无效');
    }
  }
  return structuredClone(patch);
}

export async function getContainerSettings(panel, name) {
  const { container, info } = await readCurrent(panel, checkedName(name));
  return {
    name, containerId: container.containerID, image: info.image, env: info.env || [],
    restartPolicy: info.restartPolicy || 'no', nanoCPUs: info.nanoCPUs, memory: info.memory,
  };
}

export async function updateContainerSettings(panel, name, patch, expectedContainerId) {
  checkedName(name);
  const changes = checkedPatch(patch);
  if (typeof expectedContainerId !== 'string' || !expectedContainerId) throw new HttpError(400, '请重新加载容器配置后保存');
  const { container, info } = await readCurrent(panel, name);
  if (container.containerID !== expectedContainerId) throw new HttpError(409, '容器已被替换，请刷新后重新编辑');
  const changedFields = Object.keys(changes).filter((field) => !isDeepStrictEqual(info[field], changes[field]));
  if (!changedFields.length) return { status: 'unchanged', containerId: container.containerID, changedFields };
  const taskID = crypto.randomUUID();
  try {
    await request(panel, 'POST', '/containers/update', { ...info, ...changes, name, taskID, forcePull: false }, OPTIONS);
  } catch (original) {
    // 面板错误可能引用环境变量值，对外仅保留错误类型与任务 ID。
    const error = new HttpError(502, original.network ? '提交容器重建结果未确认，请查看任务状态' : '面板拒绝了容器配置，请在原面板查看诊断');
    error.taskID = taskID;
    error.network = !!original.network;
    throw error;
  }
  return { taskID, status: 'submitted', containerId: container.containerID, changedFields };
}
