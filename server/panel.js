// 1Panel v2 API 客户端。路径与请求体依据官方仓库 dev-v2 分支的路由与 DTO 定义。
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

const MAX_BODY = 20 * 1024 * 1024;

export class PanelError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

/** Token = md5("1panel" + apiKey + 秒级时间戳)，所有 v2 版本均接受 */
export function sign(apiKey, timestamp) {
  return crypto.createHash('md5').update(`1panel${apiKey}${timestamp}`).digest('hex');
}

const NET_ERRORS = {
  ECONNREFUSED: '连接被拒绝，请检查地址和端口',
  ECONNRESET: '连接被重置',
  ENOTFOUND: '域名无法解析',
  EAI_AGAIN: '域名解析失败',
  ETIMEDOUT: '连接超时',
  EHOSTUNREACH: '主机不可达',
  ENETUNREACH: '网络不可达',
  EPROTO: 'TLS 握手失败，请确认协议是 http 还是 https',
  DEPTH_ZERO_SELF_SIGNED_CERT: '证书为自签名，可在服务器设置中开启“跳过证书校验”',
  SELF_SIGNED_CERT_IN_CHAIN: '证书链含自签名证书，可开启“跳过证书校验”',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书无法验证，可开启“跳过证书校验”',
  CERT_HAS_EXPIRED: '证书已过期',
  ERR_TLS_CERT_ALTNAME_INVALID: '证书域名不匹配，可开启“跳过证书校验”',
};

// 面板鉴权失败时返回 HTTP 200 + code 401，message 是按 Accept-Language 翻译后的文案
// （上游 core/app/auth/api_auth.go 与 core/i18n/lang/*.yaml）。同时识别键名与中 / 繁 / 英文案，
// 不能用 "IP"、"Key" 这类短词匹配——"API" 本身就包含 "IP"。
const AUTH_ERRORS = [
  [/ErrApiConfigKeyExpired|已到期|expired/i, 'API Key 已过期，请在面板的 API Key 管理中调整有效期或更换密钥'],
  [/ErrApiConfigKeyTimeInvalid|时间戳|時間戳|timestamp/i, '时间戳无效，请检查两端时间是否同步'],
  [/ErrApiConfigIPInvalid|白名单|白名單|whitelist/i, '本程序的出口 IP 不在面板的 API 白名单内'],
  [/ErrApiConfigDisable|禁止使用|prohibits API/i, '该接口不允许通过 API 调用'],
  // 多 Key 模式下 Key 匹配不到会回退到旧版单 Key 配置，旧配置未开启时同样返回此错误（已在 v2.5.1 实测）
  [/ErrApiConfigStatusInvalid|禁止访问|禁止訪問|access disabled/i, 'API Key 不正确，或面板未开启 API 接口 / 该 Key 已停用'],
  [/ErrApiConfigKeyInvalid|密钥错误|金鑰錯誤|invalid API key/i, 'API Key 不正确（可能已在面板中重置）'],
];
const AUTH_HINT = '请确认面板已开启 API 接口、API Key 正确且未重置、本程序的出口 IP 在白名单内，并且两端时间同步';
const SKEW_WARN_SEC = 60;

/** 由面板响应的 Date 头估算时间差（秒，正数表示本机比面板快）；无法判断时返回 null */
export function clockSkew(dateHeader, now = Date.now()) {
  const t = Date.parse(dateHeader || '');
  return Number.isNaN(t) ? null : Math.round((now - t) / 1000);
}

/** 把面板的 401 信息翻译为可操作的原因说明 */
export function diagnoseAuth(message, skew = null) {
  const msg = String(message || '');
  const hit = AUTH_ERRORS.find(([re]) => re.test(msg));
  let text = `API 鉴权失败：${hit ? hit[1] : `${msg || '未知原因'}。${AUTH_HINT}`}`;
  if (hit && msg) text += `（面板返回：${msg.slice(0, 100)}）`;
  if (skew !== null && Math.abs(skew) > SKEW_WARN_SEC) {
    text += `（本机时间比面板${skew > 0 ? '快' : '慢'}约 ${Math.abs(skew)} 秒）`;
  }
  return text;
}

/** 面板返回非 JSON 时的说明：HTML 多半是地址或反向代理指错了地方 */
export function describeNonJson(status, contentType, text) {
  const html = /text\/html/i.test(contentType || '') || /^\s*<(!doctype html|html)/i.test(text || '');
  if (!html) return `面板返回非 JSON 内容（HTTP ${status}），请确认地址指向 1Panel v2`;
  return `面板返回了网页而不是 API 响应（HTTP ${status}）：请确认地址只填协议、主机和端口（不带安全入口路径），且反向代理把 /api/v2 转发到了 1Panel；面板是 v1 也会出现此情况`;
}

function buildJsonError(res, json) {
  let message = json?.message || `HTTP ${res.statusCode}`;
  const auth = res.statusCode === 401 || json?.code === 401;
  if (auth) message = diagnoseAuth(json?.message, clockSkew(res.headers.date));
  return new PanelError(message, { status: res.statusCode, code: json?.code, auth });
}

function openRequest(server, method, path, body, { timeout = 15000, accept = 'application/json' } = {}, onResponse) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(`/api/v2${path}`, server.url);
    } catch {
      return reject(new PanelError('面板地址无效'));
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      return reject(new PanelError('面板地址无效'));
    }
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = {
      Accept: accept,
      // 固定让面板返回中文错误信息，便于展示与识别
      'Accept-Language': 'zh',
      '1Panel-Token': sign(server.apiKey, ts),
      '1Panel-Timestamp': ts,
    };
    if (server.keyId) headers['1Panel-Key-ID'] = server.keyId;
    let payload;
    if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const lib = url.protocol === 'https:' ? https : http;
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    const netError = (e) => finish(reject, new PanelError(NET_ERRORS[e.code] || e.message, { network: true }));
    const req = lib.request(url, { method, headers, rejectUnauthorized: !server.skipTls }, (res) => {
      onResponse(req, res, {
        resolve: (v) => finish(resolve, v),
        reject: (e) => finish(reject, e),
        netError,
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, new PanelError('请求超时', { network: true, timeout: true }));
    }, timeout);
    req.on('error', netError);
    req.end(payload);
  });
}

export function request(server, method, path, body, { timeout = 15000 } = {}) {
  return openRequest(server, method, path, body, { timeout, accept: 'application/json' }, (req, res, { resolve, reject, netError }) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        return reject(new PanelError('响应过大'));
      }
      chunks.push(c);
    });
    res.on('error', netError);
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return reject(
          new PanelError(describeNonJson(res.statusCode, res.headers['content-type'], text.slice(0, 200)), {
            status: res.statusCode,
          }),
        );
      }
      if (res.statusCode >= 200 && res.statusCode < 300 && json?.code === 200) {
        return resolve(json.data);
      }
      reject(buildJsonError(res, json));
    });
  });
}

const LOG_TRUNCATED = '\n…（日志过长，已截断）';

export function requestText(server, method, path, body, { timeout = 30_000, maxBytes = 2 * 1024 * 1024 } = {}) {
  return openRequest(
    server,
    method,
    path,
    body,
    { timeout, accept: 'text/plain, application/json, */*' },
    (req, res, { resolve, reject, netError }) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const is2xx = res.statusCode >= 200 && res.statusCode < 300;
      const isJsonCt = /application\/json/i.test(res.headers['content-type'] || '');

      const finalize = (truncated) => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        if (isJsonCt || res.statusCode >= 400) {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          if (json && typeof json === 'object') {
            if (json.code !== 200 && (res.statusCode >= 400 || Object.hasOwn(json, 'code'))) {
              return reject(buildJsonError(res, json));
            }
            if (is2xx && Object.hasOwn(json, 'code') && json.code === 200) {
              const out = typeof json.data === 'string' ? json.data : String(json.data ?? '');
              return resolve(truncated ? `${out}${LOG_TRUNCATED}` : out);
            }
          }
        }
        if (!is2xx) {
          const prefix = text.trim().slice(0, 200);
          const html = /text\/html/i.test(res.headers['content-type'] || '') || /^\s*<(!doctype html|html)/i.test(text);
          const msg = html
            ? describeNonJson(res.statusCode, res.headers['content-type'], prefix)
            : (prefix ? `HTTP ${res.statusCode}：${prefix}` : `HTTP ${res.statusCode}`);
          return reject(new PanelError(msg, { status: res.statusCode }));
        }
        resolve(truncated ? `${text}${LOG_TRUNCATED}` : text);
      };

      res.on('data', (c) => {
        if (settled) return;
        if (size + c.length >= maxBytes) {
          const remain = maxBytes - size;
          if (remain > 0) chunks.push(c.subarray(0, remain));
          size = maxBytes;
          finalize(true);
          req.destroy();
          return;
        }
        size += c.length;
        chunks.push(c);
      });
      res.on('error', netError);
      res.on('end', () => finalize(false));
    },
  );
}

const taskID = () => crypto.randomUUID();
const LONG = { timeout: 120_000 };

export const api = {
  // ---- 状态 ----
  base: (s, o) => request(s, 'GET', '/dashboard/base/all/all', undefined, o),
  settings: (s, o) => request(s, 'POST', '/core/settings/search', {}, o),
  containerStatus: (s, o) => request(s, 'GET', '/containers/status', undefined, o),
  deviceInfo: (s, o) => request(s, 'POST', '/toolbox/device/base', {}, o),
  syncTime: (s) => request(s, 'POST', '/toolbox/device/update/conf', { key: 'LocalTime', value: '' }, LONG),

  // ---- 面板升级 ----
  upgradeInfo: (s, o) => request(s, 'GET', '/core/settings/upgrade', undefined, { timeout: 30_000, ...o }),
  upgradeNotes: (s, version, o) => request(s, 'POST', '/core/settings/upgrade/notes', { version }, { timeout: 30_000, ...o }),
  upgrade: (s, version, o) => request(s, 'POST', '/core/settings/upgrade', { version }, { timeout: 60_000, ...o }),

  // ---- 容器 ----
  searchContainers: (s, { name = '', state = 'all' } = {}, o) =>
    request(
      s,
      'POST',
      '/containers/search',
      { page: 1, pageSize: 500, name, state, orderBy: 'name', order: 'ascending', filters: '', excludeAppStore: false },
      o,
    ),
  containerLogs: (s, { container, containerType = 'container', since = 'all', tail = 200, timestamp = true }, o) =>
    requestText(
      s,
      'POST',
      '/containers/download/log',
      { container, containerType, since, tail, timestamp: !!timestamp },
      { timeout: 30_000, ...o },
    ),
  operateContainers: (s, names, operation) =>
    request(s, 'POST', '/containers/operate', { taskID: taskID(), names, operation }, LONG),
  upgradeContainer: (s, names, image, forcePull) =>
    request(s, 'POST', '/containers/upgrade', { taskID: taskID(), names, image, forcePull: !!forcePull }, LONG),
  createContainer: (s, spec) => request(s, 'POST', '/containers', { ...spec, taskID: taskID() }, LONG),
  searchImages: (s, { name = '', page = 1, pageSize = 200 } = {}, o) =>
    request(s, 'POST', '/containers/image/search', { page, pageSize, name, orderBy: 'createdAt', order: 'descending' }, o),
  removeImages: (s, names, force = false) => {
    const id = taskID();
    return request(s, 'POST', '/containers/image/remove', { taskID: id, names, force: !!force }, LONG).then(
      () => ({ taskID: id }),
      (e) => {
        e.taskID = id;
        throw e;
      },
    );
  },
  pruneDocker: (s, pruneType, withTagAll = false) => {
    const id = taskID();
    return request(s, 'POST', '/containers/prune', { taskID: id, pruneType, withTagAll: !!withTagAll }, LONG).then(
      () => ({ taskID: id }),
      (e) => {
        e.taskID = id;
        throw e;
      },
    );
  },
  pullImage: (s, imageName) =>
    request(s, 'POST', '/containers/image/pull', { taskID: taskID(), repoID: 0, imageName: [imageName] }, LONG),

  // ---- 网站 / SSL ----
  searchSSL: (s, { domain = '', page = 1, pageSize = 200 } = {}, o) =>
    request(s, 'POST', '/websites/ssl/search', { page, pageSize, acmeAccountID: '', domain, orderBy: 'expire_date', order: 'ascending' }, o),
  obtainSSL: (s, id) => request(s, 'POST', '/websites/ssl/obtain', { ID: id, skipDNSCheck: false, nameservers: [] }, LONG),

  // ---- Compose ----
  searchCompose: (s, info = '', o) =>
    request(s, 'POST', '/containers/compose/search', { page: 1, pageSize: 200, info, excludeAppStore: false }, o),
  createCompose: (s, { name, file, env, forcePull }) =>
    request(
      s,
      'POST',
      '/containers/compose',
      { taskID: taskID(), name, dirName: name, from: 'edit', file, path: '', template: 0, env: env || '', forcePull: !!forcePull },
      LONG,
    ),
  operateCompose: (s, { name, path, operation }) =>
    request(s, 'POST', '/containers/compose/operate', { name, path, operation, withFile: false, force: false }, LONG),

  // ---- 文件（agent/router/ro_file.go，请求体见 agent/app/dto/request/file.go） ----
  listFiles: (s, path, { showHidden = true, page = 1, pageSize = 500, search = '' } = {}, o) =>
    request(s, 'POST', '/files/search', {
      path, search, containSub: false, expand: true, dir: false, showHidden, page, pageSize, sortBy: 'name', sortOrder: 'ascending', isDetail: false,
    }, o),
  fileContent: (s, path, o) => request(s, 'POST', '/files/content', { path, isDetail: false }, o),
  saveFile: (s, path, content) => request(s, 'POST', '/files/save', { path, content }),
  createFile: (s, { path, isDir, content = '' }) =>
    request(s, 'POST', '/files', { path, content, isDir: !!isDir, mode: isDir ? 0o755 : 0o644, isLink: false, isSymlink: false, linkPath: '', sub: false }),
  deleteFile: (s, path, isDir) => request(s, 'POST', '/files/del', { path, isDir: !!isDir, forceDelete: false }),
  renameFile: (s, oldName, newName) => request(s, 'POST', '/files/rename', { oldName, newName }),

  // ---- 定时任务（agent/router/ro_cronjob.go，请求体见 agent/app/dto/cronjob.go） ----
  searchCronjobs: (s, info = '', o) =>
    request(s, 'POST', '/cronjobs/search', { page: 1, pageSize: 500, info, groupIDs: [], orderBy: 'createdAt', order: 'descending' }, o),
  // 查询最近 30 天，并向后放宽一天以容忍面板时钟偏差。
  searchRecords: (s, cronjobID, { page = 1, pageSize = 20, status = '' } = {}, o) =>
    request(s, 'POST', '/cronjobs/search/records', {
      page, pageSize, cronjobID, status,
      startTime: new Date(Date.now() - 30 * 86400_000).toISOString(),
      endTime: new Date(Date.now() + 86400_000).toISOString(),
    }, o),
  recordLog: (s, id, o) => request(s, 'POST', '/cronjobs/records/log', { id }, o),
  createCronjob: (s, job) => request(s, 'POST', '/cronjobs', job),
  handleCronjob: (s, id) => request(s, 'POST', '/cronjobs/handle', { id }),
  stopCronjobRecord: (s, id) => request(s, 'POST', '/cronjobs/stop', { id }),
  cronjobStatus: (s, id, status) => request(s, 'POST', '/cronjobs/status', { id, status }),
  deleteCronjobs: (s, ids, cleanData = true) => request(s, 'POST', '/cronjobs/del', { ids, cleanData, cleanRemoteData: false }),
};
