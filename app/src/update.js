import { Notification, app, dialog, shell } from 'electron';

const REPO = 'minigold92/peek-viewer';
const DAY = 24 * 60 * 60 * 1000;
const STABLE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

// Only stable tags are candidates. Build metadata has no precedence; a final beats its own prerelease.
function newer(tag, current) {
  if (typeof tag !== 'string') return false;
  const next = STABLE.exec(tag);
  const [core, pre] = current.split('+')[0].split('-');
  const installed = STABLE.exec(core);
  if (!next || !installed) return false;
  for (let i = 1; i <= 3; i++) {
    if (next[i] !== installed[i]) return BigInt(next[i]) > BigInt(installed[i]);
  }
  return Boolean(pre);
}

const versionOf = (tag) => tag.replace(/^v/, '').split('+')[0];
// Never hand an API-supplied URL to the OS. Only a validated release tag enters this URL.
const openRelease = (tag) => shell.openExternal(`https://github.com/${REPO}/releases/tag/${encodeURIComponent(tag)}`)
  .catch((e) => console.warn('peek: opening release failed', e.message));

export function startUpdates(store, win, rebuildMenu) {
  const { settings } = store;
  const version = app.getVersion();
  const override = process.env.PEEK_UPDATE_URL;
  const enabled = Boolean(override || (app.isPackaged && !process.env.PEEK_HOME));
  let pending = null;
  let timer;
  let notification;

  function schedule(minDelay = 0) {
    clearTimeout(timer);
    if (!enabled || !settings.updateCheck) return;
    // Restarts and manual checks must not cause another automatic request that day.
    const age = Date.now() - (Number(settings.lastUpdateCheck) || 0);
    const remaining = age >= 0 && age < DAY ? DAY - age : 0;
    timer = setTimeout(() => check(false), Math.max(minDelay, remaining));
  }

  async function latest() {
    settings.lastUpdateCheck = Date.now();
    store.save();
    schedule();
    const response = await fetch(override || `https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { 'User-Agent': `peek/${version}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000), redirect: 'error', credentials: 'omit',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const release = await response.json();
    if (release.draft || release.prerelease) return;
    const tag = release.tag_name;
    if (typeof tag !== 'string' || !STABLE.test(tag)) throw new Error('invalid release tag');
    const available = newer(tag, version) ? tag : null;
    if (settings.updateTag !== available) {
      settings.updateTag = available;
      store.save();
      rebuildMenu();
    }
    return available;
  }

  async function check(manual) {
    if (!enabled || (!manual && !settings.updateCheck)) return;
    try {
      pending ??= latest().finally(() => { pending = null; });
      const tag = await pending;
      if (tag === undefined || win.isDestroyed() || (!manual && !settings.updateCheck)) return;
      if (!tag) {
        if (manual) await dialog.showMessageBox(win, { type: 'info', message: 'peek is up to date', detail: `v${version}` });
        return;
      }
      const next = versionOf(tag);
      if (settings.notifiedVersion !== next && Notification.isSupported()) {
        notification = new Notification({ title: `peek v${next}`, body: '새 버전이 있습니다. 클릭하면 다운로드 페이지가 열립니다.' });
        notification.on('click', () => openRelease(tag));
        notification.show();
        settings.notifiedVersion = next;
        store.save();
      }
      if (manual) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'info', message: `peek v${next} 버전이 있습니다`, buttons: ['다운로드 페이지 열기', '나중에'], cancelId: 1,
        });
        if (response === 0) await openRelease(tag);
      }
    } catch (e) {
      console.warn('peek: update check failed', e.message);
    }
  }

  schedule(10000);
  app.once('will-quit', () => clearTimeout(timer));
  return () => {
    const tag = settings.updateTag;
    return [
      ...(enabled && newer(tag, version) ? [{ label: `새 버전 v${versionOf(tag)} 받기…`, click: () => openRelease(tag) }] : []),
      { label: '업데이트 확인', enabled, click: () => check(true) },
      {
        label: '매일 업데이트 확인', type: 'checkbox', enabled, checked: settings.updateCheck,
        click: (m) => { settings.updateCheck = m.checked; store.save(); schedule(); },
      },
    ];
  };
}
