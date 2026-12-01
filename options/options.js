/**
 * Options page of MinimizeToTray Restore. It only reads and writes
 * storage.local; the background script reacts to the changes.
 */

/**
 * Manifest.json fields get __MSG_key__ substituted automatically, but plain
 * HTML content does not — replace any __MSG_key__ placeholder found in text
 * nodes (and the document title) with the matching localized string.
 */
function localizePage() {
  const localize = text =>
    text.replace(/__MSG_(\w+)__/g, (_, key) => browser.i18n.getMessage(key));

  document.documentElement.lang = browser.i18n.getUILanguage();
  // Right-to-left for Arabic and Urdu.
  document.documentElement.dir = browser.i18n.getMessage("@@bidi_dir");
  document.title = localize(document.title);

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue.includes("__MSG_")) {
      node.nodeValue = localize(node.nodeValue);
    }
  }
}

localizePage();

const DEFAULTS = {
  startMinimized: false,
  enableCloseToTray: false,
  showTooltip: true,
  countInboxOnly: false,
};

const checkboxes = Object.keys(DEFAULTS).map(key =>
  document.getElementById(key)
);

for (const checkbox of checkboxes) {
  checkbox.addEventListener("change", () => {
    browser.storage.local
      .set({ [checkbox.id]: checkbox.checked })
      .catch(console.error);
  });
}

async function showSettings() {
  const settings = await browser.storage.local.get(DEFAULTS);
  for (const checkbox of checkboxes) {
    checkbox.checked = settings[checkbox.id];
  }
}

// The background may fill in settings while this page is open (first run).
browser.storage.onChanged.addListener(showSettings);
await showSettings();

const { os } = await browser.runtime.getPlatformInfo();
if (os !== "win") {
  document.getElementById("windowsOnly").hidden = false;
  for (const checkbox of checkboxes) {
    checkbox.disabled = true;
  }
}
