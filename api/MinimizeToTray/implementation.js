const { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs"
);
// `Services`, `Cc` and `Ci` are already available as globals in this
// privileged scope. Services.jsm / Services.sys.mjs was removed upstream —
// importing it manually throws and silently breaks the whole script.
// `setTimeout` is NOT a global here either (unlike in a WebExtension
// background page).

const CLOSE_TO_TRAY_PREF = "mail.closeToTray";
const START_IN_TRAY_PREF = "mail.closeToTray.startInTray";
const WINDOW_TYPE_MAIL_3PANE = "mail:3pane";
const LOG_PREFIX = "MINIMIZETOTRAY-RESTORE:";

// Pending timers, so onShutdown() can cancel them all.
const pendingTimers = new Set();

function later(fn, ms) {
  const id = setTimeout(() => {
    pendingTimers.delete(id);
    fn();
  }, ms);
  pendingTimers.add(id);
  return () => {
    clearTimeout(id);
    pendingTimers.delete(id);
  };
}

// --- Native tray icon ---------------------------------------------------
//
// nsIMessengerOSIntegration.updateUnreadCount() takes 2 parameters on
// Thunderbird 154-158 and 3 on 159+ (a new imgIContainer, which the Windows
// implementation ignores). One 3-argument call serves both: XPConnect only
// rejects calls with TOO FEW arguments and ignores extra ones, so no
// signature detection is needed.
//
// The red-dot icon comes from the native code itself (IDI_MAILBIFF), shown
// whenever the count passed here is greater than zero.

let osIntegrationService = null;

// nsIMessengerWindowsIntegration extends nsIMessengerOSIntegration, so this
// one object serves both hideWindow() and updateUnreadCount().
function getOsIntegration() {
  if (!osIntegrationService) {
    osIntegrationService = Cc[
      "@mozilla.org/messenger/osintegration;1"
    ].getService(Ci.nsIMessengerWindowsIntegration);
  }
  return osIntegrationService;
}

function pushUnreadCountToTray(unreadCount, tooltip) {
  getOsIntegration().updateUnreadCount(unreadCount, tooltip, null);
}

// --- Windows taskbar overlay badge sync --------------------------------
//
// Thunderbird also draws an unread badge on the *taskbar* icon, through
// mailnews/base/src/WinUnreadBadge.sys.mjs, fed by its own internal count.
// To keep it consistent with the tray, every push (and every re-assert after
// a native write) repaints the overlay through that same module.
//
// WinUnreadBadge is a plain JS object, so its signature is read from the
// function itself: 2 parameters (TB 154-158, draws its own badge) or 3
// (TB 159+, needs the image from SystemTrayBadgeManager).

const SHOW_BADGE_PREF = "mail.biff.show_badge";
const BADGE_PAINT_TIMEOUT_MS = 5000;

// The overlay state we last painted, so identical repaints are skipped.
let lastTaskbarBadge = null; // { unreadCount, tooltip }
// Paints run one at a time, in call order: painting is asynchronous, and two
// overlapping paints could otherwise finish out of order.
let badgeQueue = Promise.resolve();
// The paint waiting for its turn; a newer request replaces it.
let nextPaint = null; // { unreadCount, tooltip, force }

function importOrNull(url, name) {
  try {
    return ChromeUtils.importESModule(url)[name] ?? null;
  } catch (ex) {
    return null;
  }
}

async function paintTaskbarBadge(unreadCount, tooltip, force) {
  const showBadge = Services.prefs.getBoolPref(SHOW_BADGE_PREF, true);
  const count = showBadge ? unreadCount : 0;
  const text = count > 0 ? tooltip : "";

  if (
    !force &&
    lastTaskbarBadge?.unreadCount === count &&
    lastTaskbarBadge.tooltip === text
  ) {
    return;
  }

  const winUnreadBadge = importOrNull(
    "resource:///modules/WinUnreadBadge.sys.mjs",
    "WinUnreadBadge"
  );
  if (typeof winUnreadBadge?.updateUnreadCount !== "function") {
    return;
  }

  let image = null;
  if (count > 0 && winUnreadBadge.updateUnreadCount.length >= 3) {
    image = importOrNull(
      "resource:///modules/SystemTrayBadgeManager.sys.mjs",
      "SystemTrayBadgeManager"
    )?.getBadge(count);
    if (!image) {
      // Passing no image would CLEAR a badge the native code may have drawn
      // correctly, so leave the overlay untouched instead.
      return;
    }
  }

  // The native method waits on a window timer, which never fires if that
  // window closes meanwhile; the timeout keeps the queue from stalling.
  let cancelTimeout;
  try {
    await new Promise((resolve, reject) => {
      cancelTimeout = later(
        () => reject(new Error("Taskbar badge paint timed out.")),
        BADGE_PAINT_TIMEOUT_MS
      );
      winUnreadBadge.updateUnreadCount(count, text, image).then(resolve, reject);
    });
  } finally {
    cancelTimeout();
  }
  lastTaskbarBadge = { unreadCount: count, tooltip: text };
}

/**
 * Queue a repaint of the taskbar overlay badge. Honors the native
 * mail.biff.show_badge pref.
 *
 * @param {number} unreadCount
 * @param {string} tooltip
 * @param {boolean} [force] - Repaint even if our own state didn't change,
 *   because a native write may have clobbered the overlay in between.
 */
function pushBadgeToTaskbar(unreadCount, tooltip, force = false) {
  const alreadyQueued = nextPaint !== null;
  nextPaint = { unreadCount, tooltip, force: force || !!nextPaint?.force };
  if (!alreadyQueued) {
    badgeQueue = badgeQueue
      .then(() => {
        const paint = nextPaint;
        nextPaint = null;
        return paintTaskbarBadge(paint.unreadCount, paint.tooltip, paint.force);
      })
      .catch(ex =>
        console.error(LOG_PREFIX, "Failed to update the taskbar badge.", ex)
      );
  }
  return badgeQueue;
}

// --- Message pane layout workaround -----------------------------------
//
// Thunderbird has a bug (reproducible even with 100% native settings) where
// the split between the thread pane and the message pane gets reset when the
// window is hidden to tray around startup.
//
// In the classic and wide layouts the splitter pins the thread pane with an
// inline height. We snapshot that height while the window is in a trustworthy
// state, and re-apply it once per window and session, after the window is
// visible and its layout has settled. In the vertical layout the splitter
// works on widths, and this workaround stays out of the way.
//
// Thunderbird writes the XUL store only when the user actually drags the
// splitter. The snapshot records the stored value, so a snapshot that is
// older than the user's last drag (e.g. after a crash) is never re-applied.
const THREAD_PANE_ID = "threadPane";
const PANE_SNAPSHOT_PREF = "extensions.minimizetotray-restore.paneSnapshot";
const PANE_LAYOUT_PREF = "mail.pane_config.dynamic";
const VERTICAL_LAYOUT = 2;
const MESSENGER_URL = "chrome://messenger/content/messenger.xhtml";
const PANE_POLL_MS = 500;
const PANE_MAX_POLLS = 40;

// Windows whose pane has been checked this session / is being polled.
const checkedPanes = new WeakSet();
const pollingPanes = new WeakSet();

function getThreadPaneElement(win) {
  try {
    return win?.gTabmail?.currentAbout3Pane?.document?.getElementById(
      THREAD_PANE_ID
    ) ?? null;
  } catch (ex) {
    return null;
  }
}

function currentLayout() {
  return Services.prefs.getIntPref(PANE_LAYOUT_PREF, 0);
}

function storedPaneHeight() {
  return String(
    Services.xulStore.getValue(MESSENGER_URL, "messagepaneboxwrapper", "height")
  );
}

/**
 * @returns {?{height: string, layout: ?number, stored: ?string}} The saved
 *   snapshot, only if it still applies to the current layout and no later
 *   splitter drag has superseded it.
 */
function readPaneSnapshot() {
  const raw = Services.prefs.getStringPref(PANE_SNAPSHOT_PREF, "");
  const layout = currentLayout();
  if (!raw || layout === VERTICAL_LAYOUT) {
    return null;
  }
  if (!raw.startsWith("{")) {
    return { height: raw }; // Plain "162px" written by 1.3.x.
  }
  try {
    const snapshot = JSON.parse(raw);
    return snapshot.layout === layout && snapshot.stored === storedPaneHeight()
      ? snapshot
      : null;
  } catch (ex) {
    return null;
  }
}

function captureMessagePaneState(win) {
  try {
    // Until a window has been checked against the snapshot, its height may be
    // the corrupted one, and must not overwrite the good value.
    if (!checkedPanes.has(win) && readPaneSnapshot()) {
      return;
    }
    const layout = currentLayout();
    const height = getThreadPaneElement(win)?.style.height;
    if (!height || layout === VERTICAL_LAYOUT) {
      return;
    }
    Services.prefs.setStringPref(
      PANE_SNAPSHOT_PREF,
      JSON.stringify({ height, layout, stored: storedPaneHeight() })
    );
  } catch (ex) {
    console.error(LOG_PREFIX, "Failed to capture thread pane height.", ex);
  }
}

/**
 * Wait until `win` is visible and its thread pane height has stopped changing,
 * then restore the snapshot if it differs. The about:3pane document loads
 * well after the window itself, hence the polling. A window that is hidden or
 * minimized is left alone; it is polled again when it comes back.
 *
 * @param {Window} win
 */
function schedulePaneRestore(win) {
  if (checkedPanes.has(win) || pollingPanes.has(win)) {
    return;
  }
  pollingPanes.add(win);

  let previous = null;
  let polls = 0;
  const poll = () => {
    try {
      if (
        win.closed ||
        win.windowState === win.STATE_MINIMIZED ||
        isAlreadyHiddenToTray(win)
      ) {
        pollingPanes.delete(win);
        return;
      }
      const el = getThreadPaneElement(win);
      const height = el?.style.height;
      if (height && height === previous) {
        const snapshot = readPaneSnapshot();
        if (snapshot && snapshot.height !== height) {
          console.debug(LOG_PREFIX, "Restoring thread pane height:",
            height, "->", snapshot.height);
          el.style.setProperty("height", snapshot.height, "important");
        }
        checkedPanes.add(win);
        pollingPanes.delete(win);
        return;
      }
      previous = height;
      if (++polls < PANE_MAX_POLLS) {
        later(poll, PANE_POLL_MS);
      } else {
        pollingPanes.delete(win);
      }
    } catch (ex) {
      pollingPanes.delete(win);
      console.error(LOG_PREFIX, "Failed to restore thread pane height.", ex);
    }
  };
  later(poll, PANE_POLL_MS);
}

/**
 * The last unread state pushed by the WebExtension side through
 * updateTrayTooltip(), re-applied after hiding and after native writes.
 */
let cachedTooltip = null;

/**
 * Thunderbird's MailNotificationManager writes its own count and generic
 * tooltip to the same tray icon (and to the taskbar overlay), asynchronously
 * and with no fixed duration, several times in a row at startup. So instead of
 * guessing a delay, we wrap its _updateUnreadCount() method and re-apply our
 * state right after each of its writes.
 */
let mailNotificationManagerRef = null;
let patchedUpdateUnreadCount = null;
let hookActive = false;

async function reassertUnreadState() {
  if (!cachedTooltip) {
    return;
  }
  try {
    pushUnreadCountToTray(cachedTooltip.unreadCount, cachedTooltip.tooltip);
  } catch (ex) {
    console.error(LOG_PREFIX, "Failed to reapply tray state.", ex);
  }
  await pushBadgeToTaskbar(
    cachedTooltip.unreadCount,
    cachedTooltip.tooltip,
    true
  );
}

function installMailNotificationHook() {
  if (hookActive) {
    return;
  }
  try {
    const { MailNotificationManager } = ChromeUtils.importESModule(
      "resource:///modules/MailNotificationManager.sys.mjs"
    );
    // Guard against future Thunderbird refactors: if the method we patch is
    // ever renamed or made private, say so and skip the hook.
    const original = MailNotificationManager._updateUnreadCount;
    if (typeof original !== "function") {
      console.error(
        LOG_PREFIX,
        "MailNotificationManager._updateUnreadCount() not found — internal API changed in this Thunderbird version; skipping the tooltip-reapply hook."
      );
      return;
    }
    const patched = async function (...args) {
      try {
        return await original.apply(this, args);
      } finally {
        // Inert after uninstall, in case someone wrapped on top of us.
        if (hookActive && patchedUpdateUnreadCount === patched) {
          await reassertUnreadState();
        }
      }
    };
    MailNotificationManager._updateUnreadCount = patched;
    mailNotificationManagerRef = MailNotificationManager;
    patchedUpdateUnreadCount = patched;
    hookActive = true;
  } catch (ex) {
    console.error(
      LOG_PREFIX,
      "Failed to hook MailNotificationManager — falling back to no reapply on its writes.",
      ex
    );
  }
}

/**
 * Remove our patch and let Thunderbird repaint its own unread state.
 */
function uninstallMailNotificationHook() {
  if (!hookActive) {
    return;
  }
  hookActive = false;
  const manager = mailNotificationManagerRef;
  // Only delete the property if it is still ours. Deleting (instead of
  // reassigning the original) leaves no own property on the singleton.
  if (manager._updateUnreadCount === patchedUpdateUnreadCount) {
    delete manager._updateUnreadCount;
  }
  mailNotificationManagerRef = null;
  patchedUpdateUnreadCount = null;
  try {
    Promise.resolve(manager._updateUnreadCount()).catch(() => {});
  } catch (ex) {
    console.debug(LOG_PREFIX, "Native unread refresh not possible.", ex);
  }
}

/**
 * Current tray settings, as last pushed by syncTraySettings(). The source of
 * truth is the WebExtension's browser.storage; this is a cache for the
 * shutdown handler.
 */
let traySettings = { startMinimized: false, enableCloseToTray: false };
let shutdownObserver = null;

/**
 * Register an observer that runs right before Thunderbird quits.
 *
 * It captures the thread pane height of the most recent window. Then, if the
 * user wants "start minimized" without native Close to Tray during normal
 * use, it turns mail.closeToTray on (and startInTray too, which is normally
 * already on at that point), so Thunderbird's own start-in-tray (which reads
 * the prefs very early at the next boot) hides the window with no flash.
 * syncTraySettings() turns it off again in that next session. This is the one
 * moment when Thunderbird's value differs from the add-on's option, and the
 * add-on recognizes it when it starts (see reconcile() in background.js).
 */
function registerShutdownHandler() {
  if (shutdownObserver) {
    return;
  }
  shutdownObserver = {
    observe() {
      const win = Services.wm.getMostRecentWindow(WINDOW_TYPE_MAIL_3PANE);
      if (win) {
        captureMessagePaneState(win);
      }
      if (traySettings.startMinimized && !traySettings.enableCloseToTray) {
        // Not reported as a change by the user, like any write of ours.
        writeNativePrefs({ closeToTray: true, startInTray: true });
      }
    },
  };
  Services.obs.addObserver(shutdownObserver, "quit-application-granted");
}

// --- Link with Thunderbird's own settings -----------------------------
//
// mail.closeToTray and mail.closeToTray.startInTray are the settings behind
// "Close to Tray" and "Start in tray" in Thunderbird's own settings page. They
// and the add-on's two options are the same thing: a change made in either
// place is carried over to the other, so nothing needs saving or restoring
// when the add-on is disabled or removed.
//
// Two things keep this from looping. The add-on's own writes, including the
// one made at quit time for "start minimized" (see registerShutdownHandler),
// go through writeNativePrefs and are not reported. The observer is also only
// set up after the first write, so what happens at startup is not mistaken for
// a choice of the user.
const NATIVE_PREFS = [CLOSE_TO_TRAY_PREF, START_IN_TRAY_PREF];
// Kept by 1.4.0, which restored the user's values when disabled.
const LEGACY_PREFS = [
  "extensions.minimizetotray-restore.nativePrefsBackup",
  "extensions.minimizetotray-restore.nativePrefsRestored",
];

function readNativePrefs() {
  return {
    closeToTray: Services.prefs.getBoolPref(CLOSE_TO_TRAY_PREF, false),
    startInTray: Services.prefs.getBoolPref(START_IN_TRAY_PREF, false),
  };
}

/** Functions to call when the user changes the native prefs. */
const nativePrefListeners = new Set();
let nativePrefObserver = null;
// True while this add-on writes the prefs itself.
let writingNativePrefs = false;

/** Write the native prefs, leaving alone any that already have that value. */
function writeNativePrefs({ closeToTray, startInTray }) {
  writingNativePrefs = true;
  try {
    for (const [pref, value] of [
      [CLOSE_TO_TRAY_PREF, closeToTray],
      [START_IN_TRAY_PREF, startInTray],
    ]) {
      if (Services.prefs.getBoolPref(pref, false) !== value) {
        Services.prefs.setBoolPref(pref, value);
      }
    }
  } finally {
    writingNativePrefs = false;
  }
}

function registerNativePrefObserver() {
  if (nativePrefObserver) {
    return;
  }
  nativePrefObserver = {
    // Called synchronously by the pref service, also for our own writes.
    observe() {
      if (writingNativePrefs) {
        return;
      }
      const { closeToTray, startInTray } = readNativePrefs();
      nativePrefListeners.forEach(notify => notify(closeToTray, startInTray));
    },
  };
  NATIVE_PREFS.forEach(pref =>
    Services.prefs.addObserver(pref, nativePrefObserver)
  );
}

function unregisterNativePrefObserver() {
  if (nativePrefObserver) {
    NATIVE_PREFS.forEach(pref =>
      Services.prefs.removeObserver(pref, nativePrefObserver)
    );
    nativePrefObserver = null;
  }
  nativePrefListeners.clear();
}

/**
 * Hide a mail:3pane window to the Windows system tray.
 *
 * This relies on nsIMessengerWindowsIntegration, the same native service
 * Thunderbird's own "Close to Tray" feature uses internally. Its hideWindow()
 * method expects an nsIBaseWindow — not the DOM/chrome window itself — so the
 * window must be converted via its docShell tree owner first.
 *
 * @param {Window} win - The chrome window to hide.
 */
function hideWindowToTray(win) {
  captureMessagePaneState(win);
  try {
    const baseWindow = win.docShell.treeOwner.QueryInterface(Ci.nsIBaseWindow);
    getOsIntegration().hideWindow(baseWindow);
    console.debug(LOG_PREFIX, "Window hidden to tray.");

    // Make sure a newly created tray icon carries our state.
    if (cachedTooltip) {
      pushUnreadCountToTray(cachedTooltip.unreadCount, cachedTooltip.tooltip);
    }
  } catch (ex) {
    console.error(LOG_PREFIX, "Failed to hide window to tray.", ex);
  }
}

/**
 * Per-window listeners attached by watchWindow(), keyed by window, so they
 * can be removed again on add-on shutdown (disable/update) — a disabled
 * add-on must not keep zombie listeners hiding windows to the tray, and an
 * update must not leave duplicate observers behind. WeakMap, so windows
 * that close are still garbage-collected normally.
 */
const watchedWindows = new WeakMap();

/**
 * Attach "sizemodechange" and "close" listeners to `win`, hiding it to the
 * tray whenever it gets minimized. Safe to call more than once per window.
 *
 * @param {Window} win
 */
function watchWindow(win) {
  if (watchedWindows.has(win)) {
    return;
  }

  const handlers = {
    onSizeModeChange: () => {
      if (win.windowState !== win.STATE_MINIMIZED) {
        schedulePaneRestore(win);
      } else if (!isAlreadyHiddenToTray(win)) {
        hideWindowToTray(win);
      }
    },
    // Fires whether the window really closes or native Close to Tray keeps it.
    onClose: () => {
      captureMessagePaneState(win);
    },
  };

  watchedWindows.set(win, handlers);
  win.addEventListener("sizemodechange", handlers.onSizeModeChange);
  win.addEventListener("close", handlers.onClose);
  schedulePaneRestore(win);
}

function isMail3Pane(win) {
  return (
    win.document?.documentElement?.getAttribute("windowtype") ===
    WINDOW_TYPE_MAIL_3PANE
  );
}

/**
 * Remove the listeners attached by watchWindow() from every still-open
 * watched window. Windows that were closed already are gone from the
 * window manager (and their WeakMap entry with them).
 */
function unwatchAllWindows() {
  for (const win of Services.wm.getEnumerator(WINDOW_TYPE_MAIL_3PANE)) {
    const handlers = watchedWindows.get(win);
    if (handlers) {
      win.removeEventListener("sizemodechange", handlers.onSizeModeChange);
      win.removeEventListener("close", handlers.onClose);
      watchedWindows.delete(win);
    }
  }
}

// Sent by the native code when windows come back from the tray; renamed in
// Thunderbird 159.
const TRAY_RESTORE_TOPICS = ["refresh-badge-tray", "windows-refresh-badge-tray"];

/** Observers added by watchAllWindows(), removed again by onShutdown(). */
let newWindowObserver = null;
let trayRestoreObserver = null;
// Set by onShutdown(), for "load" listeners still waiting to run.
let disposed = false;

/**
 * Start watching every currently open mail:3pane window, and any that open
 * afterwards, for minimize events.
 */
function watchAllWindows() {
  if (newWindowObserver) {
    return;
  }
  disposed = false;
  for (const win of Services.wm.getEnumerator(WINDOW_TYPE_MAIL_3PANE)) {
    watchWindow(win);
  }

  newWindowObserver = {
    observe(win) {
      // At "domwindowopened" the window still holds about:blank, so its type
      // is only known once it has loaded.
      win.addEventListener(
        "load",
        () => {
          if (!disposed && isMail3Pane(win)) {
            watchWindow(win);
          }
        },
        { once: true }
      );
    },
  };
  Services.obs.addObserver(newWindowObserver, "domwindowopened");

  trayRestoreObserver = {
    observe() {
      for (const win of Services.wm.getEnumerator(WINDOW_TYPE_MAIL_3PANE)) {
        schedulePaneRestore(win);
      }
    },
  };
  for (const topic of TRAY_RESTORE_TOPICS) {
    Services.obs.addObserver(trayRestoreObserver, topic);
  }
}

/**
 * Whether `win` has already been hidden to the tray (e.g. by Thunderbird's
 * own native start-in-tray, which may have already run before this add-on
 * got a chance to do anything).
 *
 * @param {Window} win
 * @returns {boolean}
 */
function isAlreadyHiddenToTray(win) {
  try {
    const baseWindow = win.docShell.treeOwner.QueryInterface(Ci.nsIBaseWindow);
    return baseWindow.visibility === false;
  } catch (ex) {
    return false;
  }
}

/**
 * Hide `win` to the tray as part of startup, avoiding any visible flash.
 *
 * If the window has already finished loading (e.g. the background script
 * started after Thunderbird had already finished opening it), there's
 * nothing earlier left to hook into — hide it immediately, unless it has
 * already been hidden (most likely by Thunderbird's own native start-in-tray,
 * once the prefs from syncTraySettings() have taken effect on a prior
 * shutdown). Calling hideWindow() a second, redundant time on the same
 * window has been observed to disrupt persisted pane-layout state (e.g. the
 * message pane splitter position not being saved correctly), so this check
 * matters, not just for tidiness.
 *
 * Otherwise, hide it on "MozBeforeInitialXULLayout" — the same internal
 * event Thunderbird's own "start in tray" (mail.closeToTray.startInTray)
 * hooks into (see messenger.xhtml) — which fires before the window's
 * initial layout is painted. Hiding at that point means the window is
 * never actually shown on screen. A "load" listener is kept as a safety
 * net in case that event doesn't fire for some reason.
 *
 * @param {Window} win
 */
function hideOnStartup(win) {
  let done = false;
  const hideOnce = () => {
    if (done || disposed || !isMail3Pane(win)) {
      return;
    }
    done = true;
    // Native start-in-tray may have got there first, and a second hideWindow()
    // call disrupts the persisted pane layout.
    if (!isAlreadyHiddenToTray(win)) {
      hideWindowToTray(win);
    }
  };

  if (win.document.readyState === "complete" && isMail3Pane(win)) {
    hideOnce();
    return;
  }
  win.addEventListener("MozBeforeInitialXULLayout", hideOnce, { once: true });
  win.addEventListener("load", hideOnce, { once: true }); // safety net
}

/** The "domwindowopened" observer from watchStartup(), removed once the main
 * window shows up, or by onShutdown(). */
let startupWindowObserver = null;

function removeStartupObserver() {
  if (startupWindowObserver) {
    Services.obs.removeObserver(startupWindowObserver, "domwindowopened");
    startupWindowObserver = null;
  }
}

/**
 * Hide the main window to the tray at startup: the mail:3pane windows already
 * open, or else the first one to open.
 */
function watchStartup() {
  const alreadyOpen = [...Services.wm.getEnumerator(WINDOW_TYPE_MAIL_3PANE)];
  if (alreadyOpen.length) {
    alreadyOpen.forEach(hideOnStartup);
    return;
  }
  if (startupWindowObserver) {
    return;
  }

  startupWindowObserver = {
    observe(win) {
      // The window type is not known yet (see watchAllWindows).
      const onReady = () => {
        if (startupWindowObserver && isMail3Pane(win)) {
          removeStartupObserver();
          hideOnStartup(win);
        }
      };
      win.addEventListener("MozBeforeInitialXULLayout", onReady, { once: true });
      win.addEventListener("load", onReady, { once: true });
    },
  };
  Services.obs.addObserver(startupWindowObserver, "domwindowopened");
}

var MinimizeToTray = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    const { extension } = this;
    return {
      MinimizeToTray: {
        onNativePrefChanged: new ExtensionCommon.EventManager({
          context,
          name: "MinimizeToTray.onNativePrefChanged",
          register(fire) {
            const notify = (closeToTray, startInTray) =>
              Promise.resolve(fire.async(closeToTray, startInTray)).catch(ex =>
                console.error(LOG_PREFIX, "Failed to report a pref change.", ex)
              );
            nativePrefListeners.add(notify);
            return () => nativePrefListeners.delete(notify);
          },
        }).api(),
        async getNativePrefs() {
          LEGACY_PREFS.forEach(pref => Services.prefs.clearUserPref(pref));
          return readNativePrefs();
        },
        async watch() {
          watchAllWindows();
        },
        async startMinimized() {
          // Only when Thunderbird itself is starting: installing, enabling or
          // updating the add-on must not make the window vanish.
          if (extension.startupReason === "APP_STARTUP") {
            watchStartup();
          }
        },
        async syncTraySettings(startMinimized, enableCloseToTray) {
          traySettings = { startMinimized, enableCloseToTray };
          registerShutdownHandler();
          installMailNotificationHook();

          // Off while running unless explicitly wanted, so that the close (X)
          // button behaves normally (see registerShutdownHandler).
          writeNativePrefs({
            closeToTray: enableCloseToTray,
            startInTray: startMinimized,
          });
          registerNativePrefObserver();
        },
        async updateTrayTooltip(unreadCount, tooltip) {
          const count = Math.max(0, unreadCount);
          cachedTooltip = { unreadCount: count, tooltip };
          let ok = true;
          try {
            pushUnreadCountToTray(count, tooltip);
          } catch (ex) {
            ok = false;
            console.error(LOG_PREFIX, "Failed to update tray tooltip.", ex);
          }
          // Not awaited: it handles its own errors.
          pushBadgeToTaskbar(count, tooltip);
          return ok;
        },
      },
    };
  }

  /**
   * Called when Thunderbird quits (isAppShutdown), or when the add-on is
   * disabled, updated or uninstalled. In the latter cases, remove everything
   * this script registered. The native prefs are left as they are: they are
   * the user's own settings, kept equal to the add-on's options.
   */
  onShutdown(isAppShutdown) {
    if (isAppShutdown) {
      return;
    }
    disposed = true;
    unregisterNativePrefObserver();
    if (shutdownObserver) {
      Services.obs.removeObserver(shutdownObserver, "quit-application-granted");
      shutdownObserver = null;
    }
    if (newWindowObserver) {
      Services.obs.removeObserver(newWindowObserver, "domwindowopened");
      newWindowObserver = null;
    }
    if (trayRestoreObserver) {
      for (const topic of TRAY_RESTORE_TOPICS) {
        Services.obs.removeObserver(trayRestoreObserver, topic);
      }
      trayRestoreObserver = null;
    }
    removeStartupObserver();
    uninstallMailNotificationHook();
    unwatchAllWindows();
    pendingTimers.forEach(clearTimeout);
    pendingTimers.clear();
    // So that an updated version of this script is not served from cache.
    Services.obs.notifyObservers(null, "startupcache-invalidate");
  }
};
