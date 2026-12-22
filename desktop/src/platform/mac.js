'use strict';
// macOS: Chromium captures (ScreenCaptureKit) and encodes (VideoToolbox) on the GPU by itself;
// native/kscreen-audio.swift adds the Mac's sound without kScreen and the apps the user excluded.
const { app, desktopCapturer, dialog, Menu, shell, systemPreferences } = require('electron');
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const { tr } = require('../i18n');

const SCREEN_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

function helperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'kscreen-audio')
    : path.join(__dirname, '..', '..', 'native', 'kscreen-audio-mac');
}

// Mouse moves over the window must not hold back the captured frames (see native/kscreen-cursor.m).
try {
  require(app.isPackaged
    ? path.join(process.resourcesPath, 'kscreen-cursor.node')
    : path.join(__dirname, '..', '..', 'native', 'kscreen-cursor-mac.node'));
} catch (err) {
  console.warn('[kscreen-cursor]', err.message);
}

function run(args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(helperPath(), args, { timeout }, (err, stdout) => resolve(err ? null : stdout));
  });
}

let probe = null;

module.exports = {
  name: 'mac',

  capture: {
    systemPicker: false,
    // Without the Screen Recording permission macOS lists no windows and captures only the
    // wallpaper: explain it instead of opening an empty picker. Resolves to true when allowed.
    async ensureAccess(parent) {
      if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
      // Asking for the sources is what puts kScreen in the system's list (and shows its prompt).
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
      const { response } = await dialog.showMessageBox(parent, {
        type: 'info',
        message: tr('O kScreen precisa de permissão para gravar a tela'),
        detail: tr('Ative o kScreen em Ajustes do Sistema → Privacidade e Segurança → Gravação de Tela. Se já ativou, reabra o app para valer.'),
        buttons: [tr('Abrir Ajustes'), tr('Reabrir o kScreen'), tr('Cancelar')],
        defaultId: 0,
        cancelId: 2
      });
      if (response === 0) shell.openExternal(SCREEN_SETTINGS);
      // macOS only applies the permission to a new process.
      if (response === 1) {
        app.relaunch();
        app.quit();
      }
      return false;
    }
  },

  // Microphone and camera also need the system's permission, asked once per app.
  async askMedia(types) {
    for (const type of types) {
      const kind = type === 'audio' ? 'microphone' : type === 'video' ? 'camera' : null;
      if (kind && !(await systemPreferences.askForMediaAccess(kind).catch(() => false))) return false;
    }
    return true;
  },

  audio: {
    supported() {
      probe ??= run(['--probe']).then(out => out !== null);
      return probe;
    },
    // Chromium's loopback would send the room's voices back to the room.
    fallbackLoopback: false,

    async listApps(selfPid) {
      try {
        return JSON.parse(await run(['--list', String(selfPid)]) || '[]');
      } catch {
        return [];
      }
    },

    start({ selfPid, exclude }) {
      const args = [String(selfPid), ...(exclude.length ? ['--exclude', exclude.join(',')] : [])];
      const child = spawn(helperPath(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', () => {});
      child.stdin.on('error', () => {});
      child.stderr.on('data', d => console.warn('[kscreen-audio]', String(d).trim()));
      return {
        stdout: child.stdout,
        stop() {
          child.stdin.end();
          setTimeout(() => { if (child.exitCode === null) child.kill(); }, 1000).unref();
        },
        onExit(cb) { child.on('exit', cb); }
      };
    }
  },

  game: null,

  // The menu bar. macOS only delivers Cmd+C/V/X/A/Q... through menu items, so the app can't go
  // without one. `site()` is the page's webContents: the "reload"/"zoom" roles would act on the
  // title bar's page instead.
  installMenu({ site }) {
    const zoom = (step) => () => {
      const wc = site();
      if (wc) wc.setZoomLevel(step ? Math.max(-3, Math.min(3, wc.getZoomLevel() + step)) : 0);
    };
    const role = (name, label, extra) => ({ role: name, label: tr(label), ...extra });
    const separator = { type: 'separator' };
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: 'kScreen',
        submenu: [
          role('about', 'Sobre o kScreen'), separator,
          role('hide', 'Ocultar o kScreen'), role('hideOthers', 'Ocultar Outros'), role('unhide', 'Mostrar Tudo'), separator,
          role('quit', 'Encerrar o kScreen')
        ]
      },
      {
        label: tr('Editar'),
        submenu: [
          role('undo', 'Desfazer'), role('redo', 'Refazer'), separator,
          role('cut', 'Recortar'), role('copy', 'Copiar'), role('paste', 'Colar'), role('selectAll', 'Selecionar Tudo')
        ]
      },
      {
        label: tr('Visualizar'),
        submenu: [
          { label: tr('Recarregar'), accelerator: 'Cmd+R', click: () => site()?.reload() }, separator,
          { label: tr('Tamanho Real'), accelerator: 'Cmd+0', click: zoom(0) },
          { label: tr('Aumentar Zoom'), accelerator: 'Cmd+Plus', click: zoom(0.5) },
          { label: tr('Aumentar Zoom'), accelerator: 'Cmd+=', visible: false, acceleratorWorksWhenHidden: true, click: zoom(0.5) },
          { label: tr('Diminuir Zoom'), accelerator: 'Cmd+-', click: zoom(-0.5) }, separator,
          role('togglefullscreen', 'Tela Cheia'),
          { label: tr('Ferramentas do Desenvolvedor'), accelerator: 'Alt+Cmd+I', click: () => site()?.toggleDevTools() }
        ]
      },
      {
        label: tr('Janela'),
        role: 'windowMenu',
        submenu: [role('minimize', 'Minimizar'), role('zoom', 'Zoom'), role('close', 'Fechar'), separator, role('front', 'Trazer Tudo para a Frente')]
      }
    ]));
  }
};
