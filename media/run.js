/*
 * run.js - 本机运行面板的交互层
 * ------------------------------------------------------------
 * 输出是流式追加的，且必须限长：一个跑飞的程序可以瞬间吐出几十 MB，
 * 直接把 Webview 顶死。这里按"最多保留 N 个节点"的方式裁剪最旧的
 * 输出，同时保持用户当前的滚动位置（除非他本来就贴在底部）。
 */

(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  const el = (id) => document.getElementById(id);

  const dom = {
    fileLabel: el('file-label'),
    btnPick: el('btn-pick'),
    btnRun: el('btn-run'),
    btnCompile: el('btn-compile'),
    btnStop: el('btn-stop'),
    btnClear: el('btn-clear'),
    hint: el('hint'),
    terminal: el('terminal'),
    stdin: el('stdin')
  };

  const MAX_SEGMENTS = 4000;
  const MAX_CHARS = 512 * 1024;

  let state = {
    file: '',
    fileLabel: '（未选择文件）',
    sourceLanguage: 'slyz',
    compiling: false,
    running: false,
    compiledPath: '',
    hint: ''
  };

  let totalChars = 0;
  let placeholderNode = null;

  function post(message) {
    vscode.postMessage(message);
  }

  function isPinnedToBottom() {
    const t = dom.terminal;
    return t.scrollHeight - t.scrollTop - t.clientHeight < 24;
  }

  function scrollToBottom() {
    dom.terminal.scrollTop = dom.terminal.scrollHeight;
  }

  function clearPlaceholder() {
    if (placeholderNode !== null) {
      placeholderNode.remove();
      placeholderNode = null;
    }
  }

  function ensurePlaceholder() {
    if (dom.terminal.childElementCount > 0) return;
    placeholderNode = document.createElement('div');
    placeholderNode.className = 'placeholder';
    placeholderNode.textContent =
      '点“运行”会先用 slyz3c 编译当前文件，再用 slyzhost 在本机执行。\n' +
      '指令语义来自 src/kernel/slyzvm3.c，与裸机内核是同一份实现。';
    dom.terminal.appendChild(placeholderNode);
  }

  function append(stream, text) {
    if (typeof text !== 'string' || text.length === 0) return;

    const pinned = isPinnedToBottom();
    clearPlaceholder();

    const node = document.createElement('span');
    node.className = 'seg ' + (stream === 'err' ? 'err' : stream === 'sys' ? 'sys' : 'out');
    node.textContent = text;
    dom.terminal.appendChild(node);
    totalChars += text.length;

    /* 双重裁剪：节点数控制 DOM 体积，字符数控制内存。 */
    while (dom.terminal.childElementCount > MAX_SEGMENTS) {
      const first = dom.terminal.firstElementChild;
      if (first === null) break;
      totalChars -= (first.textContent || '').length;
      first.remove();
    }
    while (totalChars > MAX_CHARS && dom.terminal.childElementCount > 1) {
      const first = dom.terminal.firstElementChild;
      if (first === null) break;
      totalChars -= (first.textContent || '').length;
      first.remove();
    }

    if (pinned) scrollToBottom();
  }

  function renderState() {
    const kindTag =
      state.sourceLanguage === 'image' ? '　（已编译镜像）' : '';
    dom.fileLabel.textContent = state.fileLabel + kindTag;
    dom.fileLabel.title = state.file;

    dom.btnRun.disabled = state.compiling || state.running;
    dom.btnCompile.disabled = state.compiling || state.running;
    dom.btnStop.disabled = !state.running;
    dom.btnPick.disabled = state.running;

    dom.stdin.disabled = !state.running;

    dom.hint.textContent = state.hint || '';
    dom.hint.className = 'hint';
    if (/失败|缺少|错误|无法|没有/.test(state.hint)) {
      dom.hint.classList.add('error');
    } else if (/成功|正常结束/.test(state.hint)) {
      dom.hint.classList.add('ok');
    }

    if (!state.running) dom.stdin.placeholder =
      '输入内容并按回车送入运行中的应用（应用不读输入时无效）';
    else dom.stdin.placeholder = '应用正在运行，这里输入会送到它的 input()';
  }

  /* ---------------- 事件 ---------------- */

  dom.btnPick.addEventListener('click', function () {
    post({ type: 'pickFile' });
  });

  dom.btnCompile.addEventListener('click', function () {
    post({ type: 'compile' });
  });

  dom.btnRun.addEventListener('click', function () {
    post({ type: 'run' });
  });

  dom.btnStop.addEventListener('click', function () {
    post({ type: 'stop' });
  });

  dom.btnClear.addEventListener('click', function () {
    dom.terminal.textContent = '';
    totalChars = 0;
    placeholderNode = null;
    ensurePlaceholder();
    post({ type: 'clear' });
  });

  dom.stdin.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const value = dom.stdin.value;
    dom.stdin.value = '';
    post({ type: 'input', text: value });
  });

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'state') {
      state = message;
      renderState();
      return;
    }

    if (message.type === 'output') {
      append(message.stream, message.text);
    }
  });

  ensurePlaceholder();
  renderState();
  post({ type: 'ready' });
})();
