/**
 * MinimizeToTray Restore — background script
 * ---------------------------------------------
 * Restores the "minimize to tray" behavior that Thunderbird removed in
 * version 154. Relies on nsIMessengerWindowsIntegration, which only exists on
 * Windows — this add-on does nothing on Linux and macOS.
 */

const LOG_PREFIX = "MINIMIZETOTRAY-RESTORE:";

const DEFAULTS = {
  startMinimized: false,
  enableCloseToTray: false,
  showTooltip: true,
  countInboxOnly: false,
};

// Mail in these folders is not "unread mail" to be signalled. Their subfolders
// are skipped too. Archives also covers Gmail's "All Mail", which would count
// every message a second time.
const IGNORED_FOLDER_USES = new Set([
  "archives",
  "drafts",
  "junk",
  "outbox",
  "sent",
  "templates",
  "trash",
]);

// Windows keeps 127 characters of a tray tooltip, and Thunderbird puts its
// own name on the first line.
const MAX_TOOLTIP_LENGTH = 110;

async function sumFolderUnread(folder, inboxOnly) {
  const uses = folder.specialUse ?? [];
  if (
    !uses.includes("inbox") &&
    uses.some(use => IGNORED_FOLDER_USES.has(use))
  ) {
    return 0;
  }

  let unread = 0;
  // A saved search shows messages that are already counted where they live.
  if (!folder.isVirtual && (!inboxOnly || uses.includes("inbox"))) {
    try {
      const info = await browser.folders.getFolderInfo(folder.id);
      // Thunderbird reports -1 when it does not know the count.
      unread = Math.max(0, info.unreadMessageCount || 0);
    } catch (ex) {
      console.warn(
        LOG_PREFIX,
        `getFolderInfo() failed for folder "${folder.name}" — counting it as 0.`,
        ex
      );
    }
  }
  // Walk the subfolders even with inboxOnly: the inbox may be nested.
  const subSums = await Promise.all(
    (folder.subFolders ?? []).map(sub => sumFolderUnread(sub, inboxOnly))
  );
  return subSums.reduce((sum, n) => sum + n, unread);
}

/** Cut `text` to `length` UTF-16 units without splitting a surrogate pair. */
function truncate(text, length) {
  if (text.length <= length) {
    return text;
  }
  return text.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

/**
 * One line per account with unread messages, e.g. "work: 3\npersonal: 12".
 * Whole lines only: accounts that don't fit are summed up in a last "… +N".
 *
 * @param {{name: string, unread: number}[]} accounts
 * @returns {string}
 */
function formatTooltip(accounts) {
  const lines = [];
  let length = 0;
  let omitted = 0;
  // Room kept for the "… +N" line.
  const RESERVED = 12;

  accounts.forEach(({ name, unread }, index) => {
    const suffix = `: ${unread}`;
    const line =
      truncate(name, MAX_TOOLTIP_LENGTH - RESERVED - suffix.length) + suffix;
    const limit =
      MAX_TOOLTIP_LENGTH - (index < accounts.length - 1 ? RESERVED : 0);
    const next = length + line.length + (lines.length ? 1 : 0);
    if (!omitted && next <= limit) {
      lines.push(line);
      length = next;
    } else {
      omitted += unread;
    }
  });

  if (omitted) {
    lines.push(`… +${omitted}`);
  }
  return lines.join("\n");
}

async function buildUnreadSummary(inboxOnly) {
  const accounts = await browser.accounts.list(true);
  const perAccount = await Promise.all(
    accounts.map(async account => {
      // account.rootFolder is a virtual container, not a real folder.
      const sums = await Promise.all(
        (account.rootFolder.subFolders ?? []).map(folder =>
          sumFolderUnread(folder, inboxOnly)
        )
      );
      return { name: account.name, unread: sums.reduce((a, b) => a + b, 0) };
    })
  );

  const withUnread = perAccount.filter(account => account.unread > 0);
  return {
    total: withUnread.reduce((sum, account) => sum + account.unread, 0),
    tooltip: withUnread.length
      ? formatTooltip(withUnread)
      : browser.i18n.getMessage("trayNoUnread"),
  };
}

/** The last state successfully written natively, to skip identical pushes. */
let lastPushedState = null; // { total, tooltip }

async function pushTooltipNow({ force = false } = {}) {
  try {
    const { showTooltip, countInboxOnly } =
      await browser.storage.local.get(DEFAULTS);
    const summary = await buildUnreadSummary(countInboxOnly);
    // With the option off, still push our count (for the badge), with no text.
    const tooltip = showTooltip ? summary.tooltip : "";
    const { total } = summary;

    if (
      !force &&
      lastPushedState?.total === total &&
      lastPushedState.tooltip === tooltip
    ) {
      return;
    }

    // On failure nothing is recorded, so the next event retries.
    if (await browser.MinimizeToTray.updateTrayTooltip(total, tooltip)) {
      lastPushedState = { total, tooltip };
    } else {
      lastPushedState = null;
    }
  } catch (ex) {
    console.error(LOG_PREFIX, "Failed to refresh tray tooltip.", ex);
  }
}

// Folder events arrive in bursts, and each refresh walks every folder. Only one
// refresh runs at a time; events arriving meanwhile cause exactly one more.
// The delay is not restarted by new events, so a steady stream can't starve it.
const REFRESH_DELAY_MS = 250;
let refreshTimer = null;
let refreshRunning = false;
let refreshWanted = false;
let forceNextRefresh = false;

function scheduleRefresh() {
  refreshWanted = true;
  if (refreshTimer === null && !refreshRunning) {
    refreshTimer = setTimeout(runRefresh, REFRESH_DELAY_MS);
  }
}

async function runRefresh() {
  refreshTimer = null;
  refreshRunning = true;
  refreshWanted = false;
  const force = forceNextRefresh;
  forceNextRefresh = false;
  try {
    await pushTooltipNow({ force });
  } finally {
    refreshRunning = false;
    if (refreshWanted) {
      scheduleRefresh();
    }
  }
}

/** Run one startup step; a failure must not take the other features down. */
async function step(name, fn) {
  try {
    await fn();
  } catch (ex) {
    console.error(LOG_PREFIX, `Startup step "${name}" failed.`, ex);
  }
}

async function applyTraySettings() {
  const { startMinimized, enableCloseToTray } =
    await browser.storage.local.get(DEFAULTS);
  await browser.MinimizeToTray.syncTraySettings(
    startMinimized,
    enableCloseToTray
  );
}

async function initNativePrefs() {
  const stored = await browser.storage.local.get([
    "startMinimized",
    "enableCloseToTray",
  ]);
  const firstRun = Object.keys(stored).length === 0;
  const adopted = await browser.MinimizeToTray.initNativePrefs(firstRun);
  if (adopted) {
    await browser.storage.local.set(adopted);
  }
}

async function start() {
  // If saving the user's prefs fails, they must not be overwritten.
  let prefsSaved = false;
  const ready = (async () => {
    await step("save native prefs", async () => {
      await initNativePrefs();
      prefsSaved = true;
    });
    if (prefsSaved) {
      await step("sync settings", applyTraySettings);
    }
  })();

  // The options page only writes storage; everything is applied from here.
  browser.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local") {
      return;
    }
    if (changes.showTooltip) {
      forceNextRefresh = true;
      scheduleRefresh();
    }
    if (changes.countInboxOnly) {
      scheduleRefresh();
    }
    if (changes.startMinimized || changes.enableCloseToTray) {
      await ready;
      if (prefsSaved) {
        await step("sync settings", applyTraySettings);
      }
    }
  });

  await ready;
  await step("watch windows", () => browser.MinimizeToTray.watch());

  await step("tray tooltip", () => {
    for (const event of [
      browser.folders.onFolderInfoChanged,
      browser.folders.onDeleted,
      browser.folders.onMoved,
      browser.accounts.onCreated,
      browser.accounts.onDeleted,
      browser.accounts.onUpdated,
    ]) {
      event.addListener(scheduleRefresh);
    }
    scheduleRefresh();
  });

  await step("start minimized", async () => {
    const { startMinimized } = await browser.storage.local.get(DEFAULTS);
    if (startMinimized) {
      // Fallback for when native start-in-tray did not already hide it.
      await browser.MinimizeToTray.startMinimized();
    }
  });
}

const { os } = await browser.runtime.getPlatformInfo();

if (os !== "win") {
  console.info(
    LOG_PREFIX,
    `Not running on Windows (detected: ${os}). Nothing to do here.`
  );
} else if (!browser.MinimizeToTray) {
  console.error(
    LOG_PREFIX,
    "The MinimizeToTray experiment API is unavailable — the add-on is inactive."
  );
} else {
  await start();
}
