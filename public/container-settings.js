// 编辑独立容器时只提交实际变化的字段，其余配置由后端从面板重新读取。
export async function openContainerSettings(ctx, group, container, reload) {
  const { api, h, field, check, modal, toast, showJob, isActive = () => true } = ctx;
  const endpoint = `/api/servers/${encodeURIComponent(group.serverId)}/container-settings`;
  const settings = await api('GET', `${endpoint}?name=${encodeURIComponent(container.name)}`);
  if (!isActive()) return;
  if (!settings || !settings.containerId || typeof settings.image !== 'string' ||
      !Number.isFinite(settings.nanoCPUs) || !Number.isFinite(settings.memory) ||
      !Array.isArray(settings.env) || settings.env.some((value) => typeof value !== 'string')) {
    throw new Error('面板返回的容器设置不完整，请刷新容器列表后重试');
  }

  const image = h('input', { type: 'text', value: settings.image || '', autocomplete: 'off', 'aria-label': '镜像' });
  const restart = h('select', { 'aria-label': '重启策略' },
    [['unless-stopped', '除手动停止外始终重启'], ['always', '始终重启'], ['on-failure', '失败时重启'], ['no', '不自动重启']]
      .map(([value, label]) => h('option', { value }, label)));
  const restartPolicy = settings.restartPolicy || 'no';
  if (![...restart.options].some((option) => option.value === restartPolicy)) {
    restart.append(h('option', { value: restartPolicy }, restartPolicy));
  }
  restart.value = restartPolicy;
  const acknowledge = h('input', { type: 'checkbox' });
  const cpu = h('input', { type: 'number', min: '0', step: 'any', value: settings.nanoCPUs,
    'aria-label': 'CPU 核数上限' });
  const memory = h('input', { type: 'number', min: '0', step: 'any', value: settings.memory,
    'aria-label': '内存上限（MiB）' });
  const environmentList = h('div');
  const rows = [];

  function addEnvironment(existing) {
    const original = existing ?? '=';
    const separator = original.indexOf('=');
    const originalKey = separator < 0 ? original : original.slice(0, separator);
    const originalValue = separator < 0 ? '' : original.slice(separator + 1);
    const name = h('input', { type: 'text', value: originalKey, autocomplete: 'off', spellcheck: false,
      'aria-label': '环境变量名' });
    const hasValue = h('input', { type: 'checkbox', checked: separator >= 0 });
    const value = h('textarea', { value: originalValue, rows: 2, spellcheck: false, disabled: separator < 0,
      'aria-label': '环境变量值' });
    const row = { original, existing: existing !== undefined, originalKey, initialValue: value.value, name, value, hasValue, removed: false };
    hasValue.addEventListener('change', () => { value.disabled = !hasValue.checked; });
    const element = h('div', { style: { borderBottom: '1px solid var(--line)', marginBottom: '12px', paddingBottom: '8px' } },
      h('div', { class: 'toolbar' }, name,
        h('button', { class: 'btn small danger', type: 'button', onclick: () => {
          row.removed = true;
          element.remove();
          drawEmpty();
        } }, '删除变量')),
      check('显式设置变量值', hasValue), value);
    rows.push(row);
    environmentList.append(element);
    drawEmpty();
    return name;
  }

  const empty = h('div', { class: 'muted' }, '未配置环境变量');
  function drawEmpty() {
    if (rows.some((row) => !row.removed)) empty.remove();
    else environmentList.append(empty);
  }
  settings.env.forEach(addEnvironment);
  drawEmpty();

  function changedEnvironment() {
    return rows.filter((row) => !row.removed).map((row) => {
      const unchanged = row.name.value === row.originalKey && row.value.value === row.initialValue &&
        row.hasValue.checked === row.original.includes('=');
      if (unchanged && row.existing) return row.original;
      const name = row.name.value;
      if (!name || /[=\r\n\0]/.test(name)) throw new Error('环境变量名不能为空，且不能含等号、换行或空字符');
      if (row.value.value.includes('\0')) throw new Error('环境变量值不能含空字符');
      return row.hasValue.checked ? `${name}=${row.value.value}` : name;
    });
  }

  const body = h('div', null,
    h('p', { class: 'muted' }, `${group.serverName || group.name || ''} · ${settings.name || container.name}`),
    field('镜像', image), field('重启策略', restart),
    h('div', { class: 'grid2' }, field('CPU 核数上限', cpu, '0 表示不限'), field('内存上限（MiB）', memory, '0 表示不限')),
    h('div', { class: 'toolbar' }, h('strong', null, '环境变量'),
      h('button', { class: 'btn small', type: 'button', onclick: () => addEnvironment().focus() }, '添加变量')),
    environmentList,
    h('p', { class: 'hint muted' }, '变量值支持等号、空值和换行。取消显式设置后，将只传入变量名。'),
    h('p', { class: 'error' }, '保存设置会重建并启动容器。运行中的服务会短暂中断，已停止的容器也会启动。'),
    check('我已确认重建此容器', acknowledge));

  modal(`编辑容器 ${settings.name || container.name}`, body, [{ label: '保存并重建', onClick: async () => {
    const patch = {};
    const nextImage = image.value.trim();
    if (nextImage !== settings.image) {
      if (!nextImage || /\s/u.test(nextImage)) throw new Error('镜像名称无效');
      patch.image = nextImage;
    }
    if (restart.value !== restartPolicy) patch.restartPolicy = restart.value;
    const nextCPU = Number(cpu.value);
    const nextMemory = Number(memory.value);
    if (!cpu.value.trim() || !Number.isFinite(nextCPU) || nextCPU < 0) throw new Error('CPU 核数上限须为大于等于 0 的数字');
    if (!memory.value.trim() || !Number.isFinite(nextMemory) || nextMemory < 0) throw new Error('内存上限须为大于等于 0 的数字');
    if (nextCPU !== settings.nanoCPUs) patch.nanoCPUs = nextCPU;
    if (nextMemory !== settings.memory) patch.memory = nextMemory;
    const env = changedEnvironment();
    if (env.length !== settings.env.length || env.some((value, index) => value !== settings.env[index])) patch.env = env;
    if (!Object.keys(patch).length) {
      toast('容器设置未修改');
      return;
    }
    if (!acknowledge.checked) throw new Error('请先确认重建此容器');
    const job = await api('POST', endpoint, { name: settings.name || container.name, containerId: settings.containerId, patch });
    if (body.isConnected && isActive()) {
      showJob(job);
      await reload();
    }
  } }], { wide: true });
}
