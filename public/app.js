// 1Panel Fleet 前端。所有来自面板的数据都经 textContent 渲染，不拼接 HTML。
import { renderServerFiles, renderServerCronjobs } from './server-tools.js';
import { openContainerSettings } from './container-settings.js';
import {
  availableUpgrade,
  openUpgradeDialog,
  openUpgradeNoteModal,
  renderMaintenanceCenter,
  openContainerLogsModal,
  openServerImportDialog,
  exportServersJson,
} from './ops-center.js';

const state = {
  me: null,
  servers: [],
  selected: new Set(),
  filter: { q: '', group: '', status: '' },
  fileLocations: new Map(),
  containerFilters: new Map(),
  containerScope: 'all',
  jobExpanded: new Set(),
  jobFilter: 'all',
  timer: null,
  cleanup: null,
};

// ---------- 基础工具 ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : String(kid));
  }
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);
/** 替换子节点；与 h() 一样接受嵌套数组并忽略空值 */
function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'opf' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') {
    renderLogin();
    throw new Error(json.error || '未登录');
  }
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data;
}

function toast(message, bad = false, action) {
  const el = h('div', { class: `toast${bad ? ' bad' : ''}`, role: 'status' }, message, action);
  $('#toast-root').append(el);
  setTimeout(() => el.remove(), action ? 9000 : bad ? 6000 : 3500);
}

/** 包装异步点击：防重复提交、统一报错 */
function busy(fn) {
  return async (ev) => {
    const btn = ev?.currentTarget;
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      await fn(ev);
    } catch (e) {
      toast(e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
}

function modal(title, body, buttons = [], { wide = false, beforeCancel } = {}) {
  const previousFocus = document.activeElement;
  const close = () => {
    const restore = overlay.contains(document.activeElement);
    overlay.remove();
    if (restore && previousFocus?.isConnected) previousFocus.focus();
  };
  const cancel = async () => {
    if (!beforeCancel || await beforeCancel()) close();
  };
  const overlay = h('div', { class: 'overlay', onkeydown: (e) => {
    if (e.key === 'Escape') { e.preventDefault(); if (!e.repeat) void cancel(); }
    if (e.key !== 'Tab') return;
    const controls = [...overlay.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')]
      .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const first = controls[0];
    const last = controls.at(-1);
    if (!first) return;
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  } },
    h('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('header', null, title),
      h('div', { class: 'body' }, body),
      h('footer', null,
        h('button', { class: 'btn', onclick: cancel }, buttons.length ? '取消' : '关闭'),
        buttons.map((b) => {
          const btn = h('button', {
            class: `btn ${b.danger ? 'danger' : 'primary'}`,
            disabled: !!b.disabled,
            onclick: busy(async () => { if ((await b.onClick()) !== false) close(); }),
          }, b.label);
          b.init?.(btn);
          return btn;
        }))));
  $('#modal-root').append(overlay);
  (overlay.querySelector('input, textarea, select') || overlay.querySelector('button'))?.focus();
  return close;
}

function confirmDialog(title, message, { danger = false, label = '确认' } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    const overlayClose = modal(title, h('div', null, message), [{ label, danger, onClick: () => { ok = true; } }]);
    const root = $('#modal-root').lastElementChild;
    new MutationObserver((_, obs) => {
      if (!root.isConnected) { obs.disconnect(); resolve(ok); }
    }).observe($('#modal-root'), { childList: true });
    void overlayClose;
  });
}

const field = (label, input, hint) => h('label', { class: 'field' }, h('span', null, label), input, hint && h('span', { class: 'hint' }, hint));
// 内部含多个复选框时不能用 label 包裹，否则点击任意位置都会切换第一个复选框
const block = (label, el) => h('div', { class: 'field' }, h('span', null, label), el);
const check = (label, input) => h('label', { class: 'check' }, input, label);

function fmtBytes(n) {
  if (!n) return '0';
  const units = ['B', 'K', 'M', 'G', 'T', 'P'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i > 2 ? 1 : 0)}${units[i]}`;
}
function fmtUptime(sec) {
  if (!sec) return '-';
  const d = Math.floor(sec / 86400);
  const hr = Math.floor((sec % 86400) / 3600);
  return d > 0 ? `${d} 天 ${hr} 时` : `${hr} 时 ${Math.floor((sec % 3600) / 60)} 分`;
}
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '-');

function meter(percent, title) {
  if (percent == null) return h('span', { class: 'muted' }, '-');
  const p = Math.max(0, Math.min(100, percent));
  const level = p >= 90 ? 'bad' : p >= 75 ? 'warn' : '';
  return h('div', { class: 'meter', title: title || '' },
    h('div', { class: 'track' }, h('div', { class: `fill ${level}`, style: { width: `${p}%` } })),
    h('span', { class: 'pct' }, `${p.toFixed(0)}%`));
}

/** 目标服务器多选框，仅列出在线服务器 */
function serverPicker(preselect = []) {
  const online = state.servers.filter((s) => s.status.state === 'online');
  const pre = new Set(preselect);
  const boxes = online.map((s) => h('input', { type: 'checkbox', value: s.id, checked: pre.has(s.id) }));
  const all = h('input', { type: 'checkbox', onchange: () => boxes.forEach((b) => (b.checked = all.checked)) });
  const el = h('div', { class: 'picker' },
    online.length
      ? [h('label', { class: 'head' }, all, `全选（${online.length} 台在线）`),
        online.map((s, i) => h('label', null, boxes[i], s.name, s.group && h('span', { class: 'muted' }, `· ${s.group}`)))]
      : h('div', { class: 'muted' }, '没有在线的服务器'));
  return { el, value: () => boxes.filter((b) => b.checked).map((b) => b.value) };
}

/** 展示批量操作结果；未完成的转入任务页 */
function showJob(job) {
  if (job.status === 'running') {
    toast('操作正在后台执行', false, h('a', { href: `#/jobs?job=${encodeURIComponent(job.id)}` }, '查看任务'));
    return;
  }
  const failed = job.items.filter((i) => i.status === 'failed');
  if (!failed.length && job.items.length === 1) return toast(job.items[0].message || '操作成功', false,
    h('a', { href: `#/jobs?job=${encodeURIComponent(job.id)}` }, '查看任务'));
  modal(`${job.title}：成功 ${job.items.length - failed.length} / 失败 ${failed.length}`, jobTable(job), [
    { label: '查看任务详情', onClick: () => { location.hash = `#/jobs?job=${encodeURIComponent(job.id)}`; } },
  ], { wide: true });
}

function clockError(message) {
  const ntpTimeout = !String(message).includes('连续两次未收到 NTP 响应') && /read udp.*i\/o timeout/i.test(String(message));
  return h('div', null, h('span', { class: 'error' }, message), ntpTimeout && h('p', { class: 'muted' },
    '面板查询 NTP 的 UDP 连接超时。请检查该服务器到其已配置 NTP 的 UDP 123 端口是否可达，并核对 NTP 地址；网络恢复后可重新巡检。'));
}

const JOB_BADGE = { pending: ['等待', ''], running: ['进行中', 'warn'], success: ['成功', 'ok'], failed: ['失败', 'bad'] };
function jobTable(job) {
  return h('table', null,
    h('thead', null, h('tr', null, h('th', null, '服务器'), h('th', null, '状态'), h('th', null, '信息'))),
    h('tbody', null, job.items.map((it) => h('tr', null,
      h('td', null, h('a', { href: serverHref(it.serverId) }, it.name)),
      h('td', null, h('span', { class: `badge ${JOB_BADGE[it.status][1]}` }, JOB_BADGE[it.status][0])),
      h('td', null, job.type === 'maintenance' && it.status === 'failed' ? clockError(it.message || '执行失败') : it.message || '', it.output != null && h('details', { class: 'job-output' },
        h('summary', null, '查看输出'), h('pre', { class: 'mono' }, it.output)))))));
}

// ---------- 登录 ----------
function renderLogin() {
  clearInterval(state.timer);
  state.cleanup?.();
  state.cleanup = null;
  state.me = null;
  state.servers = [];
  state.selected.clear();
  state.fileLocations.clear();
  state.containerFilters.clear();
  state.containerScope = 'all';
  state.jobExpanded.clear();
  state.jobFilter = 'all';
  state.filter = { q: '', group: '', status: '' };
  $('#modal-root').replaceChildren();
  const user = h('input', { type: 'text', autocomplete: 'username', value: 'admin', required: true });
  const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div', { class: 'error', role: 'alert' });
  const form = h('form', {
    class: 'login',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        await api('POST', '/api/login', { username: user.value, password: pass.value });
        await boot();
      } catch (ex) {
        err.textContent = ex.message;
      }
    },
  },
  h('h1', null, '1Panel Fleet'),
  field('用户名', user),
  field('密码', pass),
  err,
  h('button', { class: 'btn primary', type: 'submit', style: { width: '100%', justifyContent: 'center' } }, '登录'));
  $('#app').replaceChildren(h('div', { class: 'login-wrap' }, form));
  pass.focus();
}

// ---------- 外壳与路由 ----------
const VIEWS = [
  ['servers', '服务器', viewServers],
  ['maintenance', '运维中心', viewMaintenance],
  ['jobs', '任务', viewJobs],
  ['audit', '操作日志', viewAudit],
];

function renderShell() {
  const current = location.hash.replace(/^#\/?/, '').split('?')[0] || 'servers';
  const detail = current.match(/^servers\/([^/]+)(?:\/([^/]+))?$/);
  const view = VIEWS.find((v) => v[0] === (current === 'containers' ? 'maintenance' : current)) || VIEWS[0];
  clearInterval(state.timer);
  state.cleanup?.();
  state.cleanup = null;
  fill($('#modal-root'));
  const main = h('main', { class: 'app-main' });
  $('#app').replaceChildren(
    h('div', { class: 'app-shell' },
      h('aside', { class: 'app-sidebar', 'aria-label': '主导航' },
        h('a', { class: 'app-brand', href: '#/servers' }, h('img', { src: '/favicon.svg', alt: '' }), '1Panel Fleet'),
        h('nav', { class: 'app-nav' }, VIEWS.map(([id, label]) => h('a', {
          href: `#/${id}`, class: id === view[0] ? 'active' : '', 'aria-current': id === view[0] ? 'page' : null,
        }, label))),
        h('div', { class: 'app-sidebar-footer' },
          h('span', { class: 'muted' }, `v${state.me.version}`),
          h('button', { class: 'btn small', onclick: busy(async () => { await api('POST', '/api/logout'); renderLogin(); }) }, '退出登录'))),
      h('div', { class: 'app-workspace' },
        h('header', { class: 'app-topbar' },
          h('span', { class: 'app-location' }, detail ? '服务器管理' : current === 'containers' ? '容器与编排' : view[1]),
          h('span', { class: 'spacer' }),
          state.me.readOnly && h('span', { class: 'badge warn' }, '只读模式'),
          h('button', { class: 'btn server-switch-button', onclick: busy(openServerSwitcher), 'aria-keyshortcuts': 'Control+k Meta+k' },
            '查找 / 切换服务器', h('kbd', null, '⌘ / Ctrl K'))),
        main)));
  if (detail) {
    try {
      viewServer(main, decodeURIComponent(detail[1]), detail[2] || 'overview');
    } catch {
      fill(main, h('div', { class: 'empty' }, '服务器地址无效'));
    }
  } else if (current === 'containers') viewContainers(main);
  else view[2](main);
}

const canWrite = () => Boolean(state.me && !state.me.readOnly);
const opsCtx = () => ({
  state, h, fill, api, toast, busy, modal, confirmDialog, field, block, check,
  fmtBytes, fmtTime, fmtUptime, canWrite, serverHref, maintenanceDialog, showJob, loadServers,
});
const serverHref = (id, tab = 'overview') => `#/servers/${encodeURIComponent(id)}/${tab}${tab === 'files' && state.fileLocations.has(id) ? `?${state.fileLocations.get(id)}` : ''}`;
const pageHeading = (title, description, actions) => h('div', { class: 'page-heading' },
  h('div', null, h('h1', { class: 'page-title' }, title), description && h('p', { class: 'page-description' }, description)), actions);

async function openServerSwitcher() {
  if (!state.me || $('#modal-root').childElementCount) return;
  const current = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
  const module = current[0] === 'servers' && current.length > 1 ? current[2] || 'overview' : 'overview';
  const list = h('div', { class: 'server-switch-results', 'aria-live': 'polite' });
  const input = h('input', {
    type: 'search', placeholder: '搜索服务器名称、分组、地址', 'aria-label': '搜索服务器',
    oninput: draw,
    onkeydown: (event) => {
      const links = [...list.querySelectorAll('a')];
      if ((event.key === 'Enter' || event.key === 'ArrowDown') && links.length) {
        event.preventDefault();
        if (event.key === 'Enter') links[0].click();
        else links[0].focus();
      }
    },
  });
  const body = h('div', { class: 'server-switcher', onkeydown: (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.target === input) return;
    const links = [...list.querySelectorAll('a')];
    const index = links.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) input.focus();
    else links[Math.min(next, links.length - 1)].focus();
  } }, input, list);
  const close = modal('切换服务器', body);
  function draw() {
    const query = input.value.trim().toLowerCase();
    const matches = state.servers.filter((server) => [server.name, server.group, server.url, server.status.hostname]
      .some((value) => String(value || '').toLowerCase().includes(query)));
    fill(list, matches.length ? matches.map((server) => h('a', {
      class: 'server-switch-result', href: serverHref(server.id, module), onclick: close,
      'aria-current': server.id === current[1] ? 'page' : null,
    }, h('span', null, h('strong', null, server.name), h('span', { class: 'muted' }, [server.group, server.status.hostname || server.url].filter(Boolean).join(' · '))),
    h('span', { class: `badge ${server.status.state === 'online' ? 'ok' : ''}` }, server.status.state === 'online' ? '在线' : server.status.state === 'offline' ? '离线' : '待检查')))
      : h('div', { class: 'empty' }, state.servers.length ? '没有匹配的服务器' : '暂无服务器，先在服务器页添加'));
  }
  draw();
  await loadServers();
  if (body.isConnected && !list.contains(document.activeElement)) draw();
}

// ---------- 单机管理 ----------
function maintenanceDialog(servers) {
  const targets = [...new Map(servers.map((server) => [server.id, { id: server.id, name: server.name }])).values()];
  if (!targets.length) return toast('请先勾选需要运维的服务器');
  const serverIds = targets.map((server) => server.id);
  const feedback = h('div', { role: 'status', 'aria-live': 'polite' });
  const body = h('div', null,
    h('p', null, `本次目标共 ${targets.length} 台服务器`),
    h('ul', null, targets.map((server) => h('li', null, server.name))),
    h('p', { class: 'muted' }, '资源巡检读取 CPU、内存、磁盘占用和运行时长；连接 / 时钟巡检读取服务器时间、时钟偏差与 NTP 配置。'),
    canWrite() && h('p', { class: 'banner' }, `时间同步将使用各服务器当前配置的 NTP 服务器，修改上述 ${targets.length} 台服务器的系统时钟。执行前请核对目标。`),
    feedback);
  let running = false;
  const buttons = [{
    label: '资源巡检',
    onClick: async () => {
      if (running) return false;
      running = true;
      fill(feedback, h('p', { class: 'muted' }, '正在逐台检查服务器资源…'));
      try {
        const results = await api('POST', '/api/maintenance/resources', { serverIds });
        if (!body.isConnected) return false;
        const percent = (value) => value == null ? '-' : `${Number(value).toFixed(1)}%`;
        const rows = results.map((item) => h('tr', null,
          h('td', null, item.name),
          h('td', null, item.error ? h('span', { class: 'error' }, item.error) : h('span', { class: 'badge ok' }, '检查成功')),
          h('td', { class: 'num' }, percent(item.result?.cpu)),
          h('td', { class: 'num' }, percent(item.result?.memPercent)),
          h('td', { class: 'num' }, percent(item.result?.diskPercent)),
          h('td', null, fmtUptime(item.result?.uptime))));
        fill(feedback, h('div', { class: 'card' }, h('table', null,
          h('thead', null, h('tr', null, ['服务器', '结果', 'CPU', '内存', '最高磁盘占用', '运行时长'].map((label) => h('th', null, label)))),
          h('tbody', null, rows))));
      } catch (error) {
        if (body.isConnected) fill(feedback, h('p', { class: 'error', role: 'alert' }, error.message));
      } finally {
        running = false;
      }
      return false;
    },
  }, {
    label: '连接 / 时钟巡检',
    onClick: async () => {
      if (running) return false;
      running = true;
      fill(feedback, h('p', { class: 'muted' }, '正在逐台检查连接与时钟…'));
      try {
        const results = await api('POST', '/api/maintenance/time/check', { serverIds });
        if (!body.isConnected) return false;
        fill(feedback, h('div', { class: 'card' }, h('table', null,
          h('thead', null, h('tr', null, ['服务器', '结果', '服务器时间', '时区', '时钟偏差（秒）', 'NTP 服务器'].map((label) => h('th', null, label)))),
          h('tbody', null, results.map((item) => h('tr', null,
            h('td', null, item.name),
            h('td', null, item.error ? clockError(item.error) : h('span', { class: 'badge ok' }, '检查成功')),
            h('td', { class: 'mono' }, item.result?.time ?? '-'),
            h('td', null, item.result?.timeZone || '-'),
            h('td', { class: 'num' }, item.result?.offsetSeconds ?? '-'),
            h('td', { class: 'mono' }, item.result?.ntpSite || '-')))))));
      } catch (error) {
        if (body.isConnected) fill(feedback, h('p', { class: 'error', role: 'alert' }, error.message));
      } finally {
        running = false;
      }
      return false;
    },
  }];
  if (canWrite()) buttons.push({
    label: `同步 ${targets.length} 台服务器时间`, danger: true,
    onClick: async () => {
      if (running) return false;
      running = true;
      fill(feedback, h('p', { class: 'muted' }, '正在提交时间同步任务…'));
      try {
        const job = await api('POST', '/api/maintenance/time/sync', { serverIds });
        if (body.isConnected) location.hash = `#/jobs?job=${encodeURIComponent(job.id)}`;
      } catch (error) {
        if (body.isConnected) fill(feedback, clockError(error.message));
        return false;
      } finally {
        running = false;
      }
    },
  });
  modal(targets.length === 1 ? `${targets[0].name} · 运维` : '批量运维', body, buttons, { wide: true });
}

function viewMaintenance(main) {
  state.cleanup = renderMaintenanceCenter(main, opsCtx());
}

async function viewServer(main, serverId, selectedTab) {
  fill(main, h('div', { class: 'empty' }, '加载服务器…'));
  try {
    await loadServers();
    if (!main.isConnected) return;
    const server = state.servers.find((s) => s.id === serverId);
    if (!server) return fill(main, h('div', { class: 'empty' }, '服务器不存在或已移除。', h('a', { href: '#/servers' }, '返回服务器列表')));
    const tabs = [['overview', '概览'], ['containers', '容器'], ['composes', 'Compose 编排'], ['images', '本地镜像'], ['files', '文件'], ['cronjobs', '定时任务']];
    const tab = tabs.some(([id]) => id === selectedTab) ? selectedTab : 'overview';
    const status = server.status;
    const content = h('section', { class: 'server-content', 'aria-label': `${server.name} ${tabs.find(([id]) => id === tab)[1]}` });
    const moreActions = () => {
      const close = modal(`${server.name} · 服务器操作`, h('div', { class: 'server-more-actions' },
        h('button', { class: 'btn', onclick: busy(async () => { close(); await openServerSwitcher(); }) }, '切换服务器'),
        h('button', { class: 'btn', onclick: () => { close(); maintenanceDialog([server]); } }, '服务器运维'),
        h('a', { class: 'btn', href: server.url, target: '_blank', rel: 'noopener noreferrer' }, '打开原面板 ↗')));
    };
    fill(main,
      h('div', { class: 'server-header' },
        h('div', null,
          h('a', { class: 'back-link', href: '#/servers' }, '← 服务器列表'),
          h('h1', null, server.name, ' ', h('span', { class: `badge ${status.state === 'online' ? 'ok' : status.state === 'offline' ? 'bad' : ''}` }, status.state === 'online' ? '在线' : status.state === 'offline' ? '离线' : '待检查')),
          h('div', { class: 'muted' }, [server.group, server.url, status.version].filter(Boolean).join(' · '))),
        h('div', { class: 'toolbar server-header-actions' },
          h('button', { class: 'btn', onclick: busy(async () => {
            await api('POST', `/api/servers/${server.id}/refresh`);
            if (main.isConnected) renderShell();
          }) }, '刷新'),
          h('button', { class: 'btn', 'aria-label': `${server.name} 更多服务器操作`, onclick: moreActions }, '更多'))),
      status.error && h('div', { class: 'banner', role: 'status' }, status.error),
      h('nav', { class: 'server-tabs', 'aria-label': '单机管理' }, tabs.map(([id, label]) =>
        h('a', { href: serverHref(server.id, id), class: id === tab ? 'active' : '', 'aria-current': id === tab ? 'page' : null }, label))),
      content);
    if (tab === 'containers' || tab === 'composes' || tab === 'images') {
      viewContainers(content, { server, tab });
    } else if (tab === 'files' || tab === 'cronjobs') {
      const ctx = { server, h, fill, api, toast, busy, modal, confirmDialog, field, block, check, fmtBytes, fmtTime, canWrite,
        rememberFileLocation: (queryString) => state.fileLocations.set(server.id, queryString.replace(/^\?/, '')) };
      state.cleanup = (tab === 'files' ? renderServerFiles : renderServerCronjobs)(content, ctx);
    } else renderServerOverview(content, server);
  } catch (e) {
    if (main.isConnected) fill(main, h('div', { class: 'empty' }, e.message));
  }
}

function renderServerOverview(main, server) {
  const status = server.status;
  const stat = (label, value) => h('div', { class: 'stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
  const load = status.load?.map((n) => n == null ? '-' : Number(n).toFixed(2)).join(' / ') || '-';
  const detail = (label, value) => h('div', { class: 'server-fact' }, h('dt', null, label), h('dd', null, value || '-'));
  const nextVer = status.state === 'online' ? availableUpgrade(status.upgrade) : '';
  fill(main,
    nextVer && h('div', { class: 'banner ops-upgrade-banner', role: 'status' },
      h('span', null, `发现可用更新：当前 ${status.version || '-'} → ${nextVer}`),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn small', onclick: () => openUpgradeNoteModal(opsCtx(), server, nextVer) }, '查看更新日志'),
      canWrite() && h('button', { type: 'button', class: 'btn small primary', onclick: () => openUpgradeDialog(opsCtx(), [server], () => renderServerOverview(main, server)) }, '升级面板')),
    h('div', { class: 'stats' },
      stat('CPU', status.cpu == null ? '-' : `${status.cpu.toFixed(0)}%`),
      stat('内存', status.mem?.percent == null ? '-' : `${status.mem.percent.toFixed(0)}%`),
      stat('运行时间', fmtUptime(status.uptime)),
      stat('容器', status.containers ? `${status.containers.running} / ${status.containers.total}` : '-')),
    h('div', { class: 'server-overview-grid' },
      h('section', { class: 'card server-info' }, h('h2', null, '系统信息'),
        h('dl', null, detail('主机名', status.hostname), detail('操作系统', status.os), detail('架构 / 内核', [status.arch, status.kernel].filter(Boolean).join(' / ')),
          detail('CPU 核心', status.cpuCores), detail('内存使用', status.mem ? `${fmtBytes(status.mem.used)} / ${fmtBytes(status.mem.total)}` : ''),
          detail('负载 1 / 5 / 15 分钟', load), detail('最后检查', fmtTime(status.checkedAt)), detail('备注', server.note))),
      h('section', { class: 'card server-info' }, h('h2', null, '磁盘使用'),
        status.disks?.length ? status.disks.map((disk) => h('div', { class: 'server-disk' }, h('div', { class: 'toolbar' }, h('strong', null, disk.path), h('span', { class: 'spacer' }), `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}`), meter(disk.percent))) : h('p', { class: 'muted' }, '暂无磁盘信息'))),
    h('div', { class: 'server-shortcuts' },
      [
        [serverHref(server.id, 'containers'), '管理容器', '查看运行状态、启动和停止容器'],
        [serverHref(server.id, 'composes'), '管理编排', '部署和维护 Compose 项目'],
        [serverHref(server.id, 'images'), '本地镜像', '查看和清理本地 Docker 镜像'],
        [serverHref(server.id, 'files'), '管理文件', '浏览目录、查看和编辑文件'],
        [serverHref(server.id, 'cronjobs'), '管理定时任务', '查看执行记录、日志和调度状态'],
        [`#/maintenance?tab=ssl&server=${encodeURIComponent(server.id)}`, 'SSL 证书', '巡检证书到期状态与批量续签'],
      ].map(([href, title, description]) =>
        h('a', { class: 'card server-shortcut', href }, h('strong', null, title), h('span', { class: 'muted' }, description)))));
}

// ---------- 服务器 ----------
async function loadServers() {
  state.servers = await api('GET', '/api/servers');
  const ids = new Set(state.servers.map((s) => s.id));
  for (const id of state.selected) if (!ids.has(id)) state.selected.delete(id);
}

function viewServers(main) {
  const statsEl = h('div', { class: 'stats server-summary', 'aria-label': '按状态筛选服务器' });
  const tableEl = h('div', { class: 'card' });
  const selectionEl = h('div', { class: 'selection-bar' });
  const groupSel = h('select', { 'aria-label': '分组筛选', onchange: () => { state.filter.group = groupSel.value; draw(); } });
  const statusSel = h('select', { 'aria-label': '状态筛选', onchange: () => { state.filter.status = statusSel.value; draw(); } },
    [['', '全部状态'], ['online', '在线'], ['offline', '离线'], ['unknown', '待检查'], ['upgrade', '可升级']]
      .map(([value, label]) => h('option', { value, selected: value === state.filter.status }, label)));
  const search = h('input', { type: 'search', 'aria-label': '搜索服务器', placeholder: '搜索名称 / 地址 / 主机名', value: state.filter.q, oninput: () => { state.filter.q = search.value; draw(); } });
  const upgradeBtn = h('button', { class: 'btn', onclick: () => upgradeDialog() }, '批量升级');
  const maintenanceBtn = h('button', { class: 'btn', disabled: true, onclick: () =>
    maintenanceDialog(visible().filter((server) => state.selected.has(server.id))) }, '批量运维');
  const refreshButton = h('button', { class: 'btn', onclick: () => refreshServers(false) }, '刷新状态');
  const updateButton = h('button', { class: 'btn', onclick: () => refreshServers(true) }, '检查更新');
  const clearFilters = h('button', { class: 'btn link', hidden: true, onclick: () => {
    state.filter = { q: '', group: '', status: '' };
    search.value = '';
    statusSel.value = '';
    draw();
    search.focus();
  } }, '清除筛选');
  const selectionLabel = h('span', { class: 'muted', role: 'status' });
  const clearSelection = h('button', { class: 'btn small', hidden: true, onclick: () => {
    state.selected.clear();
    syncSelection();
    allBox.focus();
  } }, '取消选择');
  const boxes = new Map();
  const allBox = h('input', { type: 'checkbox', 'aria-label': '选择当前显示的全部服务器', onchange: () => {
    for (const id of boxes.keys()) allBox.checked ? state.selected.add(id) : state.selected.delete(id);
    syncSelection();
  } });
  const stats = [['全部服务器', ''], ['在线', 'online'], ['离线', 'offline'], ['待检查', 'unknown'], ['可升级', 'upgrade']].map(([label, filter]) => {
    const value = h('span', { class: 'value' });
    const button = h('button', { class: 'stat', 'aria-pressed': 'false',
      onclick: () => { state.filter.status = filter; statusSel.value = filter; draw(); },
    }, h('span', { class: 'label' }, label), value);
    return { button, value, filter };
  });
  statsEl.append(...stats.map(({ button }) => button));

  main.append(
    pageHeading('服务器', '', h('div', { class: 'toolbar' },
      canWrite() && h('button', { class: 'btn', onclick: () => openServerImportDialog(opsCtx(), draw) }, '批量导入'),
      h('button', { class: 'btn', onclick: () => exportServersJson(state.servers) }, '导出清单'),
      canWrite() && h('button', { class: 'btn primary', onclick: () => serverDialog() }, '添加服务器'))),
    statsEl,
    h('div', { class: 'toolbar server-filters' },
      search, groupSel, statusSel, clearFilters, h('span', { class: 'spacer' }),
      refreshButton, updateButton),
    fill(selectionEl, selectionLabel, h('span', { class: 'spacer' }), maintenanceBtn, canWrite() && upgradeBtn, clearSelection),
    tableEl);

  async function refreshServers(checkUpgrade) {
    refreshButton.disabled = updateButton.disabled = true;
    try {
      state.servers = await api('POST', '/api/refresh', { checkUpgrade });
      if (main.isConnected) { draw(); toast(checkUpgrade ? '已检查可用更新' : '已刷新服务器状态'); }
    } catch (error) {
      if (main.isConnected) toast(error.message, true);
    } finally {
      refreshButton.disabled = updateButton.disabled = false;
    }
  }

  function visible() {
    const q = state.filter.q.trim().toLowerCase();
    return state.servers.filter((s) =>
      (!state.filter.group || (s.group || '未分组') === state.filter.group) &&
      matchesStatus(s, state.filter.status) &&
      (!q || [s.name, s.url, s.group, s.status.hostname, s.note].some((v) => String(v || '').toLowerCase().includes(q))));
  }

  function matchesStatus(server, filter) {
    return !filter || (filter === 'upgrade' ? server.status.state === 'online' && Boolean(availableUpgrade(server.status.upgrade)) : server.status.state === filter);
  }

  function syncSelection() {
    for (const [id, box] of boxes) box.checked = state.selected.has(id);
    const count = state.selected.size;
    allBox.disabled = boxes.size === 0;
    allBox.checked = boxes.size > 0 && count === boxes.size;
    allBox.indeterminate = count > 0 && !allBox.checked;
    clearSelection.hidden = count === 0;
    maintenanceBtn.disabled = count === 0;
    maintenanceBtn.title = count ? `对已勾选的 ${count} 台服务器执行运维` : '请先勾选服务器';
    selectionEl.classList.toggle('has-selection', count > 0);
    upgradeBtn.textContent = count ? `升级所选（${count}）` : clearFilters.hidden ? '批量升级' : '升级当前筛选结果';
    upgradeBtn.disabled = !visible().some((server) => server.status.state === 'online' && (!count || state.selected.has(server.id)));
    upgradeBtn.title = upgradeBtn.disabled ? '当前范围暂无在线服务器' : '';
    selectionLabel.textContent = count ? `已选择 ${count} 台，共显示 ${boxes.size} 台` : `当前显示 ${boxes.size} / ${state.servers.length} 台`;
  }

  function draw() {
    if (!main.isConnected) return;
    const all = state.servers;
    for (const { button, value, filter } of stats) {
      const count = all.filter((server) => matchesStatus(server, filter)).length;
      button.setAttribute('aria-pressed', String(state.filter.status === filter));
      value.textContent = count;
      value.classList.toggle('bad', filter === 'offline' && count > 0);
      value.classList.toggle('warn', filter === 'upgrade' && count > 0);
    }
    const groups = [...new Set(all.map((s) => s.group || '未分组'))].sort();
    if (state.filter.group && !groups.includes(state.filter.group)) {
      state.filter.group = '';
      toast('原分组已不存在，已切换到全部分组');
    }
    clearFilters.hidden = !state.filter.q && !state.filter.group && !state.filter.status;
    fill(groupSel, h('option', { value: '' }, '全部分组'), groups.map((g) => h('option', { value: g, selected: g === state.filter.group }, g)));
    const list = visible();
    const visibleIds = new Set(list.map((server) => server.id));
    for (const id of state.selected) if (!visibleIds.has(id)) state.selected.delete(id);
    boxes.clear();
    if (!all.length) {
      syncSelection();
      fill(tableEl, h('div', { class: 'empty' }, '还没有服务器。点击右上角“添加服务器”，填入面板地址和 API Key。'));
      return;
    }
    const rows = [];
    for (const g of groups) {
      const members = list.filter((s) => (s.group || '未分组') === g);
      if (!members.length) continue;
      if (groups.length > 1) rows.push(h('tr', { class: 'group-row' }, h('td', { colSpan: 11 }, `${g}（${members.length}）`)));
      rows.push(...members.map(serverRow));
    }
    fill(tableEl, h('table', { class: 'server-table' },
      h('thead', null, h('tr', null,
        h('th', null, allBox), h('th', null, '服务器'), h('th', null, '状态'), h('th', { class: 'server-detail-column' }, '版本'), h('th', { class: 'server-secondary-column' }, '系统'),
        h('th', { class: 'server-detail-column' }, 'CPU'), h('th', { class: 'server-detail-column' }, '内存'), h('th', { class: 'server-detail-column' }, '磁盘'),
        h('th', { class: 'server-secondary-column' }, '负载'), h('th', null, '容器'), h('th', null, '管理'))),
      h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colSpan: 11, class: 'empty' }, '没有匹配的服务器')))));
    syncSelection();
  }

  function serverRow(s) {
    const st = s.status;
    const on = st.state === 'online';
    const disk = (st.disks || []).reduce((a, d) => (!a || d.percent > a.percent ? d : a), null);
    const diskTitle = (st.disks || []).map((d) => `${d.path}  ${fmtBytes(d.used)} / ${fmtBytes(d.total)}`).join('\n');
    const box = h('input', {
      type: 'checkbox', 'aria-label': `选择 ${s.name}`, checked: state.selected.has(s.id),
      onchange: () => { box.checked ? state.selected.add(s.id) : state.selected.delete(s.id); syncSelection(); },
    });
    boxes.set(s.id, box);
    const nextVer = on ? availableUpgrade(st.upgrade) : '';
    const verTitle = [
      st.upgrade?.newVersion && `分支推荐：${st.upgrade.newVersion}`,
      st.upgrade?.latestVersion && `最新稳定：${st.upgrade.latestVersion}`,
      st.upgrade?.testVersion && `测试版：${st.upgrade.testVersion}`,
    ].filter(Boolean).join('\n');
    return h('tr', null,
      h('td', null, box),
      h('td', { class: 'name-cell' },
        h('div', null, h('a', { href: serverHref(s.id), title: '进入服务器管理' }, s.name)),
        h('div', { class: 'sub' }, [st.hostname, s.note].filter(Boolean).join(' · ') || s.url)),
      h('td', null, on
        ? h('span', { class: 'badge ok', title: `运行 ${fmtUptime(st.uptime)}\n检查于 ${fmtTime(st.checkedAt)}` }, '在线')
        : h('span', { class: `badge ${st.state === 'offline' ? 'bad' : ''}`, title: st.error || '' }, st.state === 'offline' ? '离线' : '待检查'),
      !on && st.error && h('div', { class: 'server-error muted', title: st.error }, st.error)),
      h('td', { class: 'num server-detail-column' }, st.version || '-', ' ',
        nextVer && h('span', { class: 'badge warn', title: verTitle || `可升级到 ${nextVer}` }, `→ ${nextVer}`)),
      h('td', { class: 'wrap server-secondary-column', title: [st.os, st.arch, st.kernel].filter(Boolean).join(' / ') }, on ? st.os || '-' : '-'),
      h('td', { class: 'server-detail-column' }, on ? meter(st.cpu, `${st.cpuCores} 核`) : '-'),
      h('td', { class: 'server-detail-column' }, on ? meter(st.mem?.percent, `${fmtBytes(st.mem?.used)} / ${fmtBytes(st.mem?.total)}`) : '-'),
      h('td', { class: 'server-detail-column' }, on && disk ? meter(disk.percent, diskTitle) : '-'),
      h('td', { class: 'num server-secondary-column' }, on && st.load?.[0] != null ? st.load.map((n) => Number(n).toFixed(2)).join(' ') : '-'),
      h('td', { class: 'num' }, on && st.containers
        ? h('a', { href: serverHref(s.id, 'containers') }, `${st.containers.running} / ${st.containers.total}`)
        : '-'),
      h('td', { class: 'actions' },
        h('a', { class: 'btn link', href: serverHref(s.id, 'files') }, '文件'),
        h('button', { class: 'btn link', 'aria-label': `更多操作 ${s.name}`, onclick: () => serverActions(s) }, '更多')));
  }

  function serverActions(server) {
    const close = modal(`${server.name} · 更多操作`, h('div', { class: 'server-more-actions' },
      h('a', { class: 'btn', href: serverHref(server.id), onclick: () => close() }, '打开服务器概览'),
      h('a', { class: 'btn', href: server.url, target: '_blank', rel: 'noopener noreferrer' }, '打开原面板 ↗'),
      h('button', { class: 'btn', onclick: busy(async () => {
        const refreshed = await api('POST', `/api/servers/${server.id}/refresh`);
        Object.assign(server, refreshed);
        draw(); close(); toast('服务器状态已刷新');
      }) }, '刷新服务器状态'),
      h('button', { class: 'btn', onclick: () => { close(); maintenanceDialog([server]); } }, '运维'),
      canWrite() && h('button', { class: 'btn', onclick: () => { close(); serverDialog(server); } }, '编辑服务器'),
      canWrite() && h('button', { class: 'btn danger', onclick: busy(async () => { close(); await removeServer(server); }) }, '移除服务器')));
  }

  async function removeServer(s) {
    if (!(await confirmDialog('删除服务器', `确定从列表中移除“${s.name}”吗？只会删除本程序里的记录，不影响服务器本身。`, { danger: true, label: '删除' }))) return;
    await api('DELETE', `/api/servers/${s.id}`);
    await loadServers();
    draw();
  }

  function serverDialog(s) {
    const f = {
      name: h('input', { type: 'text', value: s?.name || '', maxLength: 60 }),
      url: h('input', { type: 'text', value: s?.url || '', placeholder: 'https://example.com:10086' }),
      apiKey: h('input', { type: 'password', autocomplete: 'off', placeholder: s ? '留空表示不修改' : '' }),
      keyId: h('input', { type: 'text', value: s?.keyId || '', placeholder: '可选' }),
      group: h('input', { type: 'text', value: s?.group || '', maxLength: 40, placeholder: '可选，如：生产' }),
      note: h('input', { type: 'text', value: s?.note || '', maxLength: 200, placeholder: '可选' }),
      skipTls: h('input', { type: 'checkbox', checked: !!s?.skipTls }),
    };
    modal(s ? '编辑服务器' : '添加服务器', h('div', null,
      h('div', { class: 'grid2' }, field('名称', f.name), field('分组', f.group)),
      field('面板地址', f.url, '只填协议、域名或 IP、端口，不要带安全入口路径'),
      field('API Key', f.apiKey, '在面板“面板设置 → API 接口”中开启并复制；需把本程序的出口 IP 加入白名单'),
      h('div', { class: 'grid2' }, field('Key ID', f.keyId, '面板启用多个 API Key 时填写'), field('备注', f.note)),
      check('跳过 TLS 证书校验（面板使用自签名证书时勾选）', f.skipTls)),
    [{
      label: '保存并测试连接',
      onClick: async () => {
        const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.type === 'checkbox' ? el.checked : el.value]));
        const saved = await (s ? api('PUT', `/api/servers/${s.id}`, body) : api('POST', '/api/servers', body));
        await loadServers();
        draw();
        if (saved.status.state === 'online') toast(`连接成功：${saved.status.version || ''} ${saved.status.hostname || ''}`);
        else toast(`已保存，但连接失败：${saved.status.error}`, true);
      },
    }]);
  }

  function upgradeDialog() {
    const candidates = visible().filter((s) => state.selected.has(s.id));
    const pool = (candidates.length ? candidates : visible()).filter((s) => s.status.state === 'online');
    if (!pool.length) return toast(candidates.length ? '所选服务器均不在线' : '当前没有在线的服务器');
    openUpgradeDialog(opsCtx(), pool, draw);
  }

  const tick = () => loadServers().then(draw).catch((e) => { if (main.isConnected) toast(e.message, true); });
  tick();
  state.timer = setInterval(() => { if (!document.hidden && !$('#modal-root').childElementCount) tick(); }, 15000);
}

// ---------- 容器 ----------
const STATE_BADGE = { running: 'ok', exited: 'bad', dead: 'bad', paused: 'warn', restarting: 'warn', created: '' };
const STATE_LABEL = { running: '运行中', exited: '已停止', dead: '异常退出', paused: '已暂停', restarting: '重启中', created: '已创建', removing: '删除中' };

const containerActions = {
  start: { label: '启动', states: ['created', 'exited'] },
  stop: { label: '停止', states: ['running'] },
  restart: { label: '重启', states: ['running'] },
  pause: { label: '暂停', states: ['running'] },
  unpause: { label: '恢复', states: ['paused'] },
};

function viewContainers(main, { server, tab: initialTab = 'containers' } = {}) {
  if (!server) main.append(pageHeading('容器与编排', '', h('a', { class: 'btn', href: '#/maintenance' }, '返回运维中心')));
  let tab = initialTab;
  let scope = server?.id || state.containerScope;
  let groups = [];
  let requestVersion = 0;
  let ready = false;
  let searchTimer = null;
  state.cleanup = () => { clearTimeout(searchTimer); requestVersion++; };
  const picked = new Map();
  const boxes = new Map();
  const visibleContainers = new Map();
  const filterKey = () => `${scope}:${tab}`;
  const serverSel = h('select', { 'aria-label': '服务器', hidden: !!server, onchange: () => {
    rememberFilters();
    scope = serverSel.value;
    state.containerScope = scope;
    restoreFilters();
    reload();
  } });
  const stateSel = h('select', { 'aria-label': '状态', hidden: tab !== 'containers', onchange: () => reload() },
    [['all', '全部状态'], ['running', '运行中'], ['exited', '已停止'], ['paused', '已暂停'], ['restarting', '重启中'], ['created', '已创建']]
      .map(([value, label]) => h('option', { value }, label)));
  const unusedOnlyBox = h('input', { type: 'checkbox', onchange: () => { rememberFilters(); draw(); } });
  const unusedWrap = h('label', { class: 'check ops-unused-toggle', hidden: tab !== 'images' }, unusedOnlyBox, '仅看未使用镜像');
  const search = h('input', { type: 'search', 'aria-label': '按名称或标识筛选', placeholder: tab === 'images' ? '按镜像标签 / ID 过滤' : '按名称搜索',
    oninput: scheduleSearch, oncompositionend: scheduleSearch });
  const tabsEl = h('div', { class: 'tabs', hidden: !!server });
  const batchEl = h('div', { class: 'toolbar container-selection' });
  const listEl = h('div', { class: 'card' });
  const selectionLabel = h('span', { class: 'muted', role: 'status' });
  const batchActions = h('span', { class: 'toolbar' });
  const allBox = h('input', { type: 'checkbox', 'aria-label': '选择当前结果全部条目', onchange: () => {
    if (!ready) return;
    for (const [key, value] of visibleContainers) allBox.checked ? picked.set(key, value) : picked.delete(key);
    syncSelection();
  } });
  const clearSelection = h('button', { class: 'btn small', hidden: true, onclick: () => { picked.clear(); syncSelection(); } }, '取消选择');
  const clearFilters = h('button', { type: 'button', class: 'btn link', onclick: () => {
    search.value = '';
    stateSel.value = 'all';
    unusedOnlyBox.checked = false;
    if (tab === 'images') {
      rememberFilters();
      draw();
    } else {
      reload();
    }
    search.focus();
  } }, '清除筛选');
  const deployButton = h('button', { class: 'btn primary', hidden: tab !== 'composes', onclick: () => composeDialog() }, '部署 Compose');
  const createButton = h('button', { class: 'btn primary', hidden: tab !== 'containers', onclick: () => createDialog() }, '创建容器');
  main.append(
    tabsEl,
    h('div', { class: 'toolbar container-actions', hidden: !canWrite() },
      h('span', { class: 'spacer' }),
      canWrite() && h('button', { type: 'button', class: 'btn', onclick: () => {
        const targetScope = server?.id || (scope !== 'all' ? scope : '');
        location.hash = targetScope ? `#/maintenance?tab=docker&server=${encodeURIComponent(targetScope)}` : '#/maintenance?tab=docker';
      } }, '清理 Docker'),
      canWrite() && h('button', { class: 'btn', onclick: () => pullDialog() }, '拉取镜像'),
      canWrite() && deployButton, canWrite() && createButton),
    h('form', { class: 'toolbar container-filters', onsubmit: (event) => { event.preventDefault(); reload(); } },
      serverSel, stateSel, unusedWrap, search, h('button', { type: 'submit', class: 'btn' }, '搜索'), clearFilters,
      h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn', onclick: () => reload() }, '刷新列表')),
    fill(batchEl, selectionLabel, h('span', { class: 'spacer' }), batchActions, clearSelection),
    listEl);

  function rememberFilters() {
    state.containerFilters.set(filterKey(), { name: search.value, status: stateSel.value, unusedOnly: unusedOnlyBox.checked });
    clearFilters.hidden = !search.value && stateSel.value === 'all' && !unusedOnlyBox.checked;
  }

  function scheduleSearch(event) {
    rememberFilters();
    if (tab === 'images') {
      if (ready) draw();
      return;
    }
    invalidate('正在筛选…');
    clearTimeout(searchTimer);
    if (!event.isComposing) searchTimer = setTimeout(reload, 300);
  }

  function restoreFilters() {
    const filter = state.containerFilters.get(filterKey());
    search.value = filter?.name || '';
    stateSel.value = filter?.status || 'all';
    unusedOnlyBox.checked = !!filter?.unusedOnly;
    stateSel.hidden = tab !== 'containers';
    unusedWrap.hidden = tab !== 'images';
    search.placeholder = tab === 'images' ? '按镜像标签 / ID 过滤' : '按名称搜索';
    clearFilters.hidden = !search.value && stateSel.value === 'all' && !unusedOnlyBox.checked;
  }

  function drawTabs() {
    deployButton.hidden = tab !== 'composes';
    createButton.hidden = tab !== 'containers';
    fill(tabsEl, [['containers', '容器'], ['composes', 'Compose 编排'], ['images', '本地镜像']].map(([id, label]) =>
      h('button', { class: id === tab ? 'active' : '', 'aria-current': id === tab ? 'page' : null, onclick: () => {
        rememberFilters();
        tab = id;
        restoreFilters();
        drawTabs();
        reload();
      } }, label)));
  }

  function invalidate(message) {
    requestVersion++;
    ready = false;
    groups = [];
    picked.clear();
    boxes.clear();
    visibleContainers.clear();
    syncSelection();
    fill(listEl, h('div', { class: 'empty' }, message));
  }

  async function reload() {
    clearTimeout(searchTimer);
    searchTimer = null;
    if (!main.isConnected) return;
    rememberFilters();
    invalidate('加载中…');
    const version = requestVersion;
    try {
      const query = new URLSearchParams({ server: scope });
      if (tab !== 'images') query.set('name', search.value.trim());
      if (tab === 'containers') query.set('state', stateSel.value);
      const result = await api('GET', `/api/${tab}?${query}`);
      if (!main.isConnected || version !== requestVersion) return;
      groups = result;
      ready = true;
      draw();
    } catch (error) {
      if (main.isConnected && version === requestVersion) {
        selectionLabel.textContent = '查询失败，请刷新列表后操作';
        fill(listEl, h('div', { class: 'empty', role: 'status' }, error.message));
      }
    }
  }

  function draw() {
    boxes.clear();
    visibleContainers.clear();
    const errors = groups.filter((group) => group.error);
    let rows;
    let head;
    if (tab === 'images') {
      const q = search.value.trim().toLowerCase();
      const onlyUnused = unusedOnlyBox.checked;
      rows = groups.flatMap((group) => (group.items || [])
        .filter((img) => (!onlyUnused || !img.isUsed) && (!q || String(img.id || '').toLowerCase().includes(q) || (img.tags || []).some((t) => String(t).toLowerCase().includes(q))))
        .map((img) => imageRow(group, img)));
      head = [...(canWrite() ? [allBox] : []), ...(!server ? ['服务器'] : []), '镜像标签', '镜像 ID', '大小', '使用状态', '创建时间', ...(canWrite() ? ['操作'] : [])];
    } else {
      rows = groups.flatMap((group) => (group.items || []).map((item) => tab === 'containers' ? containerRow(group, item) : composeRow(group, item)));
      head = tab === 'containers'
        ? [...(canWrite() ? [allBox] : []), ...(!server ? ['服务器'] : []), '名称', '镜像', '状态', '端口', '运行时长', '来源', '操作']
        : [...(!server ? ['服务器'] : []), '名称', '容器', '路径', '创建时间', '操作'];
    }
    fill(listEl,
      errors.length > 0 && h('div', { class: 'banner' }, errors.map((group) => h('div', null, `${group.serverName}：${group.error}`))),
      h('table', { class: 'container-table' },
        h('thead', null, h('tr', null, head.map((label) => h('th', {
          class: ['服务器', '镜像', '镜像 ID', '端口', '运行时长', '来源', '路径', '创建时间'].includes(label) ? 'container-detail-column' : null,
        }, label)))),
        h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colSpan: head.length, class: 'empty' }, '没有符合当前筛选的结果')))));
    syncSelection();
  }

  function syncSelection() {
    for (const key of picked.keys()) if (!visibleContainers.has(key)) picked.delete(key);
    for (const [key, box] of boxes) box.checked = picked.has(key);
    allBox.disabled = !ready || boxes.size === 0;
    allBox.checked = boxes.size > 0 && picked.size === boxes.size;
    allBox.indeterminate = picked.size > 0 && !allBox.checked;
    batchEl.hidden = (tab !== 'containers' && tab !== 'images') || !canWrite();
    clearSelection.hidden = picked.size === 0;
    selectionLabel.textContent = !ready ? '等待查询结果' : `已选择 ${picked.size} / ${boxes.size} 个当前结果`;
    if (tab === 'images') {
      fill(batchActions, picked.size > 0 && h('button', {
        class: 'btn small danger',
        onclick: busy(() => removeImagesDialog([...picked.values()])),
      }, `批量删除镜像（${picked.size}）`));
      return;
    }
    fill(batchActions, picked.size > 0 && Object.entries(containerActions).map(([operation, { label, states }]) => {
      const items = [...picked.values()].filter((item) => states.includes(item.state));
      if (!items.length) return null;
      return h('button', { class: 'btn small', onclick: busy(() => {
        const byServer = new Map();
        for (const { serverId, name } of items) {
          if (!byServer.has(serverId)) byServer.set(serverId, []);
          byServer.get(serverId).push(name);
        }
        const targets = [...byServer].map(([serverId, names]) => ({ serverId, names }));
        return operate(targets, operation, picked.size);
      }) }, `${label}（${items.length}）`);
    }));
  }

  async function removeImagesDialog(items) {
    if (!items.length) return;
    const hasUsed = items.some((x) => x.isUsed);
    const forceBox = h('input', { type: 'checkbox' });
    let ok = false;
    await new Promise((resolve) => {
      modal('删除本地镜像', h('div', null,
        h('p', null, `即将删除以下 ${items.length} 个镜像：`),
        h('ul', { class: 'ops-import-list' }, items.slice(0, 10).map((x) => h('li', null, `${x.serverName} · ${x.label}`)),
          items.length > 10 && h('li', { class: 'muted' }, `等共 ${items.length} 个镜像`)),
        hasUsed && h('p', { class: 'banner' }, '提示：所选镜像中包含标记为“使用中”的镜像，未勾选强制删除时面板可能会拒绝删除。'),
        check('强制删除（force，移除多标签或被引用镜像）', forceBox)),
      [{ label: '确认删除', danger: true, onClick: () => { ok = true; } }]);
      const root = $('#modal-root').lastElementChild;
      new MutationObserver((_, obs) => {
        if (!root.isConnected) { obs.disconnect(); resolve(); }
      }).observe($('#modal-root'), { childList: true });
    });
    if (!ok || !main.isConnected) return;
    const byServer = new Map();
    for (const item of items) {
      byServer.set(item.serverId, [...(byServer.get(item.serverId) || []), item.id]);
    }
    const targets = [...byServer].map(([serverId, ids]) => ({ serverId, ids }));
    showJob(await api('POST', '/api/images/remove', { targets, force: forceBox.checked }));
    await reload();
  }

  function imageRow(group, img) {
    const key = `${group.serverId}\n${img.id}`;
    const shortId = String(img.id || '').replace(/^sha256:/, '').slice(0, 12) || '-';
    const tagText = img.tags?.length ? img.tags.join(', ') : '<none>';
    const target = { serverId: group.serverId, serverName: group.serverName, id: img.id, label: img.tags?.[0] || shortId, isUsed: !!img.isUsed };
    visibleContainers.set(key, target);
    const box = h('input', {
      type: 'checkbox',
      'aria-label': `选择镜像 ${target.label}`,
      onchange: () => { box.checked ? picked.set(key, target) : picked.delete(key); syncSelection(); },
    });
    boxes.set(key, box);
    return h('tr', null,
      canWrite() && h('td', null, box),
      !server && h('td', { class: 'container-detail-column' }, h('a', { href: serverHref(group.serverId, 'images') }, group.serverName)),
      h('td', { class: 'container-name mono', title: tagText }, tagText,
        !server && h('div', { class: 'container-mobile-detail' }, h('a', { href: serverHref(group.serverId, 'images') }, group.serverName))),
      h('td', { class: 'mono container-detail-column', title: img.id }, shortId),
      h('td', { class: 'num' }, fmtBytes(img.size)),
      h('td', null, img.isUsed ? h('span', { class: 'badge ok' }, '使用中') : h('span', { class: 'badge' }, '未使用')),
      h('td', { class: 'num container-detail-column' }, img.createdAt || '-'),
      canWrite() && h('td', { class: 'actions' },
        h('button', { class: 'btn link danger', onclick: busy(() => removeImagesDialog([target])) }, '删除')));
  }

  function validTargets(targets) {
    return ready && main.isConnected && targets.length > 0 && targets.every((target) => target.names.length > 0 &&
      target.names.every((name) => visibleContainers.has(`${target.serverId}\n${name}`)));
  }

  async function operate(targets, operation, selectedCount = 0) {
    if (!validTargets(targets)) throw new Error('当前结果已变化，请重新选择容器');
    const version = requestVersion;
    const label = operation === 'remove' ? '删除' : containerActions[operation].label;
    if (selectedCount || !['start', 'unpause'].includes(operation)) {
      const count = targets.reduce((n, t) => n + t.names.length, 0);
      const message = h('div', null,
        h('p', null, `将${label} ${targets.length} 台服务器上的 ${count} 个容器。`),
        selectedCount > count && h('p', { class: 'muted' }, `另有 ${selectedCount - count} 个容器状态不适用，已排除。`),
        h('ul', { class: 'ops-import-list' }, targets.map(({ serverId, names }) =>
          h('li', { class: 'wrap' }, `${groups.find((g) => g.serverId === serverId).serverName} · ${names.join('、')}`))),
        operation === 'remove' && h('p', { class: 'error' }, '容器内未挂载到主机的数据会丢失，且无法恢复。'));
      if (!await confirmDialog(`${label}容器`, message, { danger: operation === 'remove', label })) return;
    }
    if (version !== requestVersion || !validTargets(targets)) throw new Error('当前结果已变化，请重新选择容器');
    showJob(await api('POST', '/api/containers/operate', { targets, operation }));
    await reload();
  }

  function containerMore(group, container) {
    const target = [{ serverId: group.serverId, names: [container.name] }];
    const source = container.isFromApp ? `应用商店${container.appInstallName || container.appName ? ` · ${container.appInstallName || container.appName}` : ''}`
      : container.isFromCompose ? 'Compose 编排' : '独立容器';
    const close = modal(`${container.name} · ${canWrite() ? '更多操作' : '详情'}`, h('div', { class: 'server-more-actions row-more-actions' },
      rowDetails([
        ['服务器', group.serverName], ['镜像', container.imageName], ['状态', STATE_LABEL[container.state] || '未知状态'],
        ['端口', (container.ports || []).join('\n')], ['运行时长', container.runTime], ['来源', source],
      ]),
      h('button', { class: 'btn', onclick: () => { close(); openContainerLogsModal(opsCtx(), group.serverId, group.serverName, container.name, 'container'); } }, '查看日志'),
      canWrite() && [
        container.state === 'running' && ['restart', 'pause'].map((op) =>
          h('button', { class: 'btn', onclick: busy(async () => { close(); await operate(target, op); }) }, `${containerActions[op].label}容器`)),
        h('button', { class: 'btn', onclick: () => { close(); upgradeContainerDialog(group, container); } }, '升级镜像'),
        h('button', { class: 'btn danger', onclick: busy(async () => { close(); await operate(target, 'remove'); }) }, '删除容器'),
      ]));
  }

  function rowDetails(entries) {
    return h('dl', null, entries.map(([label, value]) => h('div', { class: 'server-fact' },
      h('dt', null, label), h('dd', { class: 'wrap' }, value || '-'))));
  }

  function containerRow(group, container) {
    const key = `${group.serverId}\n${container.name}`;
    const target = { serverId: group.serverId, name: container.name, state: container.state };
    visibleContainers.set(key, target);
    const box = h('input', { type: 'checkbox', 'aria-label': `选择 ${group.serverName} 的 ${container.name}`, onchange: () => {
      box.checked ? picked.set(key, target) : picked.delete(key);
      syncSelection();
    } });
    boxes.set(key, box);
    const primary = ['start', 'stop', 'unpause'].find((op) => containerActions[op].states.includes(container.state));
    return h('tr', null,
      canWrite() && h('td', null, box),
      !server && h('td', { class: 'container-detail-column' }, h('a', { href: serverHref(group.serverId, 'containers') }, group.serverName)),
      h('td', { class: 'container-name' }, container.name, !server && h('div', { class: 'container-mobile-detail' },
        h('a', { href: serverHref(group.serverId, 'containers') }, group.serverName))),
      h('td', { class: 'wrap mono container-detail-column', title: container.imageName }, container.imageName),
      h('td', null, h('span', { class: `badge ${STATE_BADGE[container.state] ?? ''}`, title: container.state }, STATE_LABEL[container.state] || '未知状态')),
      h('td', { class: 'wrap mono container-detail-column', title: (container.ports || []).join('\n') }, (container.ports || []).join(', ') || '-'),
      h('td', { class: 'num container-detail-column' }, container.runTime || '-'),
      h('td', { class: 'container-detail-column' }, container.isFromApp ? h('span', { class: 'badge', title: container.appInstallName || container.appName }, '应用商店')
        : container.isFromCompose ? h('span', { class: 'badge' }, 'Compose') : h('span', { class: 'muted' }, '独立')),
      h('td', { class: 'actions' }, canWrite() && [
        primary && h('button', { class: 'btn link', onclick: busy(() => operate([{ serverId: group.serverId, names: [container.name] }], primary)) }, containerActions[primary].label),
        !container.isFromApp && !container.isFromCompose && h('button', { class: 'btn link', onclick: busy(() =>
          openContainerSettings({ api, h, field, check, modal, toast, showJob, isActive: () => main.isConnected }, group, container, reload)) }, '编辑设置'),
      ],
      h('button', { class: 'btn link', onclick: () => openContainerLogsModal(opsCtx(), group.serverId, group.serverName, container.name, 'container') }, '日志'),
      h('button', { class: 'btn link', 'aria-label': `${canWrite() ? '更多操作' : '容器详情'} ${container.name}`, onclick: () => containerMore(group, container) }, canWrite() ? '更多' : '详情')));
  }

  async function operateCompose(group, compose, operation, label, danger = false) {
    if (operation !== 'up' && operation !== 'start' && !(await confirmDialog(`${label}编排`,
      operation === 'down' ? `确定对“${compose.name}”执行 down 吗？编排内的容器会被停止并移除，数据卷与 compose 文件保留。` : `确定${label}“${compose.name}”吗？`,
      { danger, label }))) return;
    if (!main.isConnected) return;
    showJob(await api('POST', '/api/composes/operate', { serverId: group.serverId, name: compose.name, path: compose.path, operation }));
    await reload();
  }

  function composeMore(group, compose) {
    const close = modal(`${compose.name} · ${canWrite() ? '编排操作' : '详情'}`, h('div', { class: 'server-more-actions row-more-actions' },
      rowDetails([
        ['服务器', group.serverName], ['运行 / 全部容器', `${compose.runningCount ?? 0} / ${compose.containerCount ?? 0}`],
        ['路径', compose.path], ['创建时间', compose.createdAt], ['来源', compose.createdBy === 'Apps' ? '应用商店' : compose.createdBy],
      ]),
      compose.path && h('button', { class: 'btn', onclick: () => { close(); openContainerLogsModal(opsCtx(), group.serverId, group.serverName, compose.path, 'compose'); } }, '查看日志'),
      canWrite() && [
        h('button', { class: 'btn', onclick: busy(async () => { close(); await operateCompose(group, compose, 'restart', '重启'); }) }, '重启编排'),
        h('button', { class: 'btn', onclick: busy(async () => { close(); await operateCompose(group, compose, 'stop', '停止'); }) }, '停止编排'),
        h('button', { class: 'btn danger', onclick: busy(async () => { close(); await operateCompose(group, compose, 'down', '移除容器', true); }) }, 'Down（移除编排容器）'),
      ]));
  }

  function composeRow(group, compose) {
    return h('tr', null,
      !server && h('td', { class: 'container-detail-column' }, h('a', { href: serverHref(group.serverId, 'composes') }, group.serverName)),
      h('td', { class: 'container-name' }, compose.name, ' ', compose.createdBy === 'Apps' && h('span', { class: 'badge' }, '应用商店'),
        !server && h('div', { class: 'container-mobile-detail' }, h('a', { href: serverHref(group.serverId, 'composes') }, group.serverName))),
      h('td', { class: 'num' }, `${compose.runningCount ?? 0} / ${compose.containerCount ?? 0}`),
      h('td', { class: 'wrap mono container-detail-column', title: compose.path }, compose.path || '-'),
      h('td', { class: 'num container-detail-column' }, compose.createdAt || '-'),
      h('td', { class: 'actions' }, canWrite() && [
        h('button', { class: 'btn link', onclick: busy(() => operateCompose(group, compose, 'up', '启动')) }, '启动'),
      ], h('button', { class: 'btn link', 'aria-label': `${canWrite() ? '更多编排操作' : '编排详情'} ${compose.name}`, onclick: () => composeMore(group, compose) }, canWrite() ? '更多' : '详情')));
  }

  const defaultTargets = () => (server?.id ? [server.id] : serverSel.value && serverSel.value !== 'all' ? [serverSel.value] : []);
  const targetPicker = () => server
    ? { el: h('div', { class: 'muted' }, server.name), value: () => [server.id] }
    : serverPicker(defaultTargets());

  function upgradeContainerDialog(g, c) {
    const image = h('input', { type: 'text', value: c.imageName || '' });
    const force = h('input', { type: 'checkbox', checked: true });
    modal(`升级容器 ${c.name}`, h('div', null,
      h('p', { class: 'muted' }, `服务器：${g.serverName}。面板会用新镜像重建该容器，原有的端口、挂载、环境变量配置保留。`),
      field('目标镜像', image, '保持镜像名不变并勾选强制拉取，可更新到同标签的最新镜像'),
      check('强制拉取镜像', force)),
    [{
      label: '升级',
      onClick: async () => {
        showJob(await api('POST', '/api/containers/upgrade', { targets: [{ serverId: g.serverId, names: [c.name] }], image: image.value.trim(), forcePull: force.checked }));
        await reload();
      },
    }]);
  }

  function createDialog() {
    const picker = targetPicker();
    const f = {
      name: h('input', { type: 'text', placeholder: 'my-app' }),
      image: h('input', { type: 'text', placeholder: 'nginx:1.27' }),
      ports: h('textarea', { rows: 2, placeholder: '8080:80\n127.0.0.1:5353:53/udp' }),
      volumes: h('textarea', { rows: 2, placeholder: '/opt/my-app/data:/data\n/etc/localtime:/etc/localtime:ro' }),
      env: h('textarea', { rows: 2, placeholder: 'TZ=Asia/Shanghai' }),
      restartPolicy: h('select', null, ['unless-stopped', 'always', 'on-failure', 'no'].map((v) => h('option', { value: v }, v))),
      network: h('input', { type: 'text', value: 'bridge' }),
      forcePull: h('input', { type: 'checkbox' }),
    };
    modal('创建容器', h('div', null,
      block('目标服务器', picker.el),
      h('div', { class: 'grid2' }, field('容器名称', f.name), field('镜像', f.image)),
      field('端口映射', f.ports, '每行一条：主机端口:容器端口[/udp]'),
      field('目录挂载', f.volumes, '每行一条：主机目录或卷名:/容器目录[:ro]'),
      field('环境变量', f.env, '每行一条：KEY=VALUE'),
      h('div', { class: 'grid2' }, field('重启策略', f.restartPolicy), field('网络', f.network)),
      check('强制拉取镜像', f.forcePull)),
    [{
      label: '创建',
      onClick: async () => {
        const spec = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.type === 'checkbox' ? el.checked : el.value]));
        showJob(await api('POST', '/api/containers/create', { serverIds: picker.value(), spec }));
        await reload();
      },
    }], { wide: true });
  }

  function composeDialog() {
    const picker = targetPicker();
    const name = h('input', { type: 'text', placeholder: 'my-stack' });
    const file = h('textarea', { rows: 12, placeholder: 'services:\n  web:\n    image: nginx:1.27\n    ports:\n      - "8080:80"\n    restart: unless-stopped' });
    const env = h('textarea', { rows: 3, placeholder: 'KEY=VALUE（可选，写入 .env）' });
    const force = h('input', { type: 'checkbox' });
    modal('部署 Compose 编排', h('div', null,
      block('目标服务器', picker.el),
      field('编排名称', name, '小写字母、数字、_ -；同时作为面板中的目录名'),
      field('docker-compose.yml', file),
      field('环境变量', env),
      check('强制拉取镜像', force)),
    [{
      label: '部署',
      onClick: async () => {
        showJob(await api('POST', '/api/composes/create', { serverIds: picker.value(), name: name.value.trim(), file: file.value, env: env.value, forcePull: force.checked }));
        tab = 'composes';
        stateSel.hidden = true;
        drawTabs();
        await reload();
      },
    }], { wide: true });
  }

  function pullDialog() {
    const picker = targetPicker();
    const image = h('input', { type: 'text', placeholder: 'redis:7' });
    modal(server ? '拉取镜像' : '批量拉取镜像', h('div', null, block('目标服务器', picker.el), field('镜像', image)),
      [{ label: '拉取', onClick: async () => { showJob(await api('POST', '/api/images/pull', { serverIds: picker.value(), image: image.value.trim() })); if (tab === 'images') await reload(); } }]);
  }

  (async () => {
    try {
      if (!server) await loadServers();
    } catch (e) {
      return fill(listEl, h('div', { class: 'empty' }, e.message));
    }
    if (!main.isConnected) return;
    fill(serverSel, h('option', { value: 'all' }, '全部服务器'),
      state.servers.map((s) => h('option', { value: s.id }, s.name)));
    if (!server && !state.servers.some((item) => item.id === scope)) scope = state.containerScope = 'all';
    serverSel.value = scope;
    restoreFilters();
    drawTabs();
    reload();
  })();
}

// ---------- 任务 ----------
function viewJobs(main) {
  const query = new URLSearchParams(location.hash.split('?')[1] || '');
  let focusedId = query.get('job');
  if (focusedId) state.jobFilter = 'all';
  const listEl = h('div', { class: 'job-list' });
  const feedback = h('span', { class: 'muted', role: 'status' });
  const statusSelect = h('select', {
    'aria-label': '筛选任务状态',
    onchange: applyFilters,
  }, [['all', '全部状态'], ['running', '执行中'], ['failed', '失败'], ['success', '成功']]
    .map(([value, label]) => h('option', { value, selected: state.jobFilter === value }, label)));
  const search = h('input', { type: 'search', placeholder: '搜索任务 / 服务器 / 用户 / 信息', 'aria-label': '搜索任务', oninput: applyFilters });
  const clear = h('button', { class: 'btn link', hidden: true, onclick: () => {
    search.value = '';
    statusSelect.value = 'all';
    applyFilters();
    search.focus();
  } }, '清除筛选');
  let jobs = [];
  let loading = false;
  let focused = false;
  const cards = new Map();
  const outputExpanded = new Set();
  main.append(
    pageHeading('任务', '显示执行中的任务和最近完成的 50 项任务，重启后清空。'),
    h('div', { class: 'toolbar server-filters' }, search, statusSelect, clear, feedback, h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: busy(load) }, '刷新任务')),
    listEl);

  function applyFilters() {
    if (focusedId) {
      cards.get(focusedId)?.details.classList.remove('job-focused');
      focusedId = null;
      history.replaceState(null, '', '#/jobs');
    }
    state.jobFilter = statusSelect.value;
    draw();
  }

  function draw() {
    if (!main.isConnected) return;
    const q = search.value.trim().toLowerCase();
    const matches = (value) => String(value ?? '').toLowerCase().includes(q);
    const filtered = jobs.filter((job) =>
      (state.jobFilter === 'all' || job.status === state.jobFilter) &&
      (!q || matches(job.title) || matches(job.user) || job.items.some((item) => matches(item.name) || matches(item.message))));
    clear.hidden = !search.value && state.jobFilter === 'all';
    feedback.textContent = `显示 ${filtered.length} / ${jobs.length} 项 · 其中 ${filtered.filter((job) => job.status === 'running').length} 项执行中`;
    if (focusedId && !jobs.some((job) => job.id === focusedId)) feedback.textContent += ' · 指定任务已清除或不存在';
    if (!filtered.length) {
      fill(listEl, h('div', { class: 'card empty' }, jobs.length ? '没有符合筛选条件的任务' : '暂无任务'));
      return;
    }
    for (const job of filtered) {
      let card = cards.get(job.id);
      if (!card) {
        const details = h('details', {
          class: `card job-card${job.id === focusedId ? ' job-focused' : ''}`,
          open: state.jobExpanded.has(job.id) || job.id === focusedId || job.status === 'running',
          ontoggle: () => { details.open ? state.jobExpanded.add(job.id) : state.jobExpanded.delete(job.id); },
        });
        const summary = h('summary', { class: 'job-summary' });
        const content = h('div', { class: 'job-content' });
        details.append(summary, content);
        card = { details, summary, content, signature: '' };
        cards.set(job.id, card);
      }
      const signature = JSON.stringify(job);
      if (card.signature !== signature) {
        const ok = job.items.filter((item) => item.status === 'success').length;
        const failed = job.items.filter((item) => item.status === 'failed').length;
        fill(card.summary,
          h('strong', null, job.title),
          h('span', { class: `badge ${JOB_BADGE[job.status][1]}` }, JOB_BADGE[job.status][0]),
          h('span', { class: 'muted' }, `成功 ${ok} · 失败 ${failed} · 共 ${job.items.length}`),
          h('span', { class: 'spacer' }), h('time', { dateTime: job.createdAt }, fmtTime(job.createdAt)));
        const failedIds = job.status === 'failed' && job.retry && canWrite()
          ? [...new Set(job.items.filter((i) => i.status === 'failed').map((i) => i.serverId).filter(Boolean))]
          : [];
        fill(card.content,
          h('div', { class: 'toolbar job-meta' },
            h('span', { class: 'muted' }, `操作用户 ${job.user}`), h('span', { class: 'spacer' }),
            failedIds.length > 0 && h('button', {
              type: 'button',
              class: 'btn small',
              onclick: busy(async () => {
                const versions = job.retry.payload?.expectedVersions;
                const prompt = h('div', null,
                  h('p', null, `确定重新对失败的 ${failedIds.length} 台服务器执行“${job.title}”吗？`),
                  h('ul', { class: 'ops-import-list' }, job.items.filter((item) => item.status === 'failed').map((item) =>
                    h('li', null, item.name, versions?.[item.serverId] && ` → ${versions[item.serverId]}`))));
                if (!await confirmDialog('重试失败服务器', prompt, { label: '确认重试' })) return;
                const nextJob = await api('POST', job.retry.endpoint, { ...(job.retry.payload || {}), serverIds: failedIds });
                location.hash = `#/jobs?job=${encodeURIComponent(nextJob.id)}`;
              }),
            }, `重试失败服务器（${failedIds.length} 台）`),
            h('a', { href: `#/jobs?job=${encodeURIComponent(job.id)}` }, '定位此任务')),
          jobTable(job));
        for (const output of card.content.querySelectorAll('.job-output')) {
          const key = `${job.id}:${output.closest('tr').sectionRowIndex}`;
          output.open = outputExpanded.has(key);
          output.addEventListener('toggle', () => { output.open ? outputExpanded.add(key) : outputExpanded.delete(key); });
        }
        card.signature = signature;
      }
    }
    const nodes = filtered.map((job) => cards.get(job.id).details);
    if (nodes.length !== listEl.children.length || nodes.some((node, index) => listEl.children[index] !== node)) fill(listEl, nodes);
    if (focusedId && !focused && cards.has(focusedId)) {
      focused = true;
      cards.get(focusedId).details.scrollIntoView({ block: 'nearest' });
    }
  }

  async function load() {
    if (loading) return;
    loading = true;
    try {
      jobs = await api('GET', '/api/jobs');
      if (!main.isConnected) return;
      const ids = new Set(jobs.map((job) => job.id));
      for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id);
      for (const id of state.jobExpanded) if (!ids.has(id)) state.jobExpanded.delete(id);
      for (const key of outputExpanded) if (!ids.has(key.split(':')[0])) outputExpanded.delete(key);
      draw();
    } catch (error) {
      if (main.isConnected) feedback.textContent = error.message;
    } finally {
      loading = false;
    }
  }
  load();
  state.timer = setInterval(() => { if (!document.hidden) load(); }, 3000);
}

// ---------- 操作日志 ----------
function viewAudit(main) {
  let list = [];
  const search = h('input', { type: 'search', placeholder: '搜索时间 / 用户 / IP / 操作 / 详情', 'aria-label': '搜索操作日志', oninput: draw });
  const countEl = h('span', { class: 'muted', role: 'status' });
  const card = h('div', { class: 'card' }, h('div', { class: 'empty' }, '加载中…'));
  main.append(
    pageHeading('操作日志'),
    h('div', { class: 'toolbar server-filters' },
      search,
      countEl,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', onclick: busy(load) }, '刷新')),
    card);

  function draw() {
    if (!main.isConnected) return;
    const q = search.value.trim().toLowerCase();
    const rows = q
      ? list.filter((a) => [a.time, fmtTime(a.time), a.user, a.ip, a.action, a.detail]
        .some((v) => String(v || '').toLowerCase().includes(q)))
      : list;
    countEl.textContent = q ? `匹配 ${rows.length} / ${list.length} 条` : `共 ${list.length} 条`;
    fill(card, h('table', null,
      h('thead', null, h('tr', null, ['时间', '用户', '来源 IP', '操作', '详情'].map((t) => h('th', null, t)))),
      h('tbody', null, rows.length
        ? rows.map((a) => h('tr', null, h('td', { class: 'num' }, fmtTime(a.time)), h('td', null, a.user), h('td', { class: 'mono' }, a.ip), h('td', null, a.action), h('td', null, a.detail)))
        : h('tr', null, h('td', { colSpan: 5, class: 'empty' }, list.length ? '没有匹配的操作日志' : '暂无记录')))));
  }

  async function load() {
    list = await api('GET', '/api/audit');
    draw();
  }
  load().catch((e) => { if (main.isConnected) fill(card, h('div', { class: 'empty' }, e.message)); });
}

// ---------- 启动 ----------
async function boot() {
  try {
    state.me = await api('GET', '/api/me');
  } catch {
    return; // api() 已切到登录页
  }
  renderShell();
}
window.addEventListener('hashchange', () => state.me && renderShell());
window.addEventListener('keydown', (event) => {
  if (!state.me || event.repeat || event.altKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
  if (event.target.isContentEditable || event.target.closest?.('input, textarea, select') || $('#modal-root').childElementCount) return;
  event.preventDefault();
  openServerSwitcher().catch((error) => toast(error.message, true));
});
boot();
