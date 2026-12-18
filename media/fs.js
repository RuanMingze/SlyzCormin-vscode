/*
 * fs.js - SlyzFS 浏览器面板的交互层
 * ------------------------------------------------------------
 * 这个脚本只做渲染与事件收集，所有磁盘操作都 postMessage 给扩展，
 * 由扩展调用 slyzhost 完成。
 *
 * 刻意不使用 alert / confirm / prompt：三种原生弹窗在 Webview 里
 * 样式不可控、会阻塞消息循环，也无法和主题配色协调。下面的
 * showDialog() 是一个自绘的替代品，支持输入框、危险样式与键盘操作。
 */

(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const el = (id) => document.getElementById(id);

  const dom = {
    diskName: el('disk-name'),
    btnPick: el('btn-pick'),
    btnCreate: el('btn-create'),
    btnClose: el('btn-close'),
    volumeTabs: el('volume-tabs'),
    btnUp: el('btn-up'),
    path: el('path'),
    btnRefresh: el('btn-refresh'),
    usage: el('usage'),
    usageFill: el('usage-fill'),
    usageText: el('usage-text'),
    list: el('list'),
    empty: el('empty'),
    preview: el('preview'),
    previewTitle: el('preview-title'),
    previewBody: el('preview-body'),
    btnExport: el('btn-export'),
    btnPreviewClose: el('btn-preview-close'),
    btnMkdir: el('btn-mkdir'),
    btnImport: el('btn-import'),
    btnFormat: el('btn-format'),
    overlay: el('overlay'),
    dialogTitle: el('dialog-title'),
    dialogMessage: el('dialog-message'),
    dialogInput: el('dialog-input'),
    dialogCancel: el('dialog-cancel'),
    dialogOk: el('dialog-ok'),
    toasts: el('toasts'),
    busy: el('busy'),
    busyText: el('busy-text')
  };

  const ICON_FOLDER =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">' +
    '<path d="M1.5 3.2h4.1l1.1 1.6h7.8v8.2H1.5z" opacity="0.9"/></svg>';
  const ICON_FILE =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">' +
    '<path d="M3.5 1.5h6l3 3v10h-9z" opacity="0.9"/></svg>';

  /** @type {{phase:string,imagePath:string,imageName:string,writable:boolean,volume:string,volumes:any[],volumeInfo:any,currentPath:string,entries:any[],message:string}} */
  let state = {
    phase: 'noimage',
    imagePath: '',
    imageName: '',
    writable: true,
    volume: 'C',
    volumes: [],
    volumeInfo: undefined,
    currentPath: '',
    entries: [],
    message: ''
  };

  let selectedPath = '';
  let previewPath = '';
  let busy = false;

  /* ============================================================
   * 工具
   * ============================================================ */

  function post(message) {
    vscode.postMessage(message);
  }

  function joinPath(parent, name) {
    return parent.length === 0 ? name : parent + '\\' + name;
  }

  function parentOf(target) {
    const index = target.lastIndexOf('\\');
    return index < 0 ? '' : target.slice(0, index);
  }

  function formatBytes(value) {
    if (typeof value !== 'number' || value < 0) return '—';
    if (value < 1024) return value + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let scaled = value / 1024;
    let index = 0;
    while (scaled >= 1024 && index < units.length - 1) {
      scaled /= 1024;
      index++;
    }
    return scaled.toFixed(scaled >= 10 ? 0 : 1) + ' ' + units[index];
  }

  function formatTime(seconds) {
    if (typeof seconds !== 'number' || seconds <= 0) return '';
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return (
      date.getFullYear() +
      '-' +
      pad(date.getMonth() + 1) +
      '-' +
      pad(date.getDate()) +
      ' ' +
      pad(date.getHours()) +
      ':' +
      pad(date.getMinutes())
    );
  }

  function toast(kind, text) {
    const node = document.createElement('div');
    node.className = 'toast ' + kind;
    node.textContent = text;
    dom.toasts.appendChild(node);
    window.setTimeout(function () {
      node.remove();
    }, 4200);
  }

  function setBusy(on, text) {
    busy = on;
    dom.busy.classList.toggle('hidden', !on);
    dom.busyText.textContent = text && text.length > 0 ? text : '处理中…';
  }

  /* ============================================================
   * 自绘对话框
   * ============================================================ */

  /**
   * @param {{title:string,message?:string,input?:boolean,value?:string,
   *          okText?:string,danger?:boolean}} options
   * @returns {Promise<string|null>} 取消返回 null，否则返回输入内容（无输入框时返回 ''）
   */
  function showDialog(options) {
    return new Promise(function (resolve) {
      dom.dialogTitle.textContent = options.title;
      dom.dialogMessage.textContent = options.message || '';
      dom.dialogMessage.classList.toggle('hidden', !options.message);

      const useInput = options.input === true;
      dom.dialogInput.classList.toggle('hidden', !useInput);
      dom.dialogInput.value = options.value || '';

      dom.dialogOk.textContent = options.okText || '确定';
      dom.dialogOk.className = options.danger ? 'btn btn-danger' : 'btn btn-primary';
      dom.dialogCancel.textContent = '取消';

      dom.overlay.classList.remove('hidden');

      let settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        dom.overlay.classList.add('hidden');
        dom.dialogOk.onclick = null;
        dom.dialogCancel.onclick = null;
        dom.dialogInput.onkeydown = null;
        dom.overlay.onclick = null;
        resolve(result);
      }

      dom.dialogOk.onclick = function () {
        finish(useInput ? dom.dialogInput.value : '');
      };
      dom.dialogCancel.onclick = function () {
        finish(null);
      };
      dom.overlay.onclick = function (event) {
        if (event.target === dom.overlay) finish(null);
      };
      dom.dialogInput.onkeydown = function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(dom.dialogInput.value);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(null);
        }
      };

      if (useInput) {
        dom.dialogInput.focus();
        dom.dialogInput.select();
      } else {
        dom.dialogOk.focus();
      }
    });
  }

  /* ============================================================
   * 渲染
   * ============================================================ */

  function render() {
    renderHeader();
    renderVolumes();
    renderUsage();
    renderList();
    renderPreview();
  }

  function renderHeader() {
    const hasImage = state.imagePath.length > 0;
    dom.diskName.textContent = hasImage ? state.imageName : '未打开镜像';
    dom.diskName.title = state.imagePath;
    dom.btnClose.classList.toggle('hidden', !hasImage);
    dom.btnUp.disabled = state.currentPath.length === 0 || !hasImage;
    dom.btnRefresh.disabled = !hasImage;

    const shown = state.currentPath.length === 0 ? '\\' : '\\' + state.currentPath;
    dom.path.textContent = hasImage ? state.volume + ':' + shown : '';
    dom.path.title = hasImage ? state.volume + ':' + shown : '';

    dom.btnMkdir.disabled = !hasImage || !state.writable;
    dom.btnImport.disabled = !hasImage || !state.writable;
    dom.btnFormat.disabled = !hasImage || !state.writable;
  }

  function renderVolumes() {
    dom.volumeTabs.textContent = '';
    if (state.volumes.length === 0) return;

    state.volumes.forEach(function (volume) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'volume-tab';
      if (volume.letter === state.volume) tab.classList.add('active');
      if (!volume.mounted) tab.classList.add('disabled');

      const title = document.createElement('span');
      title.textContent = volume.letter + ':';
      tab.appendChild(title);

      const role = document.createElement('span');
      role.className = 'tab-role';
      role.textContent = volume.mounted ? volume.role : '未挂载';
      tab.appendChild(role);

      if (volume.mounted) {
        tab.addEventListener('click', function () {
          if (volume.letter === state.volume) return;
          selectedPath = '';
          post({ type: 'selectVolume', volume: volume.letter });
        });
      }
      dom.volumeTabs.appendChild(tab);
    });
  }

  function renderUsage() {
    const info = state.volumeInfo;
    if (!info || !info.mounted || typeof info.total_bytes !== 'number' || info.total_bytes <= 0) {
      dom.usage.classList.add('hidden');
      return;
    }
    dom.usage.classList.remove('hidden');

    const used = typeof info.used_bytes === 'number' ? info.used_bytes : 0;
    const total = info.total_bytes;
    const percent = Math.min(100, Math.max(0, (used / total) * 100));
    dom.usageFill.style.width = percent.toFixed(1) + '%';
    dom.usageText.textContent =
      formatBytes(used) + ' / ' + formatBytes(total) +
      '　剩余 ' + formatBytes(typeof info.free_bytes === 'number' ? info.free_bytes : total - used);
  }

  function renderList() {
    dom.list.textContent = '';

    if (state.phase === 'noimage') {
      dom.list.classList.add('hidden');
      showEmpty('还没有打开磁盘镜像',
        '点上面的「新建」直接生成一块 32MB 的 SlyzFS v2 磁盘（自动建好 C/R/D 三个卷），\n' +
        '或者点「打开」选择已有的 SaylterOS 镜像。\n' +
        '工具链随扩展一起安装，不需要先编译任何东西。');
      return;
    }

    if (state.phase === 'error') {
      dom.list.classList.add('hidden');
      showEmpty('读取失败', state.message || '原因未知');
      return;
    }

    if (state.entries.length === 0) {
      dom.list.classList.add('hidden');
      showEmpty('这个目录是空的', '可以在下面新建目录或导入文件。');
      return;
    }

    hideEmpty();
    dom.list.classList.remove('hidden');

    state.entries.forEach(function (entry) {
      dom.list.appendChild(buildRow(entry));
    });

    const selectedRow = dom.list.querySelector('.row.selected');
    if (selectedRow) selectedRow.scrollIntoView({ block: 'nearest' });
  }

  function showEmpty(title, detail) {
    dom.empty.textContent = '';

    const titleNode = document.createElement('div');
    titleNode.className = 'empty-title';
    titleNode.textContent = title;
    dom.empty.appendChild(titleNode);

    const detailNode = document.createElement('div');
    detailNode.className = 'empty-detail';
    detailNode.textContent = detail;
    dom.empty.appendChild(detailNode);

    dom.empty.classList.remove('hidden');
  }

  function hideEmpty() {
    dom.empty.classList.add('hidden');
  }

  function buildRow(entry) {
    const isDir = entry.type === 'dir';
    const fullPath = joinPath(state.currentPath, entry.name);

    const row = document.createElement('div');
    row.className = 'row' + (isDir ? ' dir' : '');
    row.dataset.path = fullPath;
    row.dataset.kind = entry.type;
    if (fullPath === selectedPath) row.classList.add('selected');

    const icon = document.createElement('span');
    icon.className = 'row-icon';
    icon.innerHTML = isDir ? ICON_FOLDER : ICON_FILE;
    row.appendChild(icon);

    const name = document.createElement('span');
    name.className = 'row-name';
    name.textContent = entry.name;
    name.title = entry.name;
    row.appendChild(name);

    if (entry.protected) {
      const lock = document.createElement('span');
      lock.className = 'lock';
      lock.textContent = '🔒';
      lock.title = '受保护：不可删除';
      row.appendChild(lock);
    }

    const meta = document.createElement('span');
    meta.className = 'row-meta';
    meta.textContent = isDir ? entry.mode_text : formatBytes(entry.size);
    meta.title = '权限 ' + entry.mode_text + (entry.modified ? '　修改于 ' + formatTime(entry.modified) : '');
    row.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    if (!isDir) {
      actions.appendChild(actionButton('预览', false, function () {
        selectedPath = fullPath;
        previewPath = fullPath;
        post({ type: 'preview', path: fullPath });
      }));
      actions.appendChild(actionButton('导出', false, function () {
        selectedPath = fullPath;
        post({ type: 'export', path: fullPath });
      }));
    }
    if (!entry.protected) {
      actions.appendChild(actionButton('改名', false, function () {
        selectedPath = fullPath;
        void requestRename(fullPath, entry.name);
      }));
      actions.appendChild(actionButton('删除', true, function () {
        selectedPath = fullPath;
        void requestRemove(fullPath, isDir, entry.name);
      }));
    }
    row.appendChild(actions);

    row.addEventListener('click', function () {
      selectPath(fullPath);
    });

    row.addEventListener('dblclick', function () {
      if (isDir) {
        post({ type: 'navigate', path: fullPath });
      } else {
        selectedPath = fullPath;
        previewPath = fullPath;
        post({ type: 'preview', path: fullPath });
        render();
      }
    });

    return row;
  }

  function actionButton(label, danger, handler) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-action' + (danger ? ' danger' : '');
    button.textContent = label;
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      handler();
    });
    return button;
  }

  function selectPath(target) {
    selectedPath = target;
    const rows = dom.list.querySelectorAll('.row');
    rows.forEach(function (row) {
      row.classList.toggle('selected', row.dataset.path === target);
    });
  }

  function renderPreview() {
    if (previewPath.length === 0) {
      dom.preview.classList.add('closed');
      return;
    }
    dom.preview.classList.remove('closed');
    dom.previewTitle.textContent = state.volume + ':\\' + previewPath;
  }

  async function requestRemove(target, isDir, name) {
    const answer = await showDialog({
      title: isDir ? '删除目录' : '删除文件',
      message:
        (isDir ? '目录 ' : '文件 ') + name + ' 将被永久删除。\n' +
        'SlyzFS v2 没有回收站，这一步不可撤销。',
      okText: '删除',
      danger: true
    });
    if (answer === null) return;
    post({ type: 'remove', path: target, isDirectory: isDir });
  }

  async function requestRename(target, currentName) {
    const answer = await showDialog({
      title: '重命名',
      message: '输入新的名字（不能包含路径分隔符）：',
      input: true,
      value: currentName,
      okText: '重命名'
    });
    if (answer === null) return;
    const trimmed = answer.trim();
    if (trimmed.length === 0 || trimmed === currentName) return;
    post({ type: 'rename', path: target, to: trimmed });
  }

  /* ============================================================
   * 事件绑定
   * ============================================================ */

  dom.btnPick.addEventListener('click', function () {
    post({ type: 'pickImage' });
  });

  dom.btnCreate.addEventListener('click', function () {
    post({ type: 'createImage' });
  });

  dom.btnClose.addEventListener('click', function () {
    previewPath = '';
    selectedPath = '';
    post({ type: 'closeImage' });
  });

  dom.btnRefresh.addEventListener('click', function () {
    post({ type: 'refresh' });
  });

  dom.btnUp.addEventListener('click', function () {
    post({ type: 'up' });
  });

  dom.btnMkdir.addEventListener('click', async function () {
    const answer = await showDialog({
      title: '新建目录',
      message: '在当前目录下创建：' + (state.currentPath.length === 0 ? '根目录' : state.currentPath),
      input: true,
      value: '',
      okText: '创建'
    });
    if (answer === null) return;
    const trimmed = answer.trim();
    if (trimmed.length === 0) return;
    post({ type: 'mkdir', name: trimmed });
  });

  dom.btnImport.addEventListener('click', function () {
    post({ type: 'import' });
  });

  dom.btnFormat.addEventListener('click', async function () {
    const first = await showDialog({
      title: '格式化磁盘',
      message:
        '这会重建分区表，并把 C: / R: / D: 三个卷全部清空。\n' +
        '镜像里的所有数据都会消失，且无法恢复。\n\n' +
        '当前镜像：' + state.imageName,
      okText: '继续',
      danger: true
    });
    if (first === null) return;

    const second = await showDialog({
      title: '再确认一次',
      message: '输入 FORMAT 以确认执行。',
      input: true,
      value: '',
      okText: '格式化',
      danger: true
    });
    if (second === null) return;
    if (second.trim().toUpperCase() !== 'FORMAT') {
      toast('info', '输入不匹配，已取消格式化');
      return;
    }
    previewPath = '';
    selectedPath = '';
    post({ type: 'format' });
  });

  dom.btnExport.addEventListener('click', function () {
    if (previewPath.length === 0) return;
    post({ type: 'export', path: previewPath });
  });

  dom.btnPreviewClose.addEventListener('click', function () {
    previewPath = '';
    renderPreview();
  });

  dom.list.addEventListener('keydown', function (event) {
    const rows = Array.from(dom.list.querySelectorAll('.row'));
    if (rows.length === 0) return;

    const index = rows.findIndex(function (row) {
      return row.dataset.path === selectedPath;
    });

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = rows[Math.min(rows.length - 1, index + 1)];
      if (next) {
        selectPath(next.dataset.path);
        next.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = rows[Math.max(0, index < 0 ? 0 : index - 1)];
      if (prev) {
        selectPath(prev.dataset.path);
        prev.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (event.key === 'Enter' && index >= 0) {
      event.preventDefault();
      const row = rows[index];
      if (row.dataset.kind === 'dir') {
        post({ type: 'navigate', path: row.dataset.path });
      } else {
        previewPath = row.dataset.path;
        post({ type: 'preview', path: row.dataset.path });
        render();
      }
      return;
    }

    if ((event.key === 'Delete' || event.key === 'Backspace') && index >= 0) {
      event.preventDefault();
      const row = rows[index];
      const name = row.querySelector('.row-name').textContent;
      void requestRemove(row.dataset.path, row.dataset.kind === 'dir', name);
      return;
    }

    if (event.key === 'F2' && index >= 0) {
      event.preventDefault();
      const row = rows[index];
      const name = row.querySelector('.row-name').textContent;
      void requestRename(row.dataset.path, name);
    }
  });

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'state') {
      state = message.state;
      if (state.phase !== 'ready') previewPath = '';
      render();
      return;
    }

    if (message.type === 'busy') {
      setBusy(message.on === true, typeof message.text === 'string' ? message.text : '');
      return;
    }

    if (message.type === 'toast') {
      toast(message.kind || 'info', message.text || '');
      return;
    }

    if (message.type === 'preview') {
      previewPath = message.path;
      renderPreview();
      if (message.binary === true) {
        dom.previewBody.classList.add('binary');
        dom.previewBody.textContent =
          '二进制文件，不预览内容。\n大小：' + formatBytes(message.size) +
          (message.clipped ? '（已截断到 1MB）' : '') +
          '\n可以点右上角“导出”保存到本地。';
      } else {
        dom.previewBody.classList.remove('binary');
        dom.previewBody.textContent =
          message.text + (message.clipped ? '\n\n…（已截断到 1MB）' : '');
      }
    }
  });

  post({ type: 'ready' });
})();
