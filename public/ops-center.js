// 运维中心扩展模块：批量升级与更新日志、巡检与时间同步、命令模板、SSL 证书巡检、Docker 清理、容器日志与服务器导入导出。
// 所有来自远端面板的数据一律经纯文本或 DOM 节点构建，绝不拼接 HTML。

const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const normalizeVer = (v) => String(v || '').trim().replace(/^v/i, '');
const validVer = (v) => VERSION_RE.test(String(v || '').trim());

/** 按升级通道解析可用目标版本 */
export function availableUpgrade(upgrade, channel = 'auto') {
  switch (channel) {
    case 'test': return upgrade?.testVersion || '';
    case 'latest': return upgrade?.latestVersion || upgrade?.newVersion || '';
    case 'new': return upgrade?.newVersion || '';
    case 'auto':
    default:
      return upgrade?.newVersion || upgrade?.latestVersion || '';
  }
}

/** 弹窗查看指定服务器和目标版本的更新日志 */
export function openUpgradeNoteModal(ctx, server, version = '') {
  const { api, h, fill, modal } = ctx;
  const targetVer = String(version || '').trim();
  const cachedNote = server.status?.upgrade?.releaseNote || '';
  const cachedNewVer = server.status?.upgrade?.newVersion || '';
  const canUseCached = Boolean(cachedNote) && (!targetVer || normalizeVer(targetVer) === normalizeVer(cachedNewVer));

  const body = h('div', { class: 'ops-note-body' });
  const title = targetVer ? `${server.name} · ${targetVer} 更新日志` : `${server.name} · 更新日志`;
  modal(title, body, [], { wide: true });

  if (canUseCached) {
    fill(body,
      h('p', { class: 'muted' }, `当前版本 ${server.status?.version || '-'} → 目标版本 ${targetVer || cachedNewVer}`),
      h('pre', { class: 'server-text-preview ops-log-preview mono' }, cachedNote));
    return;
  }
  if (!targetVer) {
    fill(body, h('div', { class: 'empty' }, '暂无可用的目标版本与更新日志'));
    return;
  }

  fill(body, h('div', { class: 'muted' }, `正在获取 ${targetVer} 更新日志…`));
  api('POST', '/api/upgrade/notes', { serverId: server.id, version: targetVer }).then((data) => {
    if (!body.isConnected) return;
    const note = String(data?.releaseNote || '').trim();
    fill(body,
      h('p', { class: 'muted' }, `当前版本 ${server.status?.version || '-'} → 目标版本 ${data?.version || targetVer}`),
      h('pre', { class: 'server-text-preview ops-log-preview mono' }, note || '面板未返回该版本的更新说明'));
  }).catch((error) => {
    if (!body.isConnected) return;
    if (cachedNote) {
      fill(body,
        h('p', { class: 'banner' }, `获取 ${targetVer} 日志失败（${error.message}），以下为缓存的最近更新说明：`),
        h('pre', { class: 'server-text-preview ops-log-preview mono' }, cachedNote));
    } else {
      fill(body, h('div', { class: 'empty error', role: 'alert' }, `获取更新日志失败：${error.message}`));
    }
  });
}

/** 同步 POST /api/upgrade/check 返回结果到内存 state.servers */
function mergeUpgradeChecks(servers, results) {
  const byId = new Map((results || []).map((item) => [item.serverId, item]));
  for (const s of servers) {
    const r = byId.get(s.id);
    if (!r) continue;
    s.status = {
      ...s.status,
      state: r.state ?? s.status.state,
      error: r.error ?? '',
      version: r.version ?? s.status.version,
      edition: r.edition ?? s.status.edition,
      upgrade: r.upgrade,
    };
  }
}

// ---------- 1. 批量升级 1Panel 弹窗 ----------
export function openUpgradeDialog(ctx, candidateServers, onRefreshed) {
  const { api, h, fill, toast, field, block, check, modal } = ctx;
  const pool = candidateServers.filter((s) => s.status?.state === 'online');
  if (!pool.length) {
    toast('当前没有在线的服务器可升级', true);
    return;
  }
  const upgradableIds = pool.filter((s) => Boolean(availableUpgrade(s.status?.upgrade, 'auto'))).map((s) => s.id);
  const selected = new Set(upgradableIds.length ? upgradableIds : pool.map((s) => s.id));

  const channelSel = h('select', { 'aria-label': '升级通道' }, [
    ['auto', '自动选择（优先分支更新，跨版本用最新版）'],
    ['new', '当前分支推荐版本（newVersion）'],
    ['latest', '最新稳定版（latestVersion）'],
    ['test', '测试版（testVersion）'],
    ['custom', '指定版本号'],
  ].map(([value, label]) => h('option', { value }, label)));

  const customInput = h('input', { type: 'text', placeholder: '如 v2.5.2', autocomplete: 'off', spellcheck: false, 'aria-label': '指定目标版本号' });
  const customError = h('div', { class: 'error ops-inline-hint', hidden: true });
  const customWrap = h('div', { hidden: true }, field('目标版本号', customInput, '支持 v2.5.2 或 2.5.2 格式'), customError);

  const rollingBox = h('input', { type: 'checkbox' });
  const stopOnErrorBox = h('input', { type: 'checkbox' });

  const allBox = h('input', {
    type: 'checkbox',
    'aria-label': '全选目标服务器',
    onchange: () => {
      for (const s of pool) allBox.checked ? selected.add(s.id) : selected.delete(s.id);
      drawTable();
    },
  });
  const tbody = h('tbody');
  const checkBtn = h('button', { type: 'button', class: 'btn small' }, '立即检查更新');
  const readyBtn = h('button', { type: 'button', class: 'btn small', onclick: () => {
    selected.clear();
    for (const s of pool) if (rowStatus(s).ready) selected.add(s.id);
    drawTable();
  } }, '仅选可升级');
  const noteBtn = h('button', { type: 'button', class: 'btn small' }, '查看更新日志');
  const summaryHint = h('span', { class: 'muted', role: 'status' });
  let submitBtn = null;

  function resolveRowTarget(s) {
    const ch = channelSel.value;
    if (ch === 'custom') return customInput.value.trim();
    return availableUpgrade(s.status?.upgrade, ch);
  }

  function rowStatus(s) {
    if (s.status?.state !== 'online') return { label: '离线', cls: 'bad', title: s.status?.error };
    const ch = channelSel.value;
    const target = resolveRowTarget(s);
    if (ch !== 'custom' && s.status.upgrade?.error) return { label: '检查失败', cls: 'bad', title: s.status.upgrade.error };
    if (ch === 'custom') {
      if (!target) return { target: '', label: '请输入版本号', cls: '', ready: false };
      if (!validVer(target)) return { target, label: '版本号格式无效', cls: 'bad', ready: false };
    }
    if (!target) {
      const hasLatest = ch === 'new' && !s.status?.upgrade?.newVersion && s.status?.upgrade?.latestVersion;
      return {
        target: '',
        label: '无可用更新',
        cls: '',
        ready: false,
        title: hasLatest ? `当前分支无推荐更新，最新稳定版为 ${s.status.upgrade.latestVersion}` : '',
      };
    }
    if (!validVer(target)) return { target, label: '版本号格式无效', cls: 'bad' };
    if (normalizeVer(target) === normalizeVer(s.status?.version)) {
      return { target, label: '已是目标版本', cls: 'ok', ready: false };
    }
    return { target, label: '可升级', cls: 'warn', ready: true };
  }

  function submittableServers() {
    return pool.filter((s) => selected.has(s.id) && rowStatus(s).ready);
  }

  function firstNoteCandidate() {
    return pool.find((s) => s.status?.state === 'online' && (!selected.size || selected.has(s.id))
      && (validVer(resolveRowTarget(s)) || s.status.upgrade?.releaseNote));
  }

  function syncControls() {
    const isCustom = channelSel.value === 'custom';
    customWrap.hidden = !isCustom;
    const customVal = customInput.value.trim();
    const badCustom = isCustom && customVal && !validVer(customVal);
    customError.hidden = !badCustom;
    customError.textContent = badCustom ? '版本号格式无效，示例：v2.5.2 或 2.6.0-beta.1' : '';

    const checkedCount = pool.filter((s) => selected.has(s.id)).length;
    allBox.disabled = pool.length === 0;
    allBox.checked = pool.length > 0 && checkedCount === pool.length;
    allBox.indeterminate = checkedCount > 0 && checkedCount < pool.length;

    const readyList = submittableServers();
    summaryHint.textContent = `已勾选 ${checkedCount} / ${pool.length} 台，实际可升级 ${readyList.length} 台`;
    if (submitBtn) {
      submitBtn.textContent = readyList.length ? `开始升级（${readyList.length} 台）` : '暂无可升级目标';
      submitBtn.disabled = checkBtn.disabled || readyList.length === 0;
    }
    noteBtn.disabled = !firstNoteCandidate();
    readyBtn.disabled = checkBtn.disabled || !pool.some((s) => rowStatus(s).ready);
  }

  function drawTable() {
    fill(tbody, pool.map((s) => {
      const st = rowStatus(s);
      const box = h('input', {
        type: 'checkbox',
        checked: selected.has(s.id),
        'aria-label': `选择升级 ${s.name}`,
        onchange: () => {
          box.checked ? selected.add(s.id) : selected.delete(s.id);
          syncControls();
        },
      });
      const canNote = s.status?.state === 'online' && Boolean(st.target || s.status?.upgrade?.releaseNote);
      return h('tr', null,
        h('td', null, box),
        h('td', null, s.name, s.group && h('span', { class: 'muted' }, ` · ${s.group}`)),
        h('td', { class: 'num mono' }, s.status?.version || '-'),
        h('td', { class: 'num mono' }, st.target || '-'),
        h('td', null, h('span', { class: `badge ${st.cls}`, title: st.title || '' }, st.label)),
        h('td', { class: 'actions' }, canNote && h('button', {
          type: 'button',
          class: 'btn link',
          onclick: () => openUpgradeNoteModal(ctx, s, st.target || availableUpgrade(s.status?.upgrade)),
        }, '更新日志')));
    }));
    syncControls();
  }

  checkBtn.onclick = async () => {
    checkBtn.disabled = true;
    syncControls();
    try {
      const results = await api('POST', '/api/upgrade/check', { serverIds: pool.map((s) => s.id) });
      if (!body.isConnected) return;
      mergeUpgradeChecks(new Set([...pool, ...ctx.state.servers]), results);
      onRefreshed?.();
      drawTable();
      toast('已完成版本更新检查');
    } catch (error) {
      toast(error.message, true);
    } finally {
      checkBtn.disabled = false;
      syncControls();
    }
  };

  noteBtn.onclick = () => {
    const target = firstNoteCandidate();
    if (!target) return;
    openUpgradeNoteModal(ctx, target, resolveRowTarget(target) || availableUpgrade(target.status?.upgrade));
  };

  channelSel.onchange = drawTable;
  customInput.oninput = drawTable;

  const body = h('div', { class: 'ops-upgrade-dialog' },
    h('div', { class: 'toolbar' },
      h('span', { class: 'muted' }, '升级期间面板会重启并短暂不可用，已运行容器与网站不受影响。'),
      h('span', { class: 'spacer' }),
      checkBtn,
      readyBtn,
      noteBtn),
    h('div', { class: 'card ops-upgrade-table-wrap' },
      h('table', null,
        h('thead', null, h('tr', null, h('th', null, allBox), h('th', null, '服务器'), h('th', null, '当前版本'), h('th', null, '目标版本'), h('th', null, '状态'), h('th', null, '日志'))),
        tbody)),
    h('div', { class: 'ops-upgrade-controls' },
      field('升级通道', channelSel),
      customWrap,
      block('升级策略', h('div', null,
        check('滚动升级（逐台顺序执行，降低同时中断风险）', rollingBox),
        check('遇错停止（某台升级失败后跳过尚未开始的服务器）', stopOnErrorBox))),
      summaryHint));

  modal('批量升级 1Panel', body, [{
    label: '开始升级',
    disabled: true,
    init: (btn) => { submitBtn = btn; },
    onClick: async () => {
      const targets = submittableServers();
      if (!targets.length) throw new Error('请至少勾选一台可升级的服务器');
      const ch = channelSel.value;
      const customTarget = ch === 'custom' ? customInput.value.trim() : '';
      if (ch === 'custom' && !validVer(customTarget)) throw new Error('请输入有效的目标版本号（如 v2.5.2）');
      const plan = {
        serverIds: targets.map((s) => s.id),
        expectedVersions: Object.fromEntries(targets.map((s) => [s.id, resolveRowTarget(s)])),
        channel: ch === 'custom' ? 'auto' : ch,
        targetVersion: customTarget,
        rolling: rollingBox.checked,
        stopOnError: stopOnErrorBox.checked,
      };
      const summary = h('div', null,
        h('p', null, `共 ${targets.length} 台，${plan.rolling ? '按列表顺序逐台升级' : '并发升级'}，${plan.stopOnError ? '遇错跳过未开始的服务器' : '单台失败后继续'}。升级期间面板会重启。`),
        h('ol', { class: 'ops-import-list' }, targets.map((s) =>
          h('li', null, `${s.name} · ${s.status.version || '未知'} → ${plan.expectedVersions[s.id]}`))));
      if (!await ctx.confirmDialog('确认升级计划', summary, { label: '确认升级' })) return false;
      body.inert = true;
      try {
        const job = await api('POST', '/api/upgrade', plan);
        if (body.isConnected) location.hash = `#/jobs?job=${encodeURIComponent(job.id)}`;
      } finally {
        body.inert = false;
      }
    },
  }], { wide: true });

  drawTable();
}

// ---------- 2. 运维中心视图 ----------
const MAINT_TABS = [
  ['upgrade', '批量升级 1Panel'],
  ['inspect', '巡检与时间同步'],
  ['commands', '批量命令与模板'],
  ['ssl', 'SSL 证书巡检'],
  ['docker', 'Docker 资源清理'],
];

export function renderMaintenanceCenter(main, ctx) {
  const { h, fill, canWrite } = ctx;
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  let currentTab = MAINT_TABS.some(([id]) => id === query.get('tab')) ? query.get('tab') : 'upgrade';
  const focusServerId = query.get('server') || '';
  let tabCleanup = null;
  let disposed = false;

  const tabsEl = h('nav', { class: 'server-tabs ops-center-tabs', role: 'tablist', 'aria-label': '运维中心模块' });
  const contentEl = h('section', { class: 'ops-center-panel' });

  function syncUrl(tabId) {
    const next = new URLSearchParams(location.hash.split('?')[1] || '');
    next.set('tab', tabId);
    const qs = next.toString();
    history.replaceState(null, '', qs ? `#/maintenance?${qs}` : '#/maintenance');
  }

  function renderTabs() {
    fill(tabsEl, MAINT_TABS.map(([id, label]) => h('button', {
      type: 'button',
      role: 'tab',
      class: `ops-tab-btn${id === currentTab ? ' active' : ''}`,
      'aria-selected': String(id === currentTab),
      onclick: () => {
        if (id === currentTab) return;
        currentTab = id;
        syncUrl(id);
        renderTabs();
        mountTab();
      },
    }, label)));
  }

  function mountTab() {
    tabCleanup?.();
    tabCleanup = null;
    fill(contentEl);
    if (disposed) return;
    if (currentTab === 'upgrade') tabCleanup = renderUpgradeTab(contentEl, ctx, focusServerId);
    else if (currentTab === 'inspect') tabCleanup = renderInspectTab(contentEl, ctx, focusServerId);
    else if (currentTab === 'commands') tabCleanup = renderCommandsTab(contentEl, ctx, focusServerId);
    else if (currentTab === 'ssl') tabCleanup = renderSslTab(contentEl, ctx, focusServerId);
    else if (currentTab === 'docker') tabCleanup = renderDockerTab(contentEl, ctx, focusServerId);
  }

  fill(main,
    ctx.h('div', { class: 'page-heading' },
      h('div', null,
        h('h1', { class: 'page-title' }, '运维中心'),
        h('p', { class: 'page-description' }, '集中管理批量升级、健康与时钟巡检、命令模板、SSL 证书及 Docker 清理。')),
      h('div', { class: 'toolbar' },
        !canWrite() && h('span', { class: 'badge warn' }, '只读浏览'),
        h('a', { class: 'btn', href: '#/containers' }, '容器与编排'))),
    tabsEl,
    contentEl);

  renderTabs();
  mountTab();

  return () => {
    disposed = true;
    tabCleanup?.();
  };
}

// --- Tab 1: 批量升级矩阵 ---
function renderUpgradeTab(container, ctx, focusServerId) {
  const { h, fill, api, toast, busy, fmtTime, canWrite, serverHref, loadServers } = ctx;
  const selected = new Set(focusServerId ? [focusServerId] : ctx.state.selected);
  let onlyUpgradable = false;
  let disposed = false;

  const filterSel = h('select', { 'aria-label': '升级筛选', onchange: () => { onlyUpgradable = filterSel.value === 'upgradable'; draw(); } },
    h('option', { value: 'all' }, '全部服务器'),
    h('option', { value: 'upgradable' }, '仅看可升级'));
  const tableCard = h('div', { class: 'card' });
  const statusText = h('span', { class: 'muted', role: 'status' });
  const boxes = new Map();
  const allBox = h('input', {
    type: 'checkbox',
    'aria-label': '全选当前服务器',
    onchange: () => {
      for (const s of visibleServers()) allBox.checked ? selected.add(s.id) : selected.delete(s.id);
      syncChecks();
    },
  });
  const previewBtn = h('button', { type: 'button', class: 'btn', onclick: previewNote }, '预览更新日志');
  const openBtn = canWrite() ? h('button', {
    type: 'button',
    class: 'btn primary',
    disabled: true,
    onclick: () => {
      openUpgradeDialog(ctx, upgradeScope(), draw);
    },
  }, '打开批量升级') : null;

  function visibleServers() {
    return ctx.state.servers.filter((s) => {
      if (!onlyUpgradable) return true;
      const u = s.status?.upgrade;
      return s.status?.state === 'online' && Boolean(u?.newVersion || u?.latestVersion || u?.testVersion);
    });
  }

  function upgradeScope() {
    return visibleServers().filter((s) => (!selected.size || selected.has(s.id)) && s.status?.state === 'online');
  }

  function syncChecks() {
    const vis = visibleServers();
    for (const [id, box] of boxes) box.checked = selected.has(id);
    const checkedInVis = vis.filter((s) => selected.has(s.id)).length;
    allBox.disabled = vis.length === 0;
    allBox.checked = vis.length > 0 && checkedInVis === vis.length;
    allBox.indeterminate = checkedInVis > 0 && checkedInVis < vis.length;
    const count = upgradeScope().length;
    statusText.textContent = `显示 ${vis.length} / ${ctx.state.servers.length} 台 · 已选 ${checkedInVis} 台 · ${checkedInVis ? '所选' : '当前列表'}在线 ${count} 台`;
    if (openBtn) openBtn.disabled = count === 0;
  }

  function previewNote() {
    const pool = ctx.state.servers.filter((s) => selected.has(s.id));
    const list = pool.length ? pool : visibleServers();
    const target = list.find((s) => availableUpgrade(s.status?.upgrade) || s.status?.upgrade?.testVersion || s.status?.upgrade?.releaseNote);
    if (!target) return toast('当前所选或列表中暂无可用的版本更新信息');
    openUpgradeNoteModal(ctx, target, availableUpgrade(target.status?.upgrade) || target.status?.upgrade?.testVersion);
  }

  function verCell(value, highlight = false) {
    if (!value) return h('td', { class: 'muted' }, '-');
    return h('td', { class: 'num mono' }, highlight ? h('span', { class: 'badge warn' }, value) : h('span', { class: 'badge' }, value));
  }

  function draw() {
    if (disposed || !container.isConnected) return;
    boxes.clear();
    const list = visibleServers();
    const visibleIds = new Set(list.map((s) => s.id));
    for (const id of selected) if (!visibleIds.has(id)) selected.delete(id);
    const rows = list.map((s) => {
      const st = s.status || {};
      const up = st.upgrade || {};
      const on = st.state === 'online';
      const box = h('input', {
        type: 'checkbox',
        checked: selected.has(s.id),
        'aria-label': `选择 ${s.name}`,
        onchange: () => { box.checked ? selected.add(s.id) : selected.delete(s.id); syncChecks(); },
      });
      boxes.set(s.id, box);
      const anyVer = availableUpgrade(up) || up.testVersion;
      const canLog = on && Boolean(anyVer || up.releaseNote);
      return h('tr', null,
        h('td', null, box),
        h('td', null, h('a', { href: serverHref(s.id) }, s.name), h('div', { class: 'muted small' }, [s.group, s.url].filter(Boolean).join(' · '))),
        h('td', null, on ? h('span', { class: 'badge ok' }, '在线')
          : h('span', { class: `badge ${st.state === 'offline' ? 'bad' : ''}`, title: st.error || '' }, st.state === 'offline' ? '离线' : '待检查'),
          up.error && h('div', { class: 'muted small error', title: up.error }, up.error)),
        h('td', { class: 'num mono' }, st.version || '-'),
        verCell(up.newVersion, Boolean(up.newVersion)),
        verCell(up.latestVersion, Boolean(up.latestVersion && up.latestVersion !== up.newVersion)),
        verCell(up.testVersion, false),
        h('td', { class: 'num muted' }, fmtTime(up.checkedAt)),
        h('td', { class: 'actions' }, canLog && h('button', {
          type: 'button',
          class: 'btn link',
          onclick: () => openUpgradeNoteModal(ctx, s, anyVer),
        }, '更新日志')));
    });

    fill(tableCard, h('table', { class: 'ops-matrix-table' },
      h('thead', null, h('tr', null,
        h('th', null, allBox),
        h('th', null, '服务器'),
        h('th', null, '状态'),
        h('th', null, '当前版本'),
        h('th', null, '分支推荐 (new)'),
        h('th', null, '最新稳定 (latest)'),
        h('th', null, '测试版 (test)'),
        h('th', null, '检查时间'),
        h('th', null, '操作'))),
      h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colSpan: 9, class: 'empty' }, onlyUpgradable ? '暂无检测到可升级的服务器，可点击「检查更新」或切换查看全部' : '暂无服务器')))));
    syncChecks();
  }

  fill(container,
    h('div', { class: 'toolbar' },
      filterSel,
      statusText,
      h('span', { class: 'spacer' }),
      h('button', {
        type: 'button',
        class: 'btn',
        onclick: busy(async () => {
          const results = await api('POST', '/api/upgrade/check', {});
          if (disposed) return;
          mergeUpgradeChecks(ctx.state.servers, results);
          draw();
          toast('已完成全部服务器更新检查');
        }),
      }, '检查更新'),
      previewBtn,
      openBtn),
    tableCard);

  loadServers().then(draw).catch((error) => {
    if (!disposed && container.isConnected) fill(tableCard, h('div', { class: 'empty error' }, error.message));
  });
  return () => { disposed = true; };
}

// --- Tab 2: 巡检与时间同步 ---
function renderInspectTab(container, ctx, focusServerId) {
  const { h, fill, api, toast, busy, confirmDialog, fmtUptime, canWrite, serverHref, loadServers } = ctx;
  const selected = new Set(focusServerId ? [focusServerId] : ctx.state.selected);
  let disposed = false;
  let running = false;

  const search = h('input', { type: 'search', placeholder: '搜索名称 / 分组 / 地址', 'aria-label': '搜索巡检目标', oninput: draw });
  const count = h('strong');
  const selectedNames = h('div', { class: 'maintenance-targets', role: 'status', 'aria-live': 'polite' });
  const tableCard = h('div', { class: 'card' });
  const resultArea = h('div', { class: 'ops-inspect-results', 'aria-live': 'polite' });
  const boxes = new Map();
  const all = h('input', {
    type: 'checkbox',
    'aria-label': '选择当前显示的全部运维目标',
    onchange: () => {
      for (const s of visible()) all.checked ? selected.add(s.id) : selected.delete(s.id);
      syncSelection();
    },
  });

  const resBtn = h('button', { type: 'button', class: 'btn', disabled: true, onclick: busy(() => runInspect('resources')) }, '资源巡检');
  const timeBtn = h('button', { type: 'button', class: 'btn', disabled: true, onclick: busy(() => runInspect('time')) }, '连接 / 时钟巡检');
  const syncBtn = canWrite() ? h('button', { type: 'button', class: 'btn danger', disabled: true, onclick: busy(runTimeSync) }, '同步时间') : null;
  const dialogBtn = h('button', {
    type: 'button',
    class: 'btn small',
    disabled: true,
    onclick: () => ctx.maintenanceDialog(ctx.state.servers.filter((s) => selected.has(s.id))),
  }, '弹窗视图');

  function visible() {
    const q = search.value.trim().toLowerCase();
    return ctx.state.servers.filter((s) => [s.name, s.group, s.url, s.status?.hostname]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  }

  function syncSelection() {
    const targets = ctx.state.servers.filter((s) => selected.has(s.id));
    for (const [id, box] of boxes) box.checked = selected.has(id);
    all.checked = boxes.size > 0 && [...boxes.keys()].every((id) => selected.has(id));
    all.indeterminate = !all.checked && [...boxes.keys()].some((id) => selected.has(id));
    all.disabled = boxes.size === 0;
    count.textContent = `已选择 ${targets.length} 台服务器`;
    const none = targets.length === 0;
    resBtn.disabled = timeBtn.disabled = dialogBtn.disabled = none || running;
    if (syncBtn) syncBtn.disabled = none || running;
    fill(selectedNames, targets.length
      ? h('p', null, '本次巡检目标：', targets.map((s) => s.name).join('、'))
      : h('p', { class: 'muted' }, '勾选下方服务器以选择巡检或时间同步目标。离线服务器也可选择，执行后逐台显示结果。'));
  }

  function clockErrNode(message) {
    const ntpTimeout = !String(message).includes('连续两次未收到 NTP 响应') && /read udp.*i\/o timeout/i.test(String(message));
    return h('div', null, h('span', { class: 'error' }, message), ntpTimeout && h('p', { class: 'muted small' },
      '面板查询 NTP 的 UDP 连接超时，请检查到 NTP 服务器的 UDP 123 端口可达性并核对配置。'));
  }

  async function runInspect(kind) {
    const targets = ctx.state.servers.filter((s) => selected.has(s.id));
    if (!targets.length || running) return;
    const serverIds = targets.map((s) => s.id);
    running = true;
    syncSelection();
    fill(resultArea, h('div', { class: 'card empty muted' }, kind === 'resources' ? '正在逐台检查服务器资源…' : '正在逐台检查连接与时钟…'));
    try {
      if (kind === 'resources') {
        const results = await api('POST', '/api/maintenance/resources', { serverIds });
        if (disposed || !resultArea.isConnected) return;
        const pct = (v) => v == null ? '-' : `${Number(v).toFixed(1)}%`;
        fill(resultArea, h('div', { class: 'card' },
          h('div', { class: 'ops-card-head' }, h('strong', null, '资源巡检结果'), h('span', { class: 'muted small' }, `共 ${results.length} 台`)),
          h('table', null,
            h('thead', null, h('tr', null, ['服务器', '结果', 'CPU', '内存', '最高磁盘占用', '运行时长'].map((t) => h('th', null, t)))),
            h('tbody', null, results.map((item) => h('tr', null,
              h('td', null, item.name),
              h('td', null, item.error ? h('span', { class: 'error' }, item.error) : h('span', { class: 'badge ok' }, '检查成功')),
              h('td', { class: 'num' }, pct(item.result?.cpu)),
              h('td', { class: 'num' }, pct(item.result?.memPercent)),
              h('td', { class: 'num' }, pct(item.result?.diskPercent)),
              h('td', null, fmtUptime(item.result?.uptime))))))));
      } else {
        const results = await api('POST', '/api/maintenance/time/check', { serverIds });
        if (disposed || !resultArea.isConnected) return;
        fill(resultArea, h('div', { class: 'card' },
          h('div', { class: 'ops-card-head' }, h('strong', null, '连接 / 时钟巡检结果'), h('span', { class: 'muted small' }, `共 ${results.length} 台`)),
          h('table', null,
            h('thead', null, h('tr', null, ['服务器', '结果', '服务器时间', '时区', '时钟偏差（秒）', 'NTP 服务器'].map((t) => h('th', null, t)))),
            h('tbody', null, results.map((item) => h('tr', null,
              h('td', null, item.name),
              h('td', null, item.error ? clockErrNode(item.error) : h('span', { class: 'badge ok' }, '检查成功')),
              h('td', { class: 'mono' }, item.result?.time ?? '-'),
              h('td', null, item.result?.timeZone || '-'),
              h('td', { class: 'num' }, item.result?.offsetSeconds ?? '-'),
              h('td', { class: 'mono' }, item.result?.ntpSite || '-')))))));
      }
    } catch (error) {
      if (!disposed && resultArea.isConnected) fill(resultArea, h('div', { class: 'banner error', role: 'alert' }, error.message));
    } finally {
      running = false;
      if (!disposed) syncSelection();
    }
  }

  async function runTimeSync() {
    const targets = ctx.state.servers.filter((s) => selected.has(s.id));
    if (!targets.length || running) return;
    if (!await confirmDialog('同步系统时间',
      `时间同步将使用各服务器当前配置的 NTP 服务器，修改 ${targets.length} 台服务器（${targets.map((t) => t.name).join('、')}）的系统时钟。确定继续吗？`,
      { danger: true, label: `同步 ${targets.length} 台` })) return;
    running = true;
    syncSelection();
    try {
      const job = await api('POST', '/api/maintenance/time/sync', { serverIds: targets.map((s) => s.id) });
      location.hash = `#/jobs?job=${encodeURIComponent(job.id)}`;
    } catch (error) {
      if (!disposed) toast(error.message, true);
    } finally {
      running = false;
      if (!disposed) syncSelection();
    }
  }

  function draw() {
    if (disposed || !container.isConnected) return;
    const ids = new Set(ctx.state.servers.map((s) => s.id));
    for (const id of selected) if (!ids.has(id)) selected.delete(id);
    boxes.clear();
    const rows = visible().map((s) => {
      const box = h('input', {
        type: 'checkbox',
        'aria-label': `运维目标 ${s.name}`,
        checked: selected.has(s.id),
        onchange: () => { box.checked ? selected.add(s.id) : selected.delete(s.id); syncSelection(); },
      });
      boxes.set(s.id, box);
      return h('tr', null,
        h('td', null, box),
        h('td', null, h('a', { href: serverHref(s.id) }, s.name), h('div', { class: 'muted small' }, s.url)),
        h('td', null, s.group || '未分组'),
        h('td', null, h('span', { class: `badge ${s.status?.state === 'online' ? 'ok' : s.status?.state === 'offline' ? 'bad' : ''}` },
          s.status?.state === 'online' ? '在线' : s.status?.state === 'offline' ? '离线' : '待检查')));
    });
    fill(tableCard, h('table', null,
      h('thead', null, h('tr', null, h('th', null, all), h('th', null, '服务器'), h('th', null, '分组'), h('th', null, '连接状态'))),
      h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colSpan: 4, class: 'empty' }, '没有匹配的服务器')))));
    syncSelection();
  }

  fill(container,
    h('div', { class: 'toolbar' },
      search,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', onclick: busy(async () => { await loadServers(); draw(); toast('服务器列表已刷新'); }) }, '刷新服务器列表')),
    h('div', { class: 'selection-bar' },
      count,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn small', onclick: () => { selected.clear(); syncSelection(); } }, '取消选择'),
      dialogBtn,
      resBtn,
      timeBtn,
      syncBtn),
    selectedNames,
    resultArea,
    tableCard);

  loadServers().then(draw).catch((error) => {
    if (!disposed && container.isConnected) fill(tableCard, h('div', { class: 'empty error' }, error.message));
  });
  return () => { disposed = true; };
}

// --- Tab 3: 批量命令与模板 ---
const TEMPLATE_CATEGORIES = ['全部', '系统补丁', '巡检', '清理', '服务', '自定义'];

function renderCommandsTab(container, ctx, focusServerId) {
  const { h, fill, api, toast, busy, modal, confirmDialog, field, block, check, showJob, canWrite, loadServers } = ctx;
  let templates = [];
  let category = '全部';
  let activeMode = 'template'; // 'template' | 'free'
  let activeId = null;
  let disposed = false;

  const picker = serverPickerInline(ctx, focusServerId ? [focusServerId] : [...ctx.state.selected]);
  const catBar = h('div', { class: 'toolbar ops-cmd-cats' });
  const tplList = h('div', { class: 'ops-tpl-list' });
  const detailCard = h('div', { class: 'card ops-cmd-detail' });

  function serverPickerInline(_, preselect) {
    const online = ctx.state.servers.filter((s) => s.status?.state === 'online');
    const pre = new Set(preselect);
    const boxes = online.map((s) => h('input', { type: 'checkbox', value: s.id, checked: pre.has(s.id) }));
    const all = h('input', { type: 'checkbox', onchange: () => boxes.forEach((b) => (b.checked = all.checked)) });
    const syncAll = () => {
      const checked = boxes.filter((b) => b.checked).length;
      all.checked = boxes.length > 0 && checked === boxes.length;
      all.indeterminate = checked > 0 && checked < boxes.length;
    };
    boxes.forEach((b) => b.addEventListener('change', syncAll));
    syncAll();
    const el = h('div', { class: 'picker' },
      online.length
        ? [h('label', { class: 'head' }, all, `全选（${online.length} 台在线）`),
          online.map((s, i) => h('label', null, boxes[i], s.name, s.group && h('span', { class: 'muted' }, ` · ${s.group}`)))]
        : h('div', { class: 'muted' }, '没有在线的服务器'));
    return { el, value: () => boxes.filter((b) => b.checked).map((b) => b.value), refresh: () => serverPickerInline(ctx, preselect) };
  }

  let currentPicker = picker;

  function drawCategories() {
    fill(catBar,
      TEMPLATE_CATEGORIES.map((c) => h('button', {
        type: 'button',
        class: `btn small${activeMode === 'template' && category === c ? ' primary' : ''}`,
        onclick: () => { activeMode = 'template'; category = c; drawCategories(); drawList(); drawDetail(); },
      }, c)),
      h('button', {
        type: 'button',
        class: `btn small${activeMode === 'free' ? ' primary' : ''}`,
        onclick: () => { activeMode = 'free'; drawCategories(); drawList(); drawDetail(); },
      }, '自由输入脚本'),
      h('span', { class: 'spacer' }),
      canWrite() && h('button', { type: 'button', class: 'btn small primary', onclick: () => openTemplateEditor(null) }, '+ 新建模板'));
  }

  function filteredTemplates() {
    return templates.filter((t) => category === '全部' || (t.category || '自定义') === category);
  }

  function drawList() {
    const items = filteredTemplates();
    if (activeMode === 'template' && items.length && !items.some((t) => t.id === activeId)) activeId = items[0].id;
    fill(tplList, items.length ? items.map((t) => h('button', {
      type: 'button',
      class: `ops-tpl-item${activeMode === 'template' && t.id === activeId ? ' active' : ''}`,
      onclick: () => { activeMode = 'template'; activeId = t.id; drawCategories(); drawList(); drawDetail(); },
    },
    h('div', { class: 'ops-tpl-head' },
      h('strong', null, t.name),
      h('div', { class: 'ops-tpl-badges' },
        t.dangerous && h('span', { class: 'badge bad' }, '高危'),
        h('span', { class: 'badge' }, t.category || '自定义'),
        !t.builtin && h('span', { class: 'badge ok' }, '自定义'))),
    t.description && h('div', { class: 'muted small' }, t.description)))
      : h('div', { class: 'empty' }, '该分类下暂无模板'));
  }

  function openTemplateEditor(sourceTpl, isEdit = false, presetScript = '', presetTimeout = 600) {
    const nameInput = h('input', { type: 'text', value: isEdit ? sourceTpl.name : sourceTpl ? `${sourceTpl.name} - 副本` : '', maxLength: 60, required: true });
    const catInput = h('input', { type: 'text', value: sourceTpl?.category || '自定义', maxLength: 30, placeholder: '系统补丁 / 巡检 / 清理 / 服务 / 自定义' });
    const descInput = h('input', { type: 'text', value: sourceTpl?.description || '', maxLength: 300, placeholder: '可选说明' });
    const timeoutInput = h('input', { type: 'number', min: 10, max: 7200, value: sourceTpl?.timeoutSec || presetTimeout || 600 });
    const dangerousBox = h('input', { type: 'checkbox', checked: !!sourceTpl?.dangerous });
    const scriptInput = h('textarea', { rows: 8, value: sourceTpl?.script ?? presetScript, placeholder: '输入 Shell 脚本，参数占位符写法：{{param_key}}' });
    const paramRows = [];
    const paramListEl = h('div', { class: 'ops-param-editor-list' });

    function addParamRow(p = {}) {
      const keyInput = h('input', { type: 'text', value: p.key || '', placeholder: '参数名 (如 dir)', maxLength: 40 });
      const labelInput = h('input', { type: 'text', value: p.label || '', placeholder: '标签 (如 统计目录)', maxLength: 100 });
      const defInput = h('input', { type: 'text', value: p.default || '', placeholder: '默认值', maxLength: 200 });
      const optsStr = Array.isArray(p.options) ? p.options.map((o) => o.value).join(',') : String(p.options || '');
      const optsInput = h('input', { type: 'text', value: optsStr, placeholder: '可选项(逗号分隔，可选)' });
      const row = { keyInput, labelInput, defInput, optsInput, removed: false };
      const el = h('div', { class: 'ops-param-row' },
        keyInput, labelInput, defInput, optsInput,
        h('button', { type: 'button', class: 'btn small danger', onclick: () => { row.removed = true; el.remove(); } }, '移除'));
      paramRows.push(row);
      paramListEl.append(el);
    }
    (sourceTpl?.params || []).forEach(addParamRow);

    modal(isEdit ? '编辑自定义模板' : '新建自定义模板', h('div', null,
      h('div', { class: 'grid2' }, field('模板名称', nameInput), field('分类', catInput)),
      h('div', { class: 'grid2' }, field('描述', descInput), field('超时秒数（10~7200）', timeoutInput)),
      check('标记为高危操作（执行前强制弹出二次确认）', dangerousBox),
      field('Shell 脚本', scriptInput, '脚本中可通过 {{参数名}} 引用下方定义的参数（自动按 Shell 单引号转义）'),
      block('模板参数定义', h('div', null,
        paramListEl,
        h('button', { type: 'button', class: 'btn small', onclick: () => addParamRow() }, '+ 添加参数')))),
    [{
      label: isEdit ? '保存模板' : '创建模板',
      onClick: async () => {
        const params = paramRows.filter((r) => !r.removed).map((r) => ({
          key: r.keyInput.value.trim(),
          label: r.labelInput.value.trim(),
          default: r.defInput.value.trim(),
          options: r.optsInput.value.trim(),
        })).filter((p) => p.key || p.label || p.default || p.options);
        const payload = {
          name: nameInput.value.trim(),
          category: catInput.value.trim() || '自定义',
          description: descInput.value.trim(),
          timeoutSec: Number(timeoutInput.value) || 600,
          dangerous: dangerousBox.checked,
          script: scriptInput.value,
          params,
        };
        const saved = isEdit
          ? await api('PUT', `/api/templates/${encodeURIComponent(sourceTpl.id)}`, payload)
          : await api('POST', '/api/templates', payload);
        await reloadTemplates(saved.id);
        toast(isEdit ? '模板已更新' : '自定义模板已创建');
      },
    }], { wide: true });
  }

  function drawDetail() {
    if (disposed || !container.isConnected) return;
    if (activeMode === 'free') {
      const scriptInput = h('textarea', { rows: 9, placeholder: '#!/bin/sh\nuptime\ndf -h', spellcheck: false, 'aria-label': '自由 Shell 脚本' });
      const timeoutInput = h('input', { type: 'number', min: 10, max: 7200, value: 600, 'aria-label': '超时秒数' });
      fill(detailCard,
        h('div', { class: 'ops-card-head' },
          h('div', null, h('strong', null, '自由输入脚本'), h('span', { class: 'badge warn' }, '临时脚本')),
          canWrite() && h('button', {
            type: 'button',
            class: 'btn small',
            onclick: () => openTemplateEditor(null, false, scriptInput.value, Number(timeoutInput.value) || 600),
          }, '保存为自定义模板')),
        h('p', { class: 'banner' }, '自由脚本模式：将在所选在线服务器上创建并触发一次性临时任务执行脚本，请仔细核对命令影响范围。'),
        field('Shell 脚本内容', scriptInput),
        h('div', { class: 'grid2' }, field('超时秒数（10~7200）', timeoutInput)),
        block('目标在线服务器', currentPicker.el),
        canWrite()
          ? h('div', { class: 'toolbar' },
            h('span', { class: 'spacer' }),
            h('button', {
              type: 'button',
              class: 'btn danger',
              onclick: busy(async () => {
                const serverIds = currentPicker.value();
                if (!serverIds.length) throw new Error('请至少选择一台在线服务器');
                const script = scriptInput.value;
                if (!script.trim()) throw new Error('脚本内容不能为空');
                if (!await confirmDialog('确认执行自由脚本', `即将在 ${serverIds.length} 台在线服务器上执行该脚本，是否继续？`, { danger: true, label: '确认执行' })) return;
                const job = await api('POST', '/api/commands/run', { serverIds, script, timeoutSec: Number(timeoutInput.value) || 600 });
                showJob(job);
              }),
            }, '执行命令'))
          : h('p', { class: 'muted' }, '当前为只读模式，不能执行批量命令。'));
      return;
    }

    const tpl = templates.find((t) => t.id === activeId);
    if (!tpl) {
      fill(detailCard, h('div', { class: 'empty' }, '请从左侧选择一个命令模板，或切换到「自由输入脚本」。'));
      return;
    }
    const paramInputs = new Map();
    const paramNodes = (tpl.params || []).map((p) => {
      let input;
      if (Array.isArray(p.options) && p.options.length) {
        input = h('select', { 'aria-label': p.label || p.key },
          p.options.map((o) => h('option', { value: o.value, selected: o.value === p.default }, o.label || o.value)));
        if (p.default != null) input.value = p.default;
      } else {
        input = h('input', { type: 'text', value: p.default ?? '', 'aria-label': p.label || p.key });
      }
      paramInputs.set(p.key, input);
      return field(p.label || p.key, input);
    });
    const timeoutInput = h('input', { type: 'number', min: 10, max: 7200, value: tpl.timeoutSec || 600, 'aria-label': '超时秒数' });

    fill(detailCard,
      h('div', { class: 'ops-card-head' },
        h('div', null,
          h('strong', null, tpl.name), ' ',
          h('span', { class: 'badge' }, tpl.category || '自定义'), ' ',
          h('span', { class: `badge ${tpl.builtin ? '' : 'ok'}` }, tpl.builtin ? '内置模板' : '自定义模板')),
        canWrite() && h('div', { class: 'actions' },
          h('button', { type: 'button', class: 'btn small', onclick: () => openTemplateEditor(tpl, false) }, '复制'),
          !tpl.builtin && h('button', { type: 'button', class: 'btn small', onclick: () => openTemplateEditor(tpl, true) }, '编辑'),
          !tpl.builtin && h('button', {
            type: 'button',
            class: 'btn small danger',
            onclick: busy(async () => {
              if (!await confirmDialog('删除模板', `确定删除自定义模板“${tpl.name}”吗？`, { danger: true, label: '删除' })) return;
              await api('DELETE', `/api/templates/${encodeURIComponent(tpl.id)}`);
              await reloadTemplates();
              toast('模板已删除');
            }),
          }, '删除'))),
      tpl.description && h('p', { class: 'muted' }, tpl.description),
      tpl.dangerous && h('p', { class: 'banner' }, '危险操作提示：此模板标记为高危操作，执行前请务必核对目标服务器与参数。'),
      paramNodes.length ? h('div', { class: 'ops-tpl-params' }, paramNodes) : h('p', { class: 'muted small' }, '该模板无需参数。'),
      h('div', { class: 'grid2' }, field('超时秒数（10~7200）', timeoutInput)),
      h('details', { class: 'ops-script-fold' },
        h('summary', null, '查看模板脚本内容'),
        h('pre', { class: 'server-text-preview mono' }, tpl.script || '')),
      block('目标在线服务器', currentPicker.el),
      canWrite()
        ? h('div', { class: 'toolbar' },
          h('span', { class: 'spacer' }),
          h('button', {
            type: 'button',
            class: `btn ${tpl.dangerous ? 'danger' : 'primary'}`,
            onclick: busy(async () => {
              const serverIds = currentPicker.value();
              if (!serverIds.length) throw new Error('请至少选择一台在线服务器');
              if (tpl.dangerous && !await confirmDialog('确认执行高危命令',
                `即将在 ${serverIds.length} 台在线服务器上执行“${tpl.name}”，确定继续吗？`,
                { danger: true, label: '确认执行' })) return;
              const params = Object.fromEntries([...paramInputs].map(([k, el]) => [k, el.value]));
              const job = await api('POST', '/api/commands/run', {
                serverIds,
                templateId: tpl.id,
                params,
                timeoutSec: Number(timeoutInput.value) || tpl.timeoutSec || 600,
              });
              showJob(job);
            }),
          }, '执行命令'))
        : h('p', { class: 'muted' }, '当前为只读模式，不能执行批量命令。'));
  }

  async function reloadTemplates(selectId = null) {
    templates = await api('GET', '/api/templates');
    if (disposed || !container.isConnected) return;
    if (selectId) {
      activeMode = 'template';
      activeId = selectId;
      category = '全部';
    }
    drawCategories();
    drawList();
    drawDetail();
  }

  fill(container,
    catBar,
    h('div', { class: 'ops-commands-layout' },
      h('div', { class: 'card ops-cmd-sidebar' }, tplList),
      detailCard));

  Promise.all([loadServers(), api('GET', '/api/templates')])
    .then(([, tpls]) => {
      if (disposed || !container.isConnected) return;
      currentPicker = serverPickerInline(ctx, focusServerId ? [focusServerId] : [...ctx.state.selected]);
      templates = tpls || [];
      drawCategories();
      drawList();
      drawDetail();
    })
    .catch((error) => {
      if (!disposed && container.isConnected) fill(detailCard, h('div', { class: 'empty error' }, error.message));
    });

  return () => { disposed = true; };
}

// --- Tab 4: SSL 证书巡检 ---
function isSslError(item) {
  const st = String(item.status || '').toLowerCase();
  if (item.message) return true;
  if (['error', 'failed', 'applyerror', 'timeout'].includes(st)) return true;
  return Boolean(st) && !['applied', 'ready', 'valid', 'success', 'normal', 'enable', 'wait', 'waiting', 'expired'].includes(st);
}
function isSslExpired(item) {
  return String(item.status || '').toLowerCase() === 'expired' || (item.daysLeft !== null && item.daysLeft < 0);
}
function isSslExpiring30(item) {
  return isSslExpired(item) || (item.daysLeft !== null && item.daysLeft <= 30);
}

function renderSslTab(container, ctx, focusServerId) {
  const { h, fill, api, toast, busy, confirmDialog, fmtTime, canWrite, serverHref, loadServers } = ctx;
  let scope = focusServerId || 'all';
  let statusFilter = 'all';
  let activeStat = 'all';
  let groups = [];
  let reqSeq = 0;
  let disposed = false;
  const selected = new Map(); // key: `${serverId}\0${ssl.id}` -> { serverId, sslId, domain }
  const boxes = new Map();

  const statsEl = h('div', { class: 'stats server-summary' });
  const serverSel = h('select', { 'aria-label': '筛选服务器', onchange: () => { scope = serverSel.value; void reload(); } });
  const domainInput = h('input', { type: 'search', placeholder: '搜索主域名或附加域名', 'aria-label': '搜索域名', oninput: drawTable });
  const filterSel = h('select', { 'aria-label': '证书状态筛选', onchange: () => { statusFilter = filterSel.value; activeStat = statusFilter; drawTable(); } },
    h('option', { value: 'all' }, '全部状态'),
    h('option', { value: 'expiring' }, '30天内到期或已过期'),
    h('option', { value: 'error' }, '异常'));
  const tableCard = h('div', { class: 'card' });
  const selBar = h('div', { class: 'selection-bar' });
  const selLabel = h('span', { class: 'muted', role: 'status' });
  const renewBtn = canWrite() ? h('button', { type: 'button', class: 'btn primary', disabled: true, onclick: busy(() => renewSelected()) }, '批量续签证书') : null;
  const allBox = h('input', {
    type: 'checkbox',
    'aria-label': '选择当前显示的全部证书',
    onchange: () => {
      for (const { key, payload } of visibleRows()) allBox.checked ? selected.set(key, payload) : selected.delete(key);
      syncSelection();
    },
  });

  function allItems() {
    return groups.flatMap((g) => (g.items || []).map((item) => ({
      group: g,
      item,
      key: `${g.serverId}\0${item.id}`,
      payload: { serverId: g.serverId, sslId: item.id, domain: item.primaryDomain || '' },
    })));
  }

  function visibleRows() {
    const q = domainInput.value.trim().toLowerCase();
    return allItems().filter(({ item }) => {
      if (statusFilter === 'expiring' && !isSslExpiring30(item)) return false;
      if (statusFilter === 'error' && !isSslError(item)) return false;
      if (!q) return true;
      return [item.primaryDomain, item.domains, item.description, item.organization].some((v) => String(v || '').toLowerCase().includes(q));
    });
  }

  function syncSelection() {
    const vis = visibleRows();
    const visKeys = new Set(vis.map((r) => r.key));
    for (const k of selected.keys()) if (!visKeys.has(k)) selected.delete(k);
    for (const [k, box] of boxes) box.checked = selected.has(k);
    allBox.disabled = vis.length === 0;
    allBox.checked = vis.length > 0 && selected.size === vis.length;
    allBox.indeterminate = selected.size > 0 && !allBox.checked;
    selBar.classList.toggle('has-selection', selected.size > 0);
    selLabel.textContent = selected.size ? `已选择 ${selected.size} 张证书（当前显示 ${vis.length} 张）` : `当前显示 ${vis.length} 张证书`;
    if (renewBtn) {
      renewBtn.disabled = selected.size === 0;
      renewBtn.textContent = selected.size ? `批量续签证书（${selected.size}）` : '批量续签证书';
    }
  }

  async function renewSelected(singleTargets = null) {
    const targets = singleTargets || [...selected.values()];
    if (!targets.length) return;
    if (!await confirmDialog('续签 SSL 证书',
      `确定为以下 ${targets.length} 张证书发起续签吗？\n${targets.slice(0, 6).map((t) => t.domain || `#${t.sslId}`).join('、')}${targets.length > 6 ? ' 等' : ''}`,
      { label: '开始续签' })) return;
    const job = await api('POST', '/api/ssl/renew', { targets });
    location.hash = `#/jobs?job=${encodeURIComponent(job.id)}`;
  }

  function daysBadge(item) {
    const d = item.daysLeft;
    if (d === null || d === undefined) return h('span', { class: 'badge' }, '未知');
    if (d < 0) return h('span', { class: 'badge bad' }, `已过期 ${Math.abs(d)} 天`);
    if (d <= 14) return h('span', { class: 'badge bad' }, `剩 ${d} 天`);
    if (d <= 30) return h('span', { class: 'badge warn' }, `剩 ${d} 天`);
    return h('span', { class: 'badge ok' }, `剩 ${d} 天`);
  }

  function drawStats() {
    const items = allItems().map((x) => x.item);
    const expired = items.filter(isSslExpired).length;
    const due14 = items.filter((it) => it.daysLeft !== null && it.daysLeft >= 0 && it.daysLeft <= 14).length;
    const errored = items.filter(isSslError).length;
    const cards = [
      ['all', '证书总数', items.length, '', 'all'],
      ['expired', '已过期', expired, expired ? 'bad' : '', 'expiring'],
      ['due14', '14 天内到期', due14, due14 ? 'warn' : '', 'expiring'],
      ['error', '异常', errored, errored ? 'bad' : '', 'error'],
    ];
    fill(statsEl, cards.map(([statKey, label, val, cls, targetFilter]) => h('button', {
      type: 'button',
      class: 'stat',
      'aria-pressed': String(activeStat === statKey),
      onclick: () => { activeStat = statKey; statusFilter = targetFilter; filterSel.value = targetFilter; drawTable(); },
    }, h('span', { class: 'label' }, label), h('span', { class: `value ${cls}` }, val))));
  }

  function drawTable() {
    if (disposed || !container.isConnected) return;
    boxes.clear();
    drawStats();
    const errors = groups.filter((g) => g.error);
    const rows = visibleRows().map(({ group, item, key, payload }) => {
      const box = h('input', {
        type: 'checkbox',
        checked: selected.has(key),
        'aria-label': `选择证书 ${item.primaryDomain || item.id}`,
        onchange: () => { box.checked ? selected.set(key, payload) : selected.delete(key); syncSelection(); },
      });
      boxes.set(key, box);
      const extraDomains = String(item.domains || '').split(/[,;\s]+/).map((s) => s.trim()).filter((d) => d && d !== item.primaryDomain);
      const err = isSslError(item);
      const exp = isSslExpired(item);
      return h('tr', null,
        canWrite() && h('td', null, box),
        h('td', null, h('a', { href: serverHref(group.serverId) }, group.serverName)),
        h('td', null,
          h('div', { class: 'mono' }, item.primaryDomain || '-'),
          extraDomains.length > 0 && h('div', { class: 'muted small', title: extraDomains.join('\n') }, `+${extraDomains.length} 个附加域名`),
          item.description && h('div', { class: 'muted small' }, item.description)),
        h('td', null,
          h('div', null, item.provider || '-'),
          item.organization && h('div', { class: 'muted small' }, item.organization)),
        h('td', null,
          h('span', { class: `badge ${err || exp ? 'bad' : 'ok'}` }, item.status || (err ? '异常' : '正常')),
          item.message && h('div', { class: 'error small ops-ssl-msg', title: item.message }, item.message)),
        h('td', null, item.autoRenew ? h('span', { class: 'badge ok' }, '自动') : h('span', { class: 'badge' }, '手动')),
        h('td', null, daysBadge(item), h('div', { class: 'muted small mono' }, fmtTime(item.expireDate))),
        canWrite() && h('td', { class: 'actions' }, h('button', {
          type: 'button',
          class: 'btn link',
          onclick: busy(() => renewSelected([payload])),
        }, '续签')));
    });
    const colSpan = canWrite() ? 8 : 6;
    fill(tableCard,
      errors.length > 0 && h('div', { class: 'banner' }, errors.map((g) => h('div', null, `${g.serverName}：${g.error}`))),
      h('table', { class: 'ops-ssl-table' },
        h('thead', null, h('tr', null,
          canWrite() && h('th', null, allBox),
          h('th', null, '服务器'),
          h('th', null, '域名'),
          h('th', null, '颁发方式 / 机构'),
          h('th', null, '状态'),
          h('th', null, '自动续签'),
          h('th', null, '到期与剩余天数'),
          canWrite() && h('th', null, '操作'))),
        h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colSpan, class: 'empty' }, '暂无符合条件的 SSL 证书')))));
    syncSelection();
  }

  async function reload() {
    const seq = ++reqSeq;
    fill(tableCard, h('div', { class: 'empty' }, '正在巡检各服务器 SSL 证书…'));
    try {
      const qs = new URLSearchParams({ server: scope });
      if (domainInput.value.trim()) qs.set('domain', domainInput.value.trim());
      const res = await api('GET', `/api/ssl?${qs}`);
      if (disposed || seq !== reqSeq || !container.isConnected) return;
      groups = res || [];
      drawTable();
    } catch (error) {
      if (!disposed && seq === reqSeq && container.isConnected) {
        fill(tableCard, h('div', { class: 'empty error' }, error.message));
      }
    }
  }

  fill(container,
    statsEl,
    h('form', { class: 'toolbar server-filters', onsubmit: (e) => { e.preventDefault(); void reload(); } },
      serverSel,
      domainInput,
      filterSel,
      h('span', { class: 'spacer' }),
      h('button', { type: 'submit', class: 'btn' }, '查询 / 刷新')),
    h('div', { class: 'selection-bar', hidden: !canWrite() },
      selLabel,
      h('span', { class: 'spacer' }),
      renewBtn),
    tableCard);

  loadServers().then(() => {
    if (disposed || !container.isConnected) return;
    fill(serverSel, h('option', { value: 'all' }, '全部服务器'),
      ctx.state.servers.map((s) => h('option', { value: s.id }, s.name)));
    if (!ctx.state.servers.some((s) => s.id === scope)) scope = 'all';
    serverSel.value = scope;
    void reload();
  }).catch((error) => {
    if (!disposed && container.isConnected) fill(tableCard, h('div', { class: 'empty error' }, error.message));
  });

  return () => { disposed = true; reqSeq++; };
}

// --- Tab 5: Docker 资源清理 ---
const PRUNE_META = [
  ['image', '未使用镜像（image）', '清理未被容器使用的镜像。默认仅移除悬空镜像（<none>），若勾选下方开关则会一并清理所有未被容器引用的带标签镜像。', false],
  ['container', '已停止容器（container）', '清理所有处于已停止（Exited / Created）状态的容器，不会影响正在运行的容器。', false],
  ['buildcache', '构建缓存（buildcache）', '清理 Docker 构建镜像过程中保留的构建缓存层，可安全释放磁盘空间。', false],
  ['network', '未使用网络（network）', '清理未被任何容器引用的自定义 Docker 网络（默认 bridge / host 等系统网络不会被移除）。', false],
  ['volume', '未使用数据卷（volume）', '高危操作：永久清理未被任何容器挂载的数据卷，数据卷内未备份的数据将无法恢复！', true],
];

function renderDockerTab(container, ctx, focusServerId) {
  const { h, fill, api, confirmDialog, block, check, canWrite, loadServers, busy, toast } = ctx;
  let disposed = false;

  const pickerWrap = h('div', null, h('div', { class: 'muted' }, '正在读取服务器列表…'));
  let picker = { el: h('div'), value: () => [] };
  const typeSel = h('select', { 'aria-label': '清理类型' },
    PRUNE_META.map(([value, label]) => h('option', { value }, label)));
  const withTagAllBox = h('input', { type: 'checkbox' });
  const tagAllWrap = h('div', null, check('同时清理所有未被容器使用的镜像（含带标签镜像）', withTagAllBox));
  const noticeEl = h('p', { class: 'banner' });
  const submitBtn = canWrite() ? h('button', { type: 'button', class: 'btn primary' }, '执行 Docker 清理') : null;

  function syncScopeNotice() {
    const [, , desc, danger] = PRUNE_META.find(([k]) => k === typeSel.value) || PRUNE_META[0];
    tagAllWrap.hidden = typeSel.value !== 'image';
    if (typeSel.value !== 'image') withTagAllBox.checked = false;
    noticeEl.textContent = desc;
    noticeEl.className = danger || (typeSel.value === 'image' && withTagAllBox.checked) ? 'banner ops-banner-danger' : 'banner';
    if (submitBtn) {
      submitBtn.className = danger || (typeSel.value === 'image' && withTagAllBox.checked) ? 'btn danger' : 'btn primary';
    }
  }

  typeSel.onchange = syncScopeNotice;
  withTagAllBox.onchange = syncScopeNotice;

  if (submitBtn) {
    submitBtn.onclick = busy(async () => {
      const serverIds = picker.value();
      if (!serverIds.length) {
        toast('请至少选择一台在线服务器', true);
        return;
      }
      const meta = PRUNE_META.find(([k]) => k === typeSel.value);
      const isDanger = meta[3] || (typeSel.value === 'image' && withTagAllBox.checked);
      if (!await confirmDialog('执行 Docker 资源清理',
        `即将在 ${serverIds.length} 台在线服务器上清理：${meta[1]}${typeSel.value === 'image' && withTagAllBox.checked ? '（含所有未使用标签镜像）' : ''}。\n${meta[2]}`,
        { danger: isDanger, label: '确认清理' })) return;
      const job = await api('POST', '/api/containers/prune', {
        serverIds,
        pruneType: typeSel.value,
        withTagAll: typeSel.value === 'image' ? withTagAllBox.checked : false,
      });
      location.hash = `#/jobs?job=${encodeURIComponent(job.id)}`;
    });
  }

  function buildPicker() {
    const online = ctx.state.servers.filter((s) => s.status?.state === 'online');
    const pre = new Set(focusServerId ? [focusServerId] : ctx.state.selected);
    const boxes = online.map((s) => h('input', { type: 'checkbox', value: s.id, checked: pre.has(s.id) }));
    const all = h('input', { type: 'checkbox', onchange: () => boxes.forEach((b) => (b.checked = all.checked)) });
    const syncAll = () => {
      const n = boxes.filter((b) => b.checked).length;
      all.checked = boxes.length > 0 && n === boxes.length;
      all.indeterminate = n > 0 && n < boxes.length;
    };
    boxes.forEach((b) => b.addEventListener('change', syncAll));
    syncAll();
    const el = h('div', { class: 'picker' },
      online.length
        ? [h('label', { class: 'head' }, all, `全选（${online.length} 台在线）`),
          online.map((s, i) => h('label', null, boxes[i], s.name, s.group && h('span', { class: 'muted' }, ` · ${s.group}`)))]
        : h('div', { class: 'muted' }, '没有在线的服务器'));
    picker = { el, value: () => boxes.filter((b) => b.checked).map((b) => b.value) };
    fill(pickerWrap, block('目标在线服务器', el));
  }

  fill(container,
    h('div', { class: 'card ops-docker-card' },
      noticeEl,
      pickerWrap,
      ctx.field('清理类型', typeSel),
      tagAllWrap,
      canWrite()
        ? h('div', { class: 'toolbar' },
          h('a', { class: 'btn', href: '#/containers' }, '前往容器与本地镜像'),
          h('span', { class: 'spacer' }),
          submitBtn)
        : h('p', { class: 'muted' }, '当前为只读模式，无法执行 Docker 资源清理。')));

  syncScopeNotice();
  loadServers().then(() => {
    if (!disposed && container.isConnected) buildPicker();
  }).catch((error) => {
    if (!disposed && container.isConnected) fill(pickerWrap, h('div', { class: 'error' }, error.message));
  });

  return () => { disposed = true; };
}

// ---------- 3. 容器 / Compose 日志弹窗 ----------
export function openContainerLogsModal(ctx, serverId, serverName, name, type = 'container') {
  const { api, h, fill, toast, check, modal } = ctx;
  let reqSeq = 0;
  let rawLogs = '';

  const tailSel = h('select', { 'aria-label': '日志行数', onchange: () => void loadLogs() },
    [100, 200, 500, 1000].map((n) => h('option', { value: String(n), selected: n === 200 }, `最近 ${n} 行`)));
  const sinceSel = h('select', { 'aria-label': '时间范围', onchange: () => void loadLogs() }, [
    ['all', '全部时间'],
    ['10m', '最近 10 分钟'],
    ['1h', '最近 1 小时'],
    ['6h', '最近 6 小时'],
    ['24h', '最近 24 小时'],
    ['7d', '最近 7 天'],
  ].map(([value, label]) => h('option', { value }, label)));
  const timestampBox = h('input', { type: 'checkbox', checked: true, onchange: () => void loadLogs() });
  const filterInput = h('input', { type: 'search', placeholder: '关键词过滤…', 'aria-label': '关键词过滤', oninput: renderLogBody });
  const refreshBtn = h('button', { type: 'button', class: 'btn small', onclick: () => void loadLogs() }, '刷新');
  const copyBtn = h('button', {
    type: 'button',
    class: 'btn small',
    onclick: async () => {
      const text = currentVisibleText();
      if (!text) return toast('当前没有可复制的日志');
      try {
        await navigator.clipboard.writeText(text);
        toast('日志已复制到剪贴板');
      } catch {
        toast('浏览器剪贴板权限受限，请手动选中复制', true);
      }
    },
  }, '复制日志');

  const statusEl = h('div', { class: 'muted small', role: 'status' }, '正在加载日志…');
  const preEl = h('pre', { class: 'ops-log-preview mono' }, '加载中…');

  function currentLines() {
    if (!rawLogs) return [];
    const lines = rawLogs.replace(/\r\n/g, '\n').split('\n');
    if (lines.length && lines.at(-1) === '') lines.pop();
    return lines;
  }

  function currentVisibleText() {
    const q = filterInput.value.trim().toLowerCase();
    const lines = currentLines();
    if (!q) return rawLogs;
    return lines.filter((line) => line.toLowerCase().includes(q)).join('\n');
  }

  function appendHighlightedLine(parent, line, queryLower) {
    const lower = line.toLowerCase();
    let pos = 0;
    let idx = lower.indexOf(queryLower, pos);
    while (idx !== -1) {
      if (idx > pos) parent.append(document.createTextNode(line.slice(pos, idx)));
      parent.append(h('mark', null, line.slice(idx, idx + queryLower.length)));
      pos = idx + queryLower.length;
      idx = lower.indexOf(queryLower, pos);
    }
    if (pos < line.length) parent.append(document.createTextNode(line.slice(pos)));
    parent.append(document.createTextNode('\n'));
  }

  function renderLogBody() {
    const lines = currentLines();
    const q = filterInput.value.trim();
    if (!lines.length) {
      statusEl.textContent = '暂无日志输出';
      preEl.textContent = '（暂无日志）';
      return;
    }
    if (!q) {
      statusEl.textContent = `共 ${lines.length} 行`;
      preEl.textContent = rawLogs;
      return;
    }
    const qLower = q.toLowerCase();
    const matched = lines.filter((line) => line.toLowerCase().includes(qLower));
    statusEl.textContent = `匹配 ${matched.length} / ${lines.length} 行`;
    if (!matched.length) {
      preEl.textContent = `没有包含“${q}”的日志行`;
      return;
    }
    const frag = document.createDocumentFragment();
    const limit = Math.min(matched.length, 2000);
    for (let i = 0; i < limit; i++) appendHighlightedLine(frag, matched[i], qLower);
    if (matched.length > limit) frag.append(document.createTextNode(`…（仅高亮前 ${limit} 行，共匹配 ${matched.length} 行）\n`));
    preEl.replaceChildren(frag);
  }

  const body = h('div', { class: 'ops-log-modal' },
    h('div', { class: 'toolbar ops-log-controls' },
      tailSel,
      sinceSel,
      check('显示时间戳', timestampBox),
      filterInput,
      refreshBtn,
      copyBtn),
    statusEl,
    preEl);

  async function loadLogs() {
    const seq = ++reqSeq;
    refreshBtn.disabled = true;
    statusEl.textContent = '正在获取日志…';
    try {
      const qs = new URLSearchParams({
        type,
        name,
        tail: tailSel.value,
        since: sinceSel.value,
        timestamp: String(timestampBox.checked),
      });
      const res = await api('GET', `/api/servers/${encodeURIComponent(serverId)}/containers/logs?${qs}`);
      if (!body.isConnected || seq !== reqSeq) return;
      rawLogs = String(res?.logs || '');
      renderLogBody();
    } catch (error) {
      if (!body.isConnected || seq !== reqSeq) return;
      statusEl.textContent = '日志获取失败';
      preEl.textContent = error.message;
    } finally {
      if (body.isConnected) refreshBtn.disabled = false;
    }
  }

  const shortName = type === 'compose'
    ? (/\.(ya?ml)$/i.test(name) ? (name.split('/').slice(-2, -1)[0] || name) : (name.split('/').filter(Boolean).pop() || name))
    : name;
  modal(`${serverName} · ${type === 'compose' ? 'Compose' : '容器'}日志 (${shortName})`, body, [], { wide: true });
  void loadLogs();
}

// ---------- 4. 批量导入 / 导出服务器 ----------
function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parseImportText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('请先粘贴 JSON 数组或 CSV 服务器清单');
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('JSON 格式无效，请检查引号、逗号和括号是否完整');
    }
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.servers) ? parsed.servers : [parsed];
    if (!arr.length) throw new Error('JSON 清单为空');
    return arr.map((it) => ({
      name: String(it?.name || ''),
      url: String(it?.url || ''),
      apiKey: String(it?.apiKey || ''),
      group: String(it?.group || ''),
      skipTls: Boolean(it?.skipTls),
      keyId: String(it?.keyId || ''),
      note: String(it?.note || ''),
    }));
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) throw new Error('未检测到有效的 CSV 数据行');
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (i === 0 && /^(name|名称)$/i.test(cols[0]) && /^(url|地址|面板地址)$/i.test(cols[1] || '')) continue;
    const [name = '', url = '', apiKey = '', group = '', skipTlsRaw = '', note = ''] = cols;
    const skipTls = ['true', '1', 'yes', '是'].includes(String(skipTlsRaw).toLowerCase());
    items.push({ name, url, apiKey, group, skipTls, note });
  }
  if (!items.length) throw new Error('CSV 清单除表头外没有数据行');
  return items;
}

export function openServerImportDialog(ctx, onImported) {
  const { api, h, fill, toast, field, check, modal, loadServers } = ctx;
  const input = h('textarea', {
    rows: 10,
    placeholder: '方式1 (CSV)：名称,面板地址,API Key,分组,跳过TLS(true/false),备注\n香港-01,https://1.2.3.4:10086,your-api-key,生产,true,主力节点\n\n方式2 (JSON)：[{"name":"香港-01","url":"https://1.2.3.4:10086","apiKey":"your-api-key","group":"生产","skipTls":true}]',
    spellcheck: false,
  });
  const skipExistingBox = h('input', { type: 'checkbox', checked: true });
  const resultEl = h('div', { class: 'ops-import-result', role: 'status', 'aria-live': 'polite' });

  modal('批量导入服务器', h('div', null,
    field('粘贴服务器配置（支持 JSON 或 CSV 格式）', input, '最多每次导入 100 台；CSV 每行顺序：名称,面板地址,API Key[,分组[,跳过TLS[,备注]]]'),
    check('跳过地址已存在的服务器', skipExistingBox),
    resultEl),
  [{
    label: '开始导入',
    onClick: async () => {
      const items = parseImportText(input.value);
      const res = await api('POST', '/api/servers/import', { items, skipExisting: skipExistingBox.checked });
      const added = res?.added || [];
      const skipped = res?.skipped || [];
      const errors = res?.errors || [];
      fill(resultEl,
        h('div', { class: 'banner' }, `导入结果：新增 ${added.length} 台，跳过 ${skipped.length} 台，失败 ${errors.length} 台`),
        skipped.length > 0 && h('details', { open: true },
          h('summary', null, `已跳过（${skipped.length}）`),
          h('ul', { class: 'ops-import-list' }, skipped.map((s) => h('li', null, `第 ${s.index + 1} 项 ${s.name || s.url}：${s.reason || '已跳过'}`)))),
        errors.length > 0 && h('details', { open: true },
          h('summary', { class: 'error' }, `导入失败（${errors.length}）`),
          h('ul', { class: 'ops-import-list error' }, errors.map((e) => h('li', null, `第 ${e.index + 1} 项 ${e.name || ''}：${e.error}`)))));
      if (added.length) {
        await loadServers();
        onImported?.();
        toast(`成功导入 ${added.length} 台服务器`);
      }
      return false;
    },
  }], { wide: true });
}

export function exportServersJson(servers = []) {
  const payload = {
    exportedAt: new Date().toISOString(),
    note: '本清单不含任何 API Key；如需用于批量导入，请在每项中填写有效的 apiKey 字段。',
    servers: servers.map((s) => ({
      name: s.name || '',
      url: s.url || '',
      apiKey: '',
      group: s.group || '',
      note: s.note || '',
      keyId: s.keyId || '',
      skipTls: !!s.skipTls,
    })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `1panel-fleet-servers-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
