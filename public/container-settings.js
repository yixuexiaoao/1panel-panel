// 编辑独立容器时只提交实际变化的字段，其余配置由后端从面板重新读取。
let editorSequence = 0;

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
  const editorId = `container-editor-${++editorSequence}`;
  const environmentList = h('div', { class: 'env-list' });
  const filter = h('input', { type: 'search', placeholder: '按变量名筛选', 'aria-label': '按变量名筛选' });
  const count = h('span', { class: 'muted', role: 'status' });
  const empty = h('div', { class: 'env-empty muted' });
  const changeSummary = h('p', { class: 'editor-change-summary', role: 'status' });
  const rows = [];

  function updateChanges() {
    const categories = [];
    if (image.value.trim() !== settings.image) categories.push('镜像');
    if (restart.value !== restartPolicy) categories.push('重启策略');
    if (!cpu.value || !memory.value || Number(cpu.value) !== settings.nanoCPUs || Number(memory.value) !== settings.memory) categories.push('资源限制');
    const active = rows.filter((row) => !row.removed);
    const envChanged = active.length !== settings.env.length || active.some((row, index) =>
      !row.existing || row.original !== settings.env[index] || row.name.value !== row.originalKey ||
      row.value.value !== row.initialValue || row.hasValue.checked !== row.original.includes('='));
    if (envChanged) categories.push('环境变量');
    changeSummary.textContent = categories.length ? `将修改${categories.join('、')}` : '尚未修改设置';
  }

  function filterRows() {
    const query = filter.value.toLocaleLowerCase();
    let total = 0;
    let visible = 0;
    for (const row of rows) {
      if (row.removed) continue;
      total++;
      row.element.hidden = !row.name.value.toLocaleLowerCase().includes(query);
      if (!row.element.hidden) visible++;
    }
    count.textContent = query ? `显示 ${visible} / ${total} 个变量` : `${total} 个变量`;
    empty.textContent = total ? '没有匹配的变量' : '未配置环境变量';
    empty.hidden = visible > 0;
  }
  filter.addEventListener('input', filterRows);

  function addEnvironment(existing) {
    const original = existing ?? '=';
    const separator = original.indexOf('=');
    const originalKey = separator < 0 ? original : original.slice(0, separator);
    const originalValue = separator < 0 ? '' : original.slice(separator + 1);
    const name = h('input', { class: 'env-name', type: 'text', value: originalKey, autocomplete: 'off', spellcheck: false,
      'aria-label': '环境变量名' });
    const hasValue = h('input', { type: 'checkbox', checked: separator >= 0 });
    const value = h('textarea', { value: originalValue, rows: 2, spellcheck: false, disabled: separator < 0,
      'aria-label': '环境变量值' });
    const row = { original, existing: existing !== undefined, originalKey, initialValue: value.value, name, value, hasValue, removed: false };
    const valueState = h('span', { class: 'env-value-state muted' });
    const panel = h('div', { class: 'env-value-panel', id: `${editorId}-value-${rows.length}`, hidden: true },
      check('显式设置变量值', hasValue), field('变量值', value));
    const toggle = h('button', { class: 'btn small', type: 'button', 'aria-expanded': 'false', 'aria-controls': panel.id,
      onclick: () => {
        panel.hidden = !panel.hidden;
        toggle.setAttribute('aria-expanded', String(!panel.hidden));
        toggle.textContent = panel.hidden ? '查看 / 编辑值' : '收起值';
      } }, '查看 / 编辑值');
    function updateValueState() {
      valueState.textContent = !hasValue.checked ? '仅变量名' : value.value === '' ? '空值' : /[\r\n]/u.test(value.value) ? '多行值' : '已设置';
      value.disabled = !hasValue.checked;
    }
    function handleValueChange() {
      updateValueState();
      updateChanges();
    }
    hasValue.addEventListener('change', handleValueChange);
    value.addEventListener('input', handleValueChange);
    name.addEventListener('input', updateChanges);
    name.addEventListener('change', filterRows);
    const element = h('div', { class: 'env-row' },
      h('div', { class: 'env-row-summary' }, name, valueState, toggle,
        h('button', { class: 'btn small danger', type: 'button', onclick: () => {
          row.removed = true;
          element.remove();
          filterRows();
          updateChanges();
        } }, '删除变量')),
      panel);
    row.element = element;
    row.expand = () => {
      panel.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      toggle.textContent = '收起值';
    };
    rows.push(row);
    environmentList.append(element);
    updateValueState();
    return row;
  }

  settings.env.forEach(addEnvironment);
  environmentList.append(empty);
  filterRows();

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

  const basic = h('section', { class: 'editor-section', id: `${editorId}-basic`, role: 'tabpanel',
    'aria-labelledby': `${editorId}-basic-tab` },
    field('镜像', image), field('重启策略', restart),
    h('div', { class: 'grid2' }, field('CPU 核数上限', cpu, '0 表示不限'), field('内存上限（MiB）', memory, '0 表示不限')));
  const environment = h('section', { class: 'editor-section', id: `${editorId}-environment`, role: 'tabpanel', hidden: true,
    'aria-labelledby': `${editorId}-environment-tab` },
    h('div', { class: 'env-toolbar' }, filter, count,
      h('button', { class: 'btn small', type: 'button', onclick: () => {
        filter.value = '';
        const row = addEnvironment();
        row.expand();
        filterRows();
        updateChanges();
        row.name.focus();
      } }, '添加变量')),
    environmentList,
    h('p', { class: 'hint muted' }, '展开后可查看或编辑值，支持等号、空值和多行。筛选仅隐藏列表项。'));
  const tabs = [
    { label: '基础设置', id: 'basic', panel: basic },
    { label: '环境变量', id: 'environment', panel: environment },
  ];
  function selectTab(index, focus = false) {
    tabs.forEach((tab, position) => {
      const selected = index === position;
      tab.panel.hidden = !selected;
      tab.button.className = `btn${selected ? ' primary' : ''}`;
      tab.button.setAttribute('aria-selected', String(selected));
      tab.button.tabIndex = selected ? 0 : -1;
    });
    if (focus) tabs[index].button.focus();
  }
  const sections = h('div', { class: 'editor-sections', role: 'tablist', 'aria-label': '容器设置分类' },
    tabs.map((tab, index) => {
      tab.button = h('button', { class: `btn${index === 0 ? ' primary' : ''}`, type: 'button', id: `${editorId}-${tab.id}-tab`,
        role: 'tab', 'aria-controls': tab.panel.id, 'aria-selected': String(index === 0), tabIndex: index === 0 ? 0 : -1,
        onclick: () => selectTab(index), onkeydown: (event) => {
          const destination = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: tabs.length - 1 }[event.key];
          if (destination === undefined) return;
          event.preventDefault();
          selectTab(destination, true);
        } }, tab.label);
      return tab.button;
    }));
  for (const input of [image, restart, cpu, memory]) {
    input.addEventListener('input', updateChanges);
    input.addEventListener('change', updateChanges);
  }
  updateChanges();
  const body = h('div', { class: 'container-editor' },
    h('p', { class: 'muted' }, `${group.serverName || group.name || ''} · ${settings.name || container.name}`),
    sections, basic, environment,
    h('div', { class: 'editor-confirmation' }, changeSummary,
      h('p', { class: 'error' }, '保存设置会重建并启动容器。运行中的服务会短暂中断，已停止的容器也会启动。'),
      check('我已确认重建此容器', acknowledge)));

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
