// ---- Install hint (phones) ----------------------------------------------------------------------
// A site cannot install itself, but on a phone the installed app gets the whole screen (no browser
// bars), which suits the emulator, so the page recommends it once in a while:
// - Android (Chrome, Edge, Samsung Internet): the browser's beforeinstallprompt event is kept and an
//   Install button replays it, which opens the browser's own install dialog.
// - iOS (no install API): a hint says where Add to Home Screen is (the Share menu).
// Never shown when already running installed, nor on desktop; a dismissal is remembered for a week.

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const DISMISS_KEY = 'picocalc.installDismissed';
const DISMISS_MS = 7 * 24 * 3600 * 1000;
/** Let the board boot before anything appears over it. */
const SHOW_DELAY_MS = 4000;

const SHARE_ICON =
  '<svg class="install-share" viewBox="0 0 24 24" aria-label="Share" role="img"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 11H6v10h12V11h-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';

const installed = () =>
  matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches ||
  (navigator as unknown as { standalone?: boolean }).standalone === true;

const isPhone = () => matchMedia('(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-height: 520px)').matches;

const isIos = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);

function dismissedRecently(): boolean {
  const at = Number(localStorage.getItem(DISMISS_KEY) ?? 0);
  return Date.now() - at < DISMISS_MS;
}

let banner: HTMLDivElement | null = null;

function hide(remember: boolean) {
  if (remember) localStorage.setItem(DISMISS_KEY, String(Date.now()));
  banner?.remove();
  banner = null;
}

function show(html: string, action?: { label: string; run: () => void }) {
  if (banner || installed() || dismissedRecently()) return;
  banner = document.createElement('div');
  banner.className = 'install-hint';
  banner.setAttribute('role', 'dialog');
  banner.setAttribute('aria-label', 'Install the app');
  const text = document.createElement('p');
  text.innerHTML = html;
  banner.append(text);
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'install-go';
    btn.textContent = action.label;
    btn.addEventListener('click', action.run);
    banner.append(btn);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'install-close';
  close.setAttribute('aria-label', 'Not now');
  close.textContent = '✕';
  close.addEventListener('click', () => hide(true));
  banner.append(close);
  document.body.append(banner);
}

export function setupInstallHint() {
  if (installed()) return;
  let deferred: InstallPromptEvent | null = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    // On desktop leave the browser's own install affordance alone.
    if (!isPhone()) return;
    e.preventDefault();
    deferred = e as InstallPromptEvent;
    setTimeout(() => {
      if (!deferred) return;
      show('<b>Install PicoCalc</b> for full screen, no browser bars, and offline use.', {
        label: 'Install',
        run: async () => {
          const ev = deferred;
          deferred = null;
          if (!ev) return hide(false);
          await ev.prompt();
          const { outcome } = await ev.userChoice;
          hide(outcome === 'dismissed');
        },
      });
    }, SHOW_DELAY_MS);
  });

  window.addEventListener('appinstalled', () => {
    deferred = null;
    hide(false);
  });

  if (isIos() && isPhone()) {
    setTimeout(
      () =>
        show(
          `<b>Install PicoCalc:</b> tap ${SHARE_ICON} <b>Share</b>, then <b>Add to Home Screen</b> for full screen, no browser bars, and offline use.`,
        ),
      SHOW_DELAY_MS,
    );
  }
}
