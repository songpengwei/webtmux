import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';

import './components/sidebar.js';
import './components/mobile-controls.js';

const MSG = {
  Input: '1',
  Ping: '2',
  ResizeTerminal: '3',
  SetEncoding: '4',
  TmuxSelectPane: '5',
  TmuxSelectWindow: '6',
  TmuxSplitPane: '7',
  TmuxClosePane: '8',
  TmuxCopyMode: '9',
  TmuxScrollUp: 'B',
  TmuxScrollDown: 'C',
  TmuxNewWindow: 'D',
  TmuxSwitchSession: 'E',

  Output: '1',
  Pong: '2',
  SetWindowTitle: '3',
  SetPreferences: '4',
  SetReconnect: '5',
  SetBufferSize: '6',
  TmuxLayoutUpdate: '7',
  TmuxModeUpdate: '9',
};

const MODE_STORAGE_KEY = 'webtmux:mode';
const MODE_TERMINAL = 'terminal';
const MODE_NATIVE = 'native';

class WebTmuxApp {
  constructor() {
    this.mode = MODE_TERMINAL;
    this.layout = null;
    this.ws = null;
    this.bufferSize = 1024;
    this.reconnectInterval = null;
    this.pendingSessionSwitch = null;
    this.inCopyMode = false;
    this.encoder = new TextEncoder();
    this.outputDecoder = new TextDecoder('utf-8');
    this.nativeTail = '';

    this.terminal = null;
    this.fitAddon = null;
    this.resizeObserver = null;

    this.bindElements();
    this.initShell();
    this.initTerminal();
    this.initNativeMode();
    this.applyMode(this.detectInitialMode(), false);
    this.connect();

    window.webtmux = this;
  }

  bindElements() {
    this.elements = {
      shell: document.getElementById('app-shell'),
      titleMain: document.getElementById('title-main'),
      titleMeta: document.getElementById('title-meta'),
      status: document.getElementById('connection-status'),
      modeTerminal: document.getElementById('mode-terminal'),
      modeNative: document.getElementById('mode-native'),
      terminalView: document.getElementById('terminal-view'),
      terminalContainer: document.getElementById('terminal-container'),
      terminal: document.getElementById('terminal'),
      nativeView: document.getElementById('native-view'),
      nativeTranscript: document.getElementById('native-transcript'),
      nativeComposer: document.getElementById('native-composer'),
      nativeSend: document.getElementById('native-send'),
      nativePaneBtn: document.getElementById('native-pane-btn'),
      nativeWindowBtn: document.getElementById('native-window-btn'),
      nativeCopyBtn: document.getElementById('native-copy-btn'),
      nativeClearBtn: document.getElementById('native-clear-btn'),
      nativeTerminalBtn: document.getElementById('native-terminal-btn'),
      contextSession: document.getElementById('context-session'),
      contextWindow: document.getElementById('context-window'),
      contextPane: document.getElementById('context-pane'),
    };
  }

  initShell() {
    this.elements.modeTerminal.addEventListener('click', () => this.applyMode(MODE_TERMINAL));
    this.elements.modeNative.addEventListener('click', () => this.applyMode(MODE_NATIVE));
  }

  detectInitialMode() {
    const stored = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (stored === MODE_TERMINAL || stored === MODE_NATIVE) {
      return stored;
    }

    const narrow = window.matchMedia('(max-width: 768px)').matches;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    return (narrow || coarse) ? MODE_NATIVE : MODE_TERMINAL;
  }

  applyMode(mode, persist = true) {
    this.mode = mode;

    if (persist) {
      window.localStorage.setItem(MODE_STORAGE_KEY, mode);
    }

    this.elements.modeTerminal.classList.toggle('active', mode === MODE_TERMINAL);
    this.elements.modeNative.classList.toggle('active', mode === MODE_NATIVE);
    this.elements.terminalView.classList.toggle('active', mode === MODE_TERMINAL);
    this.elements.nativeView.classList.toggle('active', mode === MODE_NATIVE);
    this.elements.shell.classList.toggle('terminal-mode', mode === MODE_TERMINAL);
    this.elements.shell.classList.toggle('native-mode', mode === MODE_NATIVE);

    if (mode === MODE_TERMINAL && this.fitAddon) {
      requestAnimationFrame(() => {
        this.fitAddon.fit();
        this.sendResize();
        this.terminal.focus();
      });
    }

    if (mode === MODE_NATIVE) {
      requestAnimationFrame(() => this.elements.nativeComposer.focus());
    }
  }

  initTerminal() {
    this.terminal = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: {
        background: '#0b1220',
        foreground: '#e5edf8',
        cursor: '#f8fafc',
        selection: 'rgba(143, 184, 255, 0.28)',
      },
      scrollback: 0,
      allowProposedApi: true,
    });

    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(this.elements.terminal);

    try {
      this.terminal.loadAddon(new WebglAddon());
    } catch (e) {
      console.warn('WebGL addon not supported:', e);
    }

    this.fitAddon.fit();
    this.terminal.focus();

    this.resizeObserver = new ResizeObserver(() => {
      if (this.mode !== MODE_TERMINAL) {
        return;
      }
      this.fitAddon.fit();
      this.sendResize();
    });
    this.resizeObserver.observe(this.elements.terminalContainer);

    this.terminal.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;

      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'c') {
        const selection = this.terminal.getSelection();
        if (selection) {
          navigator.clipboard.writeText(selection).catch((err) => {
            console.warn('Failed to copy:', err);
          });
          return false;
        }
        return true;
      }

      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'v') {
        ev.preventDefault();
        navigator.clipboard.readText().then((text) => {
          if (text) {
            this.sendInputBytes(this.encoder.encode(text));
          }
        }).catch((err) => {
          console.warn('Failed to paste:', err);
        });
        return false;
      }

      const arrowMap = {
        ArrowUp: '\x1b[A',
        ArrowDown: '\x1b[B',
        ArrowRight: '\x1b[C',
        ArrowLeft: '\x1b[D',
      };

      if (arrowMap[ev.key]) {
        const bytes = new Uint8Array([...arrowMap[ev.key]].map((c) => c.charCodeAt(0)));
        this.sendInputBytes(bytes);
        return false;
      }

      if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        const ctrlMap = {
          n: '\x0e',
          p: '\x10',
          j: '\x0a',
          k: '\x0b',
        };
        const key = ev.key.toLowerCase();
        if (ctrlMap[key]) {
          this.sendInputBytes(new Uint8Array([ctrlMap[key].charCodeAt(0)]));
          return false;
        }
      }

      return true;
    });

    this.terminal.onData((data) => {
      if (this.inCopyMode && data.length === 1) {
        this.sendMessage(MSG.TmuxCopyMode, '0');
        this.inCopyMode = false;
      }
      this.sendInputBytes(this.encoder.encode(data));
    });

    this.setupTouchHandling();
  }

  initNativeMode() {
    this.elements.nativeSend.addEventListener('click', () => this.sendNativeComposer());
    this.elements.nativeComposer.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        this.sendNativeComposer();
      }
    });

    this.elements.nativeComposer.addEventListener('input', () => {
      const input = this.elements.nativeComposer;
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
    });

    this.elements.nativeCopyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(this.elements.nativeTranscript.innerText).catch((err) => {
        console.warn('Failed to copy output:', err);
      });
    });

    this.elements.nativeClearBtn.addEventListener('click', () => this.clearNativeTranscript());
    this.elements.nativeTerminalBtn.addEventListener('click', () => this.applyMode(MODE_TERMINAL));
    this.elements.nativePaneBtn.addEventListener('click', () => this.selectAdjacentPane());
    this.elements.nativeWindowBtn.addEventListener('click', () => this.selectAdjacentWindow());
  }

  bytesToBinaryString(bytes) {
    const chunkSize = 0x8000;
    let binary = '';

    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }

    return binary;
  }

  sendInputBytes(bytes) {
    const effectiveBufferSize = Math.max(1, this.bufferSize - 1);
    const maxChunkSize = Math.max(1, Math.floor(effectiveBufferSize / 4) * 3);

    for (let i = 0; i < bytes.length; i += maxChunkSize) {
      const chunk = bytes.subarray(i, i + maxChunkSize);
      this.sendMessage(MSG.Input, btoa(this.bytesToBinaryString(chunk)));
    }
  }

  connect() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}${window.location.pathname}ws`;

    this.ws = new WebSocket(wsUrl, ['webtty']);
    this.updateConnectionState('Connecting...', false);

    this.ws.onopen = () => {
      const authToken = window.gotty_auth_token || '';
      this.ws.send(JSON.stringify({ AuthToken: authToken, Arguments: '' }));
      this.sendMessage(MSG.SetEncoding, 'base64');
      this.updateConnectionState('Connected', true);

      setTimeout(() => {
        this.sendResize();
        if (this.mode === MODE_TERMINAL) {
          this.terminal.focus();
        }
      }, 100);

      if (this.pendingSessionSwitch) {
        setTimeout(() => {
          this.switchSession(this.pendingSessionSwitch);
          this.pendingSessionSwitch = null;
        }, 200);
      }
    };

    this.ws.onmessage = (event) => this.handleMessage(event.data);

    this.ws.onclose = () => {
      this.updateConnectionState('Disconnected', false);
      const otherSessions = this.layout?.sessions?.filter((s) => !s.active) || [];
      if (otherSessions.length > 0) {
        this.pendingSessionSwitch = otherSessions[0].name;
        setTimeout(() => this.connect(), 500);
      } else if (this.reconnectInterval) {
        setTimeout(() => this.connect(), this.reconnectInterval * 1000);
      }
    };

    this.ws.onerror = (error) => {
      console.error('WebSocket error:', error);
      this.updateConnectionState('Connection error', false);
    };
  }

  updateConnectionState(label, connected) {
    this.elements.status.textContent = label;
    this.elements.status.classList.toggle('connected', connected);
    this.elements.titleMeta.textContent = connected
      ? this.describeActiveContext()
      : label;
  }

  handleMessage(data) {
    const type = data[0];
    const payload = data.slice(1);

    switch (type) {
      case MSG.Output:
        this.handleOutputMessage(payload);
        break;
      case MSG.Pong:
        break;
      case MSG.SetWindowTitle:
        document.title = payload;
        this.elements.titleMain.textContent = payload;
        break;
      case MSG.SetPreferences:
        this.applyPreferences(JSON.parse(payload));
        break;
      case MSG.SetReconnect:
        this.reconnectInterval = parseInt(payload, 10);
        break;
      case MSG.SetBufferSize:
        this.bufferSize = parseInt(payload, 10);
        break;
      case MSG.TmuxLayoutUpdate:
        this.layout = JSON.parse(payload);
        this.handleLayoutUpdate();
        break;
      case MSG.TmuxModeUpdate:
        this.inCopyMode = JSON.parse(payload).inCopyMode;
        break;
      default:
        console.warn('Unknown message type:', type);
    }
  }

  handleOutputMessage(payload) {
    const binaryString = atob(payload);
    const withoutOsc = this.handleOSC52(binaryString);
    const bytes = new Uint8Array(withoutOsc.length);
    for (let i = 0; i < withoutOsc.length; i++) {
      bytes[i] = withoutOsc.charCodeAt(i);
    }

    this.terminal.write(bytes);
    const text = this.outputDecoder.decode(bytes, { stream: true });
    this.appendNativeOutput(this.toNativeReadableText(text));
  }

  applyPreferences(prefs) {
    if (prefs.fontSize) {
      this.terminal.options.fontSize = prefs.fontSize;
      this.fitAddon.fit();
    }
  }

  sendMessage(type, payload = '') {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(type + payload);
    }
  }

  sendResize() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const dims = {
      columns: this.terminal.cols,
      rows: this.terminal.rows,
    };
    this.sendMessage(MSG.ResizeTerminal, JSON.stringify(dims));
  }

  setupTouchHandling() {
    let touchStartY = 0;

    this.elements.terminal.addEventListener('touchstart', (e) => {
      touchStartY = e.touches[0].clientY;
    }, { passive: true });

    this.elements.terminal.addEventListener('touchmove', (e) => {
      if (this.mode !== MODE_TERMINAL) {
        return;
      }

      const deltaY = touchStartY - e.touches[0].clientY;
      const threshold = 30;

      if (Math.abs(deltaY) > threshold) {
        if (!this.inCopyMode) {
          this.sendMessage(MSG.TmuxCopyMode, '1');
          this.inCopyMode = true;
        }

        const lines = Math.floor(Math.abs(deltaY) / 20);
        if (lines > 0) {
          if (deltaY > 0) {
            this.sendMessage(MSG.TmuxScrollDown, String(lines));
          } else {
            this.sendMessage(MSG.TmuxScrollUp, String(lines));
          }
          touchStartY = e.touches[0].clientY;
        }
      }
    }, { passive: true });

    this.terminal.attachCustomWheelEventHandler((event) => {
      if (this.mode !== MODE_TERMINAL) {
        return true;
      }

      if (event.deltaY < 0 && !this.inCopyMode) {
        this.sendMessage(MSG.TmuxCopyMode, '1');
        this.inCopyMode = true;
      }

      if (this.inCopyMode) {
        const lines = Math.max(1, Math.floor(Math.abs(event.deltaY) / 50));
        if (event.deltaY < 0) {
          this.sendMessage(MSG.TmuxScrollUp, String(lines));
        } else {
          this.sendMessage(MSG.TmuxScrollDown, String(lines));
        }
        return false;
      }

      return true;
    });
  }

  toNativeReadableText(text) {
    this.nativeTail += text;

    const csiPattern = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
    const oscPattern = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
    const singlePattern = /\x1b[@-Z\\-_]/g;

    let cleaned = this.nativeTail
      .replace(oscPattern, '')
      .replace(csiPattern, '')
      .replace(singlePattern, '')
      .replace(/\r/g, '')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

    const trailingEscape = cleaned.match(/\x1b(?:\[[0-9;?]*[ -/]*|][^\x07\x1b]*)?$/);
    if (trailingEscape) {
      this.nativeTail = trailingEscape[0];
      cleaned = cleaned.slice(0, -trailingEscape[0].length);
    } else {
      this.nativeTail = '';
    }

    return cleaned;
  }

  appendNativeOutput(text) {
    if (!text) {
      return;
    }

    const transcript = this.elements.nativeTranscript;
    const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
    const empty = transcript.querySelector('.native-empty');
    if (empty) {
      empty.remove();
    }

    transcript.appendChild(document.createTextNode(text));

    if (nearBottom) {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }

  clearNativeTranscript() {
    this.elements.nativeTranscript.textContent = '';
    const placeholder = document.createElement('div');
    placeholder.className = 'native-empty';
    placeholder.textContent = 'Output from the active pane will appear here.';
    this.elements.nativeTranscript.appendChild(placeholder);
  }

  sendNativeComposer() {
    const composer = this.elements.nativeComposer;
    const value = composer.value.trim();
    if (!value) {
      return;
    }

    this.sendInputBytes(this.encoder.encode(`${value}\n`));
    composer.value = '';
    composer.style.height = 'auto';
  }

  handleLayoutUpdate() {
    window.dispatchEvent(new CustomEvent('tmux-layout-update', {
      detail: this.layout,
    }));

    this.elements.contextSession.textContent = this.layout?.sessionName || 'Unknown';
    this.elements.contextWindow.textContent = this.activeWindow()?.name || 'Unknown';
    this.elements.contextPane.textContent = this.activePaneLabel();
    this.elements.titleMeta.textContent = this.describeActiveContext();
  }

  activeWindow() {
    return this.layout?.windows?.find((window) => window.id === this.layout.activeWindowId) || null;
  }

  activePane() {
    return this.activeWindow()?.panes?.find((pane) => pane.id === this.layout.activePaneId) || null;
  }

  activePaneLabel() {
    const pane = this.activePane();
    if (!pane) {
      return 'Unknown';
    }
    return pane.title || pane.command || pane.id;
  }

  describeActiveContext() {
    const session = this.layout?.sessionName || 'No session';
    const windowName = this.activeWindow()?.name || 'No window';
    const pane = this.activePaneLabel();
    return `${session} / ${windowName} / ${pane}`;
  }

  selectAdjacentPane() {
    const panes = this.activeWindow()?.panes || [];
    if (panes.length === 0) {
      return;
    }

    const activeIndex = panes.findIndex((pane) => pane.id === this.layout.activePaneId);
    const next = panes[(activeIndex + 1 + panes.length) % panes.length];
    this.selectPane(next.id);
  }

  selectAdjacentWindow() {
    const windows = this.layout?.windows || [];
    if (windows.length === 0) {
      return;
    }

    const activeIndex = windows.findIndex((window) => window.id === this.layout.activeWindowId);
    const next = windows[(activeIndex + 1 + windows.length) % windows.length];
    this.selectWindow(next.id);
  }

  selectPane(paneId) {
    this.sendMessage(MSG.TmuxSelectPane, paneId);
  }

  selectWindow(windowId) {
    this.sendMessage(MSG.TmuxSelectWindow, windowId);
  }

  splitPane(horizontal) {
    this.sendMessage(MSG.TmuxSplitPane, horizontal ? 'h' : 'v');
  }

  closePane(paneId) {
    this.sendMessage(MSG.TmuxClosePane, paneId);
  }

  newWindow() {
    this.sendMessage(MSG.TmuxNewWindow, '');
  }

  switchSession(sessionName) {
    this.sendMessage(MSG.TmuxSwitchSession, sessionName);
  }

  enterCopyMode() {
    this.sendMessage(MSG.TmuxCopyMode, '1');
    this.inCopyMode = true;
  }

  exitCopyMode() {
    this.sendMessage(MSG.TmuxCopyMode, '0');
    this.inCopyMode = false;
  }

  handleOSC52(data) {
    const ESC = String.fromCharCode(0x1b);
    const oscStart = ESC + ']52;';
    let result = data;
    let startIdx = data.indexOf(oscStart);

    while (startIdx !== -1) {
      let endIdx = -1;
      let termLen = 1;

      for (let i = startIdx + oscStart.length; i < data.length; i++) {
        if (data.charCodeAt(i) === 0x07) {
          endIdx = i;
          termLen = 1;
          break;
        }
        if (data.charCodeAt(i) === 0x1b && i + 1 < data.length && data[i + 1] === '\\') {
          endIdx = i;
          termLen = 2;
          break;
        }
      }

      if (endIdx === -1) break;

      const content = data.substring(startIdx + oscStart.length, endIdx);
      const semiIdx = content.indexOf(';');
      if (semiIdx !== -1) {
        const base64Data = content.substring(semiIdx + 1);
        if (base64Data && base64Data !== '?') {
          try {
            const binaryStr = atob(base64Data);
            const bytes = Uint8Array.from(binaryStr, (c) => c.charCodeAt(0));
            const text = new TextDecoder('utf-8').decode(bytes);
            navigator.clipboard.writeText(text);
          } catch (e) {
            // ignore clipboard decode errors
          }
        }
      }

      const fullSeq = data.substring(startIdx, endIdx + termLen);
      result = result.replace(fullSeq, '');
      startIdx = result.indexOf(oscStart, startIdx);
    }

    return result;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new WebTmuxApp();
});
