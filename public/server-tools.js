// 单台服务器的文件和定时任务管理，远端内容一律按纯文本显示。
const joinPath = (directory, name) => `${directory === '/' ? '' : directory}/${name}`;
const parentPath = (value) => value.slice(0, value.lastIndexOf('/')) || '/';
const entryName = (value) => {
  const name = value;
  if (!name.trim() || name === '.' || name === '..' || /[\/\0]/.test(name)) throw new Error('名称不能为空，且不能包含 / 或空字符');
  return name;
};

export function renderServerFiles(main, ctx) {
  const { server, h, fill, api, toast, busy, modal, confirmDialog, field, fmtBytes, fmtTime, canWrite } = ctx;
  const prefix = `/api/servers/${encodeURIComponent(server.id)}/files`;
  const [route, queryString] = location.hash.split('?');
  const initialQuery = new URLSearchParams(queryString);
  let directory = initialQuery.get('path') || '/';
  let favorites = [];
  let activeUpload;
  let uploading = false;
  let stopUpload = false;
  let uploadMaxBytes = 100 * 1024 * 1024;
  let page = Number(initialQuery.get('page')) || 1;
  if (!Number.isSafeInteger(page) || page < 1) page = 1;
  let searchTimer;
  let refreshTimer;
  let clipboard;
  let dragDepth = 0;
  const jobTimers = new Set();
  const refreshPaths = new Set();
  let request = 0;
  let disposed = false;
  let directoryReady = false;
  let directoryLoading = false;
  const visited = [];
  let visitedIndex = -1;
  const pathInput = h('input', { class: 'file-address', type: 'text', value: directory, 'aria-label': '目录路径', placeholder: '/绝对路径' });
  const searchInput = h('input', { type: 'search', value: initialQuery.get('q') || '', placeholder: '搜索当前目录', 'aria-label': '搜索当前目录', oninput: () => {
    clearTimeout(searchTimer);
    request++;
    clearSearchButton.hidden = !searchInput.value;
    page = 1;
    searchTimer = setTimeout(() => { searchTimer = null; void reload(); }, 300);
  } });
  const clearSearchButton = h('button', { class: 'btn small file-search-clear', type: 'button', hidden: !searchInput.value, onclick: () => {
    searchInput.value = '';
    clearSearchButton.hidden = true;
    clearTimeout(searchTimer);
    searchTimer = null;
    page = 1;
    void reload();
    searchInput.focus();
  } }, '清空');
  const showHidden = h('input', { type: 'checkbox', checked: initialQuery.get('showHidden') !== 'false', onchange: busy(async () => { clearTimeout(searchTimer); searchTimer = null; page = 1; await reload(); }) });
  const favoriteList = h('div', { class: 'file-favorite-list' });
  const favoritesStatus = h('div', { class: 'muted', role: 'status' });
  const favoriteButton = h('button', { class: 'btn', type: 'button', disabled: true, onclick: () => addFavorite() }, '收藏此目录');
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { if (fileInput.files.length) void uploadFiles([...fileInput.files]); } });
  const uploadButton = h('button', { class: 'btn primary', type: 'button', disabled: true, onclick: () => fileInput.click() }, '上传文件');
  const transfers = h('section', { class: 'file-transfers', hidden: true, 'aria-label': '上传记录' });
  const transferList = h('div', { class: 'file-transfer-list' });
  const transferDestination = h('span', { class: 'muted file-path-label' });
  const stopButton = h('button', { class: 'btn small', type: 'button', onclick: () => { stopUpload = true; activeUpload?.abort(); } }, '停止上传');
  const breadcrumbs = h('nav', { class: 'server-breadcrumb', 'aria-label': '文件路径' });
  const list = h('div', { class: 'card' });
  const dropHint = h('div', { class: 'file-drop-hint', role: 'status' });
  const dropZone = h('div', { class: 'file-drop-zone', ondragenter: dragOver, ondragover: dragOver, ondragleave: dragLeave, ondrop: dropFiles }, list, dropHint);
  const clipboardBar = h('div', { class: 'toolbar file-clipboard', hidden: true });
  const pasteButton = h('button', { class: 'btn', type: 'button', disabled: true, onclick: () => pasteEntry().catch((error) => toast(error.message, true)) }, '粘贴');
  const pages = h('div', { class: 'toolbar server-file-pagination' });
  const status = h('div', { class: 'muted', role: 'status' });
  const operationNotice = h('div', { class: 'file-operation-notice file-operation-list', role: 'status' });
  const createButton = h('button', { class: 'btn', type: 'button', disabled: true, onclick: createEntry }, '新建…');
  const backButton = h('button', { class: 'btn small', type: 'button', title: '后退', 'aria-label': '后退', disabled: true,
    onclick: () => navigate(visited[visitedIndex - 1].directory, visitedIndex - 1).catch((error) => toast(error.message, true)) }, '←');
  const forwardButton = h('button', { class: 'btn small', type: 'button', title: '前进', 'aria-label': '前进', disabled: true,
    onclick: () => navigate(visited[visitedIndex + 1].directory, visitedIndex + 1).catch((error) => toast(error.message, true)) }, '→');
  const parentButton = h('button', { class: 'btn small', type: 'button', title: '上一级', 'aria-label': '上一级',
    onclick: () => navigate(parentPath(directory)).catch((error) => toast(error.message, true)) }, '↑');
  const editPathButton = h('button', { class: 'btn small', type: 'button', onclick: () => showPathInput(true) }, '输入路径');

  function drawClipboard() {
    clipboardBar.hidden = !clipboard;
    if (!clipboard) return;
    pasteButton.disabled = !canWrite() || !directoryReady || clipboard.pending || uploading || parentPath(clipboard.path) === directory ||
      (clipboard.isDir && (directory === clipboard.path || directory.startsWith(`${clipboard.path}/`)));
    pasteButton.title = parentPath(clipboard.path) === directory ? '进入其他目录后粘贴' :
      clipboard.isDir && (directory === clipboard.path || directory.startsWith(`${clipboard.path}/`)) ? '不能粘贴到自身或子目录' : '';
    const stateText = clipboard.pending ? '结果待确认' : clipboard.operation === 'move' ? '待移动' : '待复制';
    fill(clipboardBar, h('span', { class: 'file-clipboard-name', title: clipboard.path }, `${stateText}：${clipboard.name}`), pasteButton,
      h('button', { class: 'btn link', type: 'button', onclick: () => { clipboard = null; drawClipboard(); } }, '清除'));
  }

  function copyEntry(item, operation) {
    clipboard = { path: item.path, name: item.name, isDir: item.isDir, operation, pending: false };
    drawClipboard();
    toast(`已${operation === 'move' ? '剪切' : '复制'}，请进入目标目录后粘贴`);
  }

  async function pasteEntry() {
    if (!clipboard || !canWrite() || !directoryReady || clipboard.pending || uploading || disposed) return;
    if (parentPath(clipboard.path) === directory || (clipboard.isDir && (directory === clipboard.path || directory.startsWith(`${clipboard.path}/`)))) return;
    const selected = clipboard;
    const destination = directory;
    selected.pending = true;
    drawClipboard();
    try {
      const job = await api('POST', `${prefix}/transfer`, { path: selected.path, destination, operation: selected.operation });
      reportJob(job, [parentPath(selected.path), destination], (status) => {
        if (clipboard !== selected) return;
        if (status === 'success') clipboard = null;
        else if (status === 'failed') selected.pending = false;
        drawClipboard();
      });
    } catch (error) {
      if (clipboard === selected) selected.pending = false;
      drawClipboard();
      throw error;
    }
  }

  function acceptsFiles(event) {
    return Array.from(event.dataTransfer?.types || []).includes('Files');
  }

  function dragOver(event) {
    if (!acceptsFiles(event)) return;
    event.preventDefault();
    const ready = canWrite() && directoryReady && !uploading && !disposed;
    event.dataTransfer.dropEffect = ready ? 'copy' : 'none';
    if (event.type === 'dragenter') dragDepth++;
    dropZone.classList.toggle('is-dragging', ready);
    dropHint.textContent = ready ? `松开以上传到 ${directory}` : uploading ? '当前上传完成后可继续添加文件' : '当前目录不可上传';
  }

  function dragLeave() {
    if (!dragDepth) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) { dropZone.classList.remove('is-dragging'); dropHint.textContent = ''; }
  }

  function dropFiles(event) {
    if (!acceptsFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove('is-dragging');
    dropHint.textContent = '';
    if (!canWrite() || !directoryReady || uploading || disposed) return;
    const entries = [...(event.dataTransfer.items || [])];
    if (entries.some((entry) => entry.webkitGetAsEntry?.()?.isDirectory)) {
      toast('请拖入文件，目录请先压缩后上传', true);
      return;
    }
    const files = [...(event.dataTransfer.files || [])];
    if (files.length) void uploadFiles(files);
  }

  function drawFavorites() {
    fill(favoriteList, favorites.length ? favorites.map((item) => h('div', { class: 'file-favorite' },
      h('button', { class: `btn link${item.path === directory ? ' active' : ''}`, title: item.path, onclick: busy(() => navigate(item.path)) }, item.name || item.path),
      canWrite() && h('button', { class: 'btn link', title: `移除收藏 ${item.name || item.path}`, 'aria-label': `移除收藏 ${item.name || item.path}`, onclick: busy(async () => {
        await api('DELETE', `${prefix}/favorites/${encodeURIComponent(item.id)}`);
        await loadFavorites();
      }) }, '×'))) : h('p', { class: 'muted' }, '尚未收藏目录'));
    favoriteButton.disabled = !directoryReady || favorites.some((item) => item.path === directory);
    favoriteButton.textContent = favorites.some((item) => item.path === directory) ? '已收藏' : '收藏此目录';
  }

  async function loadFavorites() {
    try {
      const items = await api('GET', `${prefix}/favorites`);
      if (disposed) return;
      favorites = items;
      favoritesStatus.textContent = '';
      drawFavorites();
    } catch (error) {
      if (!disposed) favoritesStatus.textContent = `收藏读取失败：${error.message}`;
    }
  }

  function addFavorite() {
    if (!directoryReady || disposed) return;
    const selectedPath = directory;
    modal('收藏目录', h('div', null, h('p', { class: 'mono file-path-label' }, selectedPath)),
      [{ label: '收藏', onClick: async () => {
        await api('POST', `${prefix}/favorites`, { path: selectedPath });
        await loadFavorites();
        toast('目录已收藏');
      } }]);
  }

  function uploadOne(file, destination, update) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeUpload = xhr;
      const query = new URLSearchParams({ path: destination, name: file.name });
      xhr.open('POST', `${prefix}/upload?${query}`);
      xhr.setRequestHeader('X-Requested-With', 'opf');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.timeout = 30 * 60 * 1000;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) update(event.loaded, event.total);
      };
      xhr.onload = () => {
        let result;
        try { result = JSON.parse(xhr.responseText); } catch { /* 保留 HTTP 错误信息 */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error(result?.error || `上传失败（HTTP ${xhr.status}）`));
      };
      xhr.onerror = () => reject(new Error('上传连接中断，请刷新目录核对文件'));
      xhr.ontimeout = () => reject(new Error('上传等待超时，请刷新目录核对文件'));
      xhr.onabort = () => reject(new Error('已停止，请刷新目录核对是否已收到文件'));
      xhr.send(file);
    });
  }

  async function uploadFiles(files) {
    if (!canWrite() || !directoryReady || disposed || uploading) return;
    const destination = directory;
    transferDestination.textContent = destination;
    fill(transferList);
    uploading = true;
    drawClipboard();
    stopUpload = false;
    uploadButton.disabled = true;
    stopButton.disabled = false;
    transfers.hidden = false;
    let completed = 0;
    for (const file of files) {
      const progress = h('progress', { max: file.size || 1, value: 0, 'aria-label': `${file.name} 上传进度` });
      const message = h('span', { class: 'muted' }, '等待上传');
      const row = h('div', { class: 'file-transfer' }, h('span', { class: 'file-transfer-name', title: file.name }, file.name),
        h('span', { class: 'muted' }, fmtBytes(file.size)), progress, message);
      transferList.append(row);
      if (disposed || stopUpload) { message.textContent = '已停止'; continue; }
      try {
        entryName(file.name);
        if (file.size > uploadMaxBytes) throw new Error(`文件超过单文件 ${fmtBytes(uploadMaxBytes)} 上限`);
        message.textContent = '上传中…';
        await uploadOne(file, destination, (loaded, total) => {
          progress.max = total || 1;
          progress.value = loaded;
          message.textContent = loaded === total ? '服务器处理中…' : `${Math.floor(loaded / total * 100)}%`;
        });
        progress.value = progress.max;
        message.textContent = '上传成功';
        message.className = 'file-transfer-success';
        completed++;
      } catch (error) {
        message.textContent = error.message;
        message.className = 'error';
      } finally {
        activeUpload = null;
      }
    }
    uploading = false;
    stopButton.disabled = true;
    fileInput.value = '';
    if (!disposed) {
      uploadButton.disabled = !directoryReady;
      if (directory === destination) {
        if (directoryLoading || searchTimer) queueDirectoryRefresh([destination]);
        else await reload();
      }
      drawClipboard();
      toast(`上传完成：${completed} / ${files.length} 个文件成功`);
    }
  }

  function drawBreadcrumbs() {
    let current = '';
    const parts = directory.split('/').filter(Boolean);
    fill(breadcrumbs, parts.length ? h('button', { class: 'btn link', title: '根目录', onclick: busy(() => navigate('/')) }, '/')
      : h('span', { class: 'file-current-directory', 'aria-current': 'location' }, '/'),
      parts.flatMap((part, index) => {
        current += `/${part}`;
        const destination = current;
        return [h('span', { class: 'file-path-separator', 'aria-hidden': 'true' }, '›'), index === parts.length - 1
          ? h('span', { class: 'file-current-directory', title: directory, 'aria-current': 'location' }, part)
          : h('button', { class: 'btn link', title: destination, onclick: busy(() => navigate(destination)) }, part)];
      }));
    breadcrumbs.scrollLeft = breadcrumbs.scrollWidth;
  }

  function syncNavigation() {
    backButton.disabled = directoryLoading || visitedIndex <= 0;
    forwardButton.disabled = directoryLoading || visitedIndex >= visited.length - 1;
    parentButton.disabled = directoryLoading || directory === '/';
  }

  function showPathInput(show) {
    locationBar.hidden = show;
    addressForm.hidden = !show;
    if (show) {
      pathInput.value = directory;
      pathInput.focus();
      pathInput.select();
    } else editPathButton.focus();
  }

  async function navigate(value, historyPosition = null) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0')) throw new Error('请输入以 / 开头的绝对目录路径');
    clearTimeout(searchTimer);
    searchTimer = null;
    const destination = value.replace(/\/+$/, '') || '/';
    if (await reload({ destination, historyPosition }) && !addressForm.hidden) showPathInput(false);
  }

  async function editFile(item) {
    const result = await api('GET', `${prefix}/content?path=${encodeURIComponent(item.path)}`);
    if (disposed) return;
    const content = String(result.content ?? '');
    if (content.includes('\0')) throw new Error('此文件含二进制内容，请在原面板中查看');
    const damagedText = content.includes('\uFFFD') || /[\uD800-\uDFFF]/u.test(content);
    const editable = canWrite() && !item.isSymlink && !damagedText;
    const crlf = content.includes('\r\n') && !/(^|[^\r])\n/u.test(content);
    let saveButton;
    let saving = false;
    const feedback = h('div', { class: 'muted', role: 'status' });
    const editor = h('textarea', { class: 'server-text-preview mono', value: content, rows: 20,
      oninput: () => { feedback.textContent = editor.value === initialText ? '' : '有未保存的修改'; },
      onkeydown: (event) => {
        if (editable && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          if (!event.repeat && editor.value !== initialText) saveButton.click();
        }
      },
      spellcheck: false, readOnly: !editable, 'aria-label': '文件内容' });
    const initialText = editor.value;
    modal(item.path, h('div', null,
      h('div', { class: 'muted' }, `${fmtBytes(result.size)} · 文本内容${editable ? ' · Ctrl / ⌘ + S 保存' : ''}`),
      item.isSymlink && h('p', { class: 'muted' }, '符号链接仅供查看，请打开目标文件后编辑'),
      damagedText && h('p', { class: 'error' }, '内容含无效或无法确认的 UTF-8 字符，已设为只读'), editor, feedback),
    editable ? [{ label: '保存文件', init: (button) => { saveButton = button; }, onClick: async () => {
      if (editor.value === initialText) return;
      const updated = crlf ? editor.value.replace(/\r?\n/g, '\r\n') : editor.value;
      const body = { path: item.path, content: updated, revision: result.revision };
      if (new TextEncoder().encode(JSON.stringify(body)).byteLength > 1024 * 1024) {
        throw new Error('文本内容超过保存上限（含路径的请求体最多 1 MiB），请在原面板保存此文件');
      }
      saving = editor.readOnly = true;
      feedback.textContent = '正在核对并保存…';
      try {
        await api('POST', `${prefix}/save`, body);
        if (!disposed) { toast('文件已保存'); await reload(); }
      } catch (error) {
        saving = editor.readOnly = false;
        fill(feedback, h('span', { class: 'error' }, error.message));
        return false;
      }
    } }] : [], { wide: true, beforeCancel: () => {
      if (saving) return false;
      return editor.value === initialText || confirmDialog('放弃修改', `“${item.name}”尚未保存，确定放弃修改？`, { label: '放弃修改', danger: true });
    } });
  }

  function createEntry() {
    if (!canWrite() || !directoryReady || disposed) return;
    const folder = directory;
    const name = h('input', { type: 'text', required: true, autocomplete: 'off' });
    const kind = h('select', null, h('option', { value: 'directory' }, '目录'), h('option', { value: 'file' }, '文件'));
    modal('新建文件或目录', h('div', null,
      h('p', { class: 'muted server-file-path' }, folder), field('名称', name), field('类型', kind)),
    [{ label: '创建', onClick: async () => {
      const isDir = kind.value === 'directory';
      await api('POST', `${prefix}/create`, { path: joinPath(folder, entryName(name.value)), isDir });
      toast(isDir ? '目录已创建' : '文件已创建');
      if (!disposed && directory === folder) await reload();
    } }]);
  }

  function renameEntry(item) {
    const name = h('input', { type: 'text', value: item.name, required: true, autocomplete: 'off' });
    modal('重命名', field('新名称', name), [{ label: '重命名', onClick: async () => {
      const newName = joinPath(parentPath(item.path), entryName(name.value));
      if (newName === item.path) return;
      await api('POST', `${prefix}/rename`, { oldName: item.path, newName });
      toast('名称已更新');
      await reload();
    } }]);
  }

  function queueDirectoryRefresh(paths) {
    for (const path of paths) refreshPaths.add(path);
    if (refreshTimer || disposed) return;
    const refreshWhenIdle = () => {
      refreshTimer = null;
      if (disposed) return;
      if (uploading || directoryLoading || searchTimer) {
        refreshTimer = setTimeout(refreshWhenIdle, 500);
        return;
      }
      const affected = refreshPaths.has(directory);
      refreshPaths.clear();
      if (affected && directoryReady) void reload();
    };
    refreshTimer = setTimeout(refreshWhenIdle, 350);
  }

  function reportJob(job, affectedPaths = [directory], onFinished = () => {}) {
    const message = h('span');
    const jobLink = h('a', { href: `#/jobs?job=${encodeURIComponent(job.id)}` }, '查看任务');
    const row = h('div', { class: 'file-operation-entry' }, message, ' ', jobLink);
    operationNotice.prepend(row);
    const update = (current) => {
      if (current.status === 'running') {
        message.textContent = `${current.title || '文件操作'}正在进行…`;
        return false;
      }
      if (current.status === 'success') {
        message.textContent = `${current.title || '文件操作'}已完成`;
        message.className = 'file-transfer-success';
        queueDirectoryRefresh(affectedPaths);
      } else {
        message.textContent = current.items?.find((item) => item.status === 'failed')?.message || '文件操作失败';
        message.className = 'error';
      }
      onFinished(current.status);
      return true;
    };
    if (update(job)) return;
    const startedAt = Date.now();
    const deadline = startedAt + 330_000;
    const poll = async () => {
      if (disposed) return;
      try {
        const current = await api('GET', `/api/jobs/${encodeURIComponent(job.id)}`);
        if (disposed || update(current)) return;
      } catch (error) {
        if (disposed) return;
        message.textContent = `暂时无法读取操作进度：${error.message}`;
      }
      if (Date.now() >= deadline) {
        message.textContent = '操作结果仍待确认，请在任务页继续查看';
        return;
      }
      schedulePoll(Date.now() - startedAt < 20_000 ? 1500 : 5000);
    };
    function schedulePoll(delay) {
      const timer = setTimeout(() => { jobTimers.delete(timer); void poll(); }, delay);
      jobTimers.add(timer);
    }
    schedulePoll(1500);
  }

  function transferEntry(item, operation) {
    const destination = h('input', { type: 'text', value: parentPath(item.path), placeholder: '/目标目录', required: true });
    const label = operation === 'copy' ? '复制' : '移动';
    modal(`${label}文件${item.isDir ? '夹' : ''}`, h('div', null,
      h('p', { class: 'mono file-path-label' }, item.path), field('目标目录', destination)),
      [{ label, onClick: async () => {
        if (!destination.value.startsWith('/')) throw new Error('目标目录必须为绝对路径');
        reportJob(await api('POST', `${prefix}/transfer`, { path: item.path, destination: destination.value, operation }), [parentPath(item.path), destination.value]);
      } }]);
  }

  function changeMode(item) {
    const mode = h('input', { type: 'text', value: /^[0-7]{3,4}$/.test(item.mode) ? item.mode : '', placeholder: item.isDir ? '0755' : '0644', required: true });
    modal('修改权限', h('div', null, h('p', { class: 'mono file-path-label' }, item.path),
      field('八进制权限', mode, '仅修改此条目，填写 3 或 4 位八进制数，如 0644 或 0755')),
      [{ label: '保存权限', onClick: async () => {
        if (!/^[0-7]{3,4}$/.test(mode.value)) throw new Error('权限应为 3 或 4 位八进制数');
        await api('POST', `${prefix}/mode`, { path: item.path, mode: mode.value });
        toast('权限已更新');
        await reload();
      } }]);
  }

  function changeOwner(item) {
    const user = h('input', { type: 'text', value: item.user || '', required: true });
    const group = h('input', { type: 'text', value: item.group || '', required: true });
    modal('修改所有者', h('div', null, h('p', { class: 'mono file-path-label' }, item.path),
      field('用户', user), field('用户组', group), h('p', { class: 'muted' }, '仅修改此条目')),
      [{ label: '保存所有者', onClick: async () => {
        if (!user.value.trim() || !group.value.trim()) throw new Error('请填写用户和用户组');
        await api('POST', `${prefix}/owner`, { path: item.path, user: user.value.trim(), group: group.value.trim() });
        toast('所有者已更新');
        await reload();
      } }]);
  }

  function compressEntry(item) {
    const destination = h('input', { type: 'text', value: parentPath(item.path), required: true });
    const name = h('input', { type: 'text', value: `${item.name}.zip`, required: true });
    const format = h('select', { 'aria-label': '压缩格式', onchange: () => {
      name.value = name.value.replace(/\.(zip|tar\.gz)$/i, '') + (format.value === 'zip' ? '.zip' : '.tar.gz');
    } }, h('option', { value: 'zip' }, 'ZIP'), h('option', { value: 'tar.gz' }, 'TAR.GZ'));
    modal('压缩', h('div', null, h('p', { class: 'mono file-path-label' }, item.path),
      field('保存目录', destination), field('压缩文件名', name), field('压缩格式', format)),
      [{ label: '开始压缩', onClick: async () => {
        entryName(name.value);
        if (!destination.value.startsWith('/')) throw new Error('保存目录必须为绝对路径');
        reportJob(await api('POST', `${prefix}/compress`, { path: item.path, destination: destination.value, name: name.value, format: format.value }), [destination.value]);
      } }]);
  }

  function decompressEntry(item) {
    const formats = ['zip', 'tar.gz', 'tar', '7z', 'rar', 'tar.bz2'];
    const detected = [...formats].sort((left, right) => right.length - left.length).find((value) => item.name.toLowerCase().endsWith(`.${value}`)) || 'zip';
    const stem = item.name.toLowerCase().endsWith(`.${detected}`) ? item.name.slice(0, -(detected.length + 1)) : item.name;
    const destination = h('input', { type: 'text', value: joinPath(parentPath(item.path), `${stem || 'archive'}-解压`), required: true });
    const format = h('select', { 'aria-label': '解压格式' }, formats.map((value) => h('option', { value, selected: value === detected }, value.toUpperCase())));
    modal('解压', h('div', null, h('p', { class: 'mono file-path-label' }, item.path),
      field('目标目录', destination, '选择一个新建或空目录'), field('压缩格式', format)),
      [{ label: '开始解压', onClick: async () => {
        if (!destination.value.startsWith('/')) throw new Error('目标目录必须为绝对路径');
        reportJob(await api('POST', `${prefix}/decompress`, { path: item.path, destination: destination.value, format: format.value }), [parentPath(destination.value), destination.value]);
      } }]);
  }

  function moreActions(item) {
    const nested = parentPath(item.path) !== '/';
    const actions = [
      ['复制', () => copyEntry(item, 'copy')],
      ...(nested ? [['剪切', () => copyEntry(item, 'move')]] : []),
      ['重命名', () => renameEntry(item)],
      ['复制到…', () => transferEntry(item, 'copy')],
      ...(nested ? [['移动到…', () => transferEntry(item, 'move')], ['修改权限', () => changeMode(item)], ['修改所有者', () => changeOwner(item)]] : []),
      ['压缩…', () => compressEntry(item)],
      ...(!item.isDir && /\.(zip|tar\.gz|tar|7z|rar|tar\.bz2)$/i.test(item.name) ? [['解压到…', () => decompressEntry(item)]] : []),
      ...(nested ? [['删除', () => deleteEntry(item), true]] : []),
    ];
    const properties = h('dl', { class: 'file-properties' },
      [['大小', item.isDir ? '—' : fmtBytes(item.size)], ['权限', item.mode], ['修改时间', fmtTime(item.modTime)],
        ['所有者', [item.user, item.group].filter(Boolean).join(' / ')]].flatMap(([label, value]) =>
        [h('dt', null, label), h('dd', null, value || '—')]));
    let close;
    close = modal(item.name, h('div', null, properties,
      canWrite() && !item.isSymlink && h('div', { class: 'file-more-actions' }, actions.map(([label, action, danger]) =>
        h('button', { class: `btn${danger ? ' danger' : ''}`, onclick: busy(async () => { close(); await action(); }) }, label)))));
  }

  async function deleteEntry(item) {
    if (!await confirmDialog(item.isDir ? '删除目录' : '删除文件',
      `${item.path}${item.isDir ? ' 及其中内容' : ''}将被删除。`, { danger: true, label: '删除' })) return;
    await api('POST', `${prefix}/delete`, { path: item.path, isDir: item.isDir });
    toast('已删除');
    await reload();
  }

  function fileRow(item) {
    const kind = item.isSymlink ? '符号链接' : item.isDir ? '目录' : '文件';
    const size = item.isDir ? '—' : fmtBytes(item.size);
    const editable = canWrite() && !item.isSymlink;
    return h('tr', null,
      h('td', { class: 'file-name-cell' },
        h('button', { class: 'btn link file-entry', title: item.name, onclick: busy(() => item.isDir ? navigate(item.path) : editFile(item)) },
          h('span', { class: 'file-entry-name' }, item.name)),
        h('span', { class: 'file-mobile-detail muted' }, item.isDir ? kind : `${kind} · ${size}`)),
      h('td', { class: 'file-detail-column' }, kind),
      h('td', { class: 'file-detail-column' }, size),
      h('td', { class: 'mono file-detail-column' }, item.mode || '—'),
      h('td', { class: 'file-detail-column' }, fmtTime(item.modTime)),
      h('td', null, h('div', { class: 'actions file-row-actions' },
        !item.isDir && h('button', { class: 'btn small', onclick: busy(() => editFile(item)) }, editable ? '编辑' : '查看'),
        !item.isDir && h('a', { class: 'btn small', href: `${prefix}/download?${new URLSearchParams({ path: item.path })}`, download: item.name }, '下载'),
        h('button', { class: 'btn small', onclick: () => moreActions(item) }, editable ? '更多' : '详情'))));
  }

  async function reload({ destination = directory, historyPosition = null } = {}) {
    const token = ++request;
    const changedDirectory = destination !== directory;
    const previous = historyPosition === null ? null : visited[historyPosition];
    const searchText = previous?.searchText ?? (changedDirectory ? '' : searchInput.value.trim());
    const includeHidden = previous?.includeHidden ?? showHidden.checked;
    const requestedPage = previous?.page ?? (changedDirectory ? 1 : page);
    directoryLoading = true;
    directoryReady = false;
    syncNavigation();
    drawClipboard();
    createButton.disabled = true;
    uploadButton.disabled = true;
    favoriteButton.disabled = true;
    fill(list, h('div', { class: 'empty' }, '正在读取目录…'));
    fill(pages);
    status.textContent = '正在读取目录…';
    try {
      const params = new URLSearchParams({ path: destination, page: requestedPage, q: searchText, showHidden: includeHidden });
      let data = await api('GET', `${prefix}?${params}`);
      if (disposed || token !== request) return false;
      // 删除或移动末页最后一项后，回到仍有内容的最后一页。
      const lastPage = Math.max(1, Math.ceil(data.total / data.pageSize));
      if (requestedPage > lastPage && !data.items?.length) {
        params.set('page', lastPage);
        data = await api('GET', `${prefix}?${params}`);
        if (disposed || token !== request) return false;
      }
      directory = data.path || destination;
      page = data.page || requestedPage;
      if (previous) visitedIndex = historyPosition;
      else if (visited[visitedIndex]?.directory !== directory) {
        visited.splice(visitedIndex + 1);
        if (visited.length >= 40) visited.shift();
        visitedIndex = visited.length;
      }
      visited[visitedIndex] = { directory, page, searchText, includeHidden };
      if (changedDirectory || previous) {
        searchInput.value = searchText;
        clearSearchButton.hidden = !searchText;
        showHidden.checked = includeHidden;
      }
      uploadMaxBytes = data.uploadMaxBytes || uploadMaxBytes;
      if (location.hash.split('?')[0] === route) {
        const query = new URLSearchParams({ path: directory });
        if (searchText) query.set('q', searchText);
        if (!includeHidden) query.set('showHidden', 'false');
        if (page > 1) query.set('page', page);
        ctx.rememberFileLocation?.(query.toString());
        history.replaceState(null, '', directory === '/' && query.size === 1 ? route : `${route}?${query}`);
      }
      directoryReady = true;
      createButton.disabled = !canWrite();
      uploadButton.disabled = !canWrite() || uploading;
      drawFavorites();
      drawClipboard();
      drawBreadcrumbs();
      status.textContent = `共 ${data.total || 0} 项`;
      fill(list, data.items?.length ? h('table', { class: 'file-table' },
        h('thead', null, h('tr', null, h('th', null, '名称'),
          ['类型', '大小', '权限', '修改时间'].map((title) => h('th', { class: 'file-detail-column' }, title)), h('th', null, '操作'))),
        h('tbody', null, data.items.map(fileRow)))
        : h('div', { class: 'empty' }, searchText ? '没有符合搜索条件的文件' : '此目录为空',
          canWrite() && h('div', { class: 'muted' }, '可将文件拖到此处上传')));
      const pageSize = data.pageSize || 100;
      fill(pages, h('button', { class: 'btn small', disabled: page <= 1, onclick: busy(async () => { page--; await reload(); }) }, '上一页'),
        h('span', { class: 'muted' }, `第 ${page} / ${Math.max(1, Math.ceil(data.total / pageSize))} 页`),
        h('button', { class: 'btn small', disabled: page * pageSize >= data.total, onclick: busy(async () => { page++; await reload(); }) }, '下一页'));
      return true;
    } catch (error) {
      if (disposed || token !== request) return false;
      status.textContent = '目录读取失败';
      fill(list, h('div', { class: 'empty' }, h('p', { class: 'error', role: 'alert' }, error.message),
        h('button', { class: 'btn small', onclick: busy(() => navigate(destination, historyPosition)) }, '重试')));
      fill(pages);
      return false;
    } finally {
      if (!disposed && token === request) { directoryLoading = false; syncNavigation(); }
    }
  }

  fill(transfers, h('div', { class: 'toolbar' }, h('strong', null, '上传记录'), transferDestination,
    h('span', { class: 'spacer' }), stopButton), transferList);
  const locationBar = h('div', { class: 'file-location-bar' }, breadcrumbs, editPathButton);
  const addressForm = h('form', { class: 'file-location-bar', hidden: true, onkeydown: (event) => {
    if (event.key === 'Escape') { event.preventDefault(); showPathInput(false); }
  }, onsubmit: busy(async (event) => {
      event.preventDefault();
      await navigate(pathInput.value);
  }) }, pathInput, h('button', { class: 'btn small', type: 'submit' }, '打开'),
    h('button', { class: 'btn small', type: 'button', onclick: () => showPathInput(false) }, '取消'));
  const body = h('div', { class: 'file-browser-main' },
    h('div', { class: 'file-navigation' }, h('div', { class: 'file-history-buttons' }, backButton, forwardButton, parentButton),
      locationBar, addressForm, h('button', { class: 'btn small', type: 'button', onclick: busy(() => reload()) }, '刷新')),
    h('div', { class: 'toolbar file-actions' }, canWrite() && uploadButton, canWrite() && fileInput,
      canWrite() && createButton, canWrite() && favoriteButton,
      h('span', { class: 'spacer' }),
      h('form', { class: 'toolbar file-search', role: 'search', onsubmit: busy(async (event) => { event.preventDefault(); clearTimeout(searchTimer); searchTimer = null; page = 1; await reload(); }) },
        searchInput, clearSearchButton),
      h('label', { class: 'file-hidden-toggle' }, showHidden, '显示隐藏文件')),
    clipboardBar, transfers, operationNotice, status, dropZone, pages);
  fill(main, h('div', { class: 'file-browser' },
    h('details', { class: 'card file-favorites', open: window.matchMedia('(min-width: 681px)').matches }, h('summary', null, '目录收藏'), favoriteList, favoritesStatus), body));
  drawBreadcrumbs();
  void reload();
  void loadFavorites();
  return () => {
    disposed = true;
    request++;
    stopUpload = true;
    activeUpload?.abort();
    clearTimeout(searchTimer);
    clearTimeout(refreshTimer);
    for (const timer of jobTimers) clearTimeout(timer);
    jobTimers.clear();
  };

}

export function renderServerCronjobs(main, ctx) {
  const { server, h, fill, api, toast, busy, modal, confirmDialog, canWrite, fmtTime } = ctx;
  const prefix = `/api/servers/${encodeURIComponent(server.id)}`;
  const list = h('div', { class: 'card' });
  const status = h('div', { class: 'muted', role: 'status' });
  let disposed = false;
  let request = 0;
  const statusLabels = { Enable: '已启用', Disable: '已停用', Waiting: '等待中', Running: '运行中', Success: '成功', Failed: '失败', Canceled: '已取消' };
  const statusName = (value) => statusLabels[value] || value || '-';

  function records(job) {
    const body = h('div');
    const controls = h('div', { class: 'toolbar' });
    modal(`${job.name} · 执行记录`, h('div', null, controls, body), [], { wide: true });
    async function loadPage(page) {
      fill(controls, h('span', { role: 'status' }, '正在读取执行记录…'));
      fill(body);
      try {
        const { items, hasNext } = await api('GET', `${prefix}/cronjobs/${job.id}/records?page=${page}`);
        if (disposed || !body.isConnected) return;
        fill(controls, h('span', { class: 'muted' }, `最近 30 天 · 第 ${page} 页`),
          h('button', { class: 'btn small', disabled: page === 1, onclick: () => loadPage(page - 1) }, '上一页'),
          h('button', { class: 'btn small', disabled: !hasNext, onclick: () => loadPage(page + 1) }, '下一页'),
          h('button', { class: 'btn small', onclick: () => loadPage(1) }, '刷新最新记录'));
        fill(body, items.length ? h('table', null,
          h('thead', null, h('tr', null, ['开始时间', '状态', '信息', '日志'].map((title) => h('th', null, title)))),
          h('tbody', null, items.map((record) => h('tr', null,
            h('td', null, fmtTime(record.startTime)), h('td', null, statusName(record.status)),
            h('td', { class: 'wrap' }, record.message || '-'),
            h('td', null, h('button', { class: 'btn small', onclick: busy(async (event) => {
              const button = event.currentTarget;
              const log = await api('GET', `${prefix}/records/${record.id}/log`);
              if (disposed || !button.isConnected) return;
              modal(`${job.name} · 执行日志 #${record.id}`, h('pre', { class: 'server-text-preview mono' }, log || '暂无日志'), [], { wide: true });
            }) }, '查看日志')))))) : h('div', { class: 'empty' }, page === 1 ? '最近 30 天暂无执行记录' : '本页暂无执行记录'));
      } catch (error) {
        if (disposed || !body.isConnected) return;
        fill(controls, h('button', { class: 'btn small', onclick: () => loadPage(page) }, '重试'));
        fill(body, h('div', { class: 'error', role: 'alert' }, error.message));
      }
    }
    void loadPage(1);
  }

  async function run(job) {
    if (!await confirmDialog('执行定时任务', `立即在 ${server.name} 执行“${job.name}”？`, { label: '执行' })) return;
    await api('POST', `${prefix}/cronjobs/${job.id}/run`);
    if (disposed) return;
    toast('已提交执行，若记录尚未出现请刷新');
    records(job);
    await reload();
  }

  async function remove(job) {
    if (!await confirmDialog('删除定时任务', `删除“${job.name}”及面板关联的执行记录？备份数据将保留。`,
      { danger: true, label: '删除任务' })) return;
    await api('POST', `${prefix}/cronjobs/${job.id}/delete`, { cleanData: false });
    toast('定时任务已删除');
    await reload();
  }

  let jobs = null;
  const search = h('input', { type: 'search', placeholder: '搜索名称 / 类型 / 调度', 'aria-label': '搜索定时任务', oninput: draw });
  const filter = h('select', { 'aria-label': '定时任务状态', onchange: draw },
    [['', '全部状态'], ['Enable', '已启用'], ['Disable', '已停用'], ['Failed', '最近执行失败']]
      .map(([value, label]) => h('option', { value }, label)));
  const clear = h('button', { class: 'btn link', hidden: true, onclick: () => {
    search.value = filter.value = '';
    draw();
    search.focus();
  } }, '清除筛选');

  function draw() {
    clear.hidden = !search.value && !filter.value;
    if (!jobs) return;
    const q = search.value.trim().toLowerCase();
    const items = jobs.filter((job) =>
      (!filter.value || (filter.value === 'Failed' ? job.lastRecordStatus : job.status) === filter.value) &&
      (!q || [job.name, job.type, job.spec].some((v) => String(v || '').toLowerCase().includes(q))));
    status.textContent = `显示 ${items.length} / ${jobs.length} 项 · 最近执行失败 ${jobs.filter((job) => job.lastRecordStatus === 'Failed').length} 项`;
    fill(list, items.length ? h('table', null,
      h('thead', null, h('tr', null, ['任务', '类型', '调度', '状态', '最近执行', '操作'].map((title) => h('th', null, title)))),
      h('tbody', null, items.map((job) => h('tr', null,
        h('td', null, job.name, job.temp && h('span', { class: 'badge' }, 'Fleet 临时任务')),
        h('td', null, job.type || '-'), h('td', { class: 'mono' }, job.spec || '-'),
        h('td', null, statusName(job.status)),
        h('td', null, h('span', { class: job.lastRecordStatus === 'Failed' ? 'badge bad' : '' }, statusName(job.lastRecordStatus)),
          h('div', { class: 'muted small' }, job.lastRecordTime || '-')),
        h('td', null, h('div', { class: 'actions' },
          h('button', { class: 'btn small', onclick: busy(() => records(job)) }, '执行记录'),
          job.script && h('button', { class: 'btn small', onclick: () => modal(`${job.name} · 任务脚本${job.scriptTruncated ? '（仅显示前 4000 个字符）' : ''}`,
            h('pre', { class: 'server-text-preview mono' }, job.script), [], { wide: true }) }, '查看脚本'),
          canWrite() && !job.temp && [
            h('button', { class: 'btn small', onclick: busy(() => run(job)) }, '执行'),
            h('button', { class: 'btn small', onclick: busy(async () => {
              const enable = job.status !== 'Enable';
              const action = enable ? '启用' : '停用';
              if (!await confirmDialog(`${action}定时任务`, `确定在 ${server.name} ${action}“${job.name}”吗？`, { label: action })) return;
              await api('POST', `${prefix}/cronjobs/${job.id}/status`, { enable });
              toast(enable ? '任务已启用' : '任务已停用');
              await reload();
            }) }, job.status === 'Enable' ? '停用' : '启用'),
            h('button', { class: 'btn small danger', onclick: busy(() => remove(job)) }, '删除'),
          ])))))) : h('div', { class: 'empty' }, jobs.length ? '没有符合筛选条件的任务' : '此服务器暂无定时任务'));
  }

  async function reload() {
    const token = ++request;
    jobs = null;
    fill(list);
    status.textContent = '正在读取定时任务…';
    try {
      const result = await api('GET', `${prefix}/cronjobs`);
      if (disposed || token !== request) return;
      jobs = result;
      draw();
    } catch (error) {
      if (disposed || token !== request) return;
      status.textContent = '定时任务读取失败';
      fill(list, h('div', { class: 'empty error', role: 'alert' }, error.message));
    }
  }

  fill(main, h('div', { class: 'toolbar server-filters' },
    search, filter, clear, status, h('span', { class: 'spacer' }),
    h('button', { class: 'btn', onclick: busy(reload) }, '刷新任务')), list);
  void reload();
  return () => { disposed = true; request++; };
}
