// Run with: node --test tests/run.mjs
// Loads the add-on scripts in a sandbox with stand-ins for the Thunderbird
// APIs they use. No dependencies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));
const drain = async () => {
  for (let i = 0; i < 30; i++) {
    await settle();
  }
};

/** Manual timers: run() fires whatever is currently scheduled. */
function timers() {
  const queue = new Map();
  let next = 1;
  return {
    setTimeout: fn => (queue.set(next, fn), next++),
    clearTimeout: id => queue.delete(id),
    size: () => queue.size,
    async run(rounds = 1) {
      for (let i = 0; i < rounds; i++) {
        const due = [...queue];
        queue.clear();
        due.forEach(([, fn]) => fn());
        await drain();
      }
    },
  };
}

// --- background.js ------------------------------------------------------

const folder = (id, unread, extra = {}) => ({ id, name: id, unread, ...extra });

async function background({ accounts = [], stored = {}, os = "win", adopted = null, pushOk = () => true, initFails = false } = {}) {
  const clock = timers();
  const calls = [];
  const events = {};
  const event = name => ({ addListener: fn => (events[name] ??= []).push(fn) });
  const all = new Map();
  const index = f => (all.set(f.id, f), f.subFolders?.forEach(index));
  accounts.forEach(a => a.folders.forEach(index));
  const log = name => async (...args) => void calls.push([name, ...args]);
  const browser = {
    runtime: { getPlatformInfo: async () => ({ os }) },
    i18n: { getMessage: key => key },
    storage: {
      local: {
        async get(query) {
          if (Array.isArray(query)) {
            return Object.fromEntries(query.filter(k => k in stored).map(k => [k, stored[k]]));
          }
          return { ...query, ...stored };
        },
        set: async values => void Object.assign(stored, values),
      },
      onChanged: event("storage"),
    },
    accounts: {
      list: async () => accounts.map(a => ({ name: a.name, rootFolder: { subFolders: a.folders } })),
      onCreated: event("a1"), onDeleted: event("a2"), onUpdated: event("a3"),
    },
    folders: {
      getFolderInfo: async id => ({ unreadMessageCount: all.get(id).unread }),
      onFolderInfoChanged: event("info"), onDeleted: event("f1"), onMoved: event("f2"),
    },
    MinimizeToTray: {
      initNativePrefs: async firstRun => {
        calls.push(["init", firstRun]);
        if (initFails) throw new Error("boom");
        return adopted;
      },
      syncTraySettings: log("sync"),
      watch: log("watch"),
      startMinimized: log("startMinimized"),
      updateTrayTooltip: async (n, tip) => (calls.push(["push", n, tip]), pushOk()),
    },
  };
  const quiet = { info() {}, debug() {}, warn() {}, error() {} };
  const context = vm.createContext({ browser, console: quiet, ...clock });
  await vm.runInContext(`(async () => {${read("background.js")}\n})()`, context);
  await clock.run();
  const pushes = () => calls.filter(c => c[0] === "push");
  return { calls, pushes, events, clock, context, stored };
}

test("counts only real unread mail", async () => {
  const bg = await background({
    accounts: [{
      name: "work",
      folders: [
        folder("inbox", 3, { specialUse: ["inbox"], subFolders: [folder("sub", 2)] }),
        folder("unknown", -1),
        folder("search", 50, { isVirtual: true }),
        folder("trash", 7, { specialUse: ["trash"], subFolders: [folder("old", 9)] }),
        folder("junk", 4, { specialUse: ["junk"] }),
        folder("all", 100, { specialUse: ["archives"] }),
      ],
    }],
  });
  assert.deepEqual(bg.pushes(), [["push", 5, "work: 5"]]);
});

test("inbox only: ignores other folders and applies at once", async () => {
  const accounts = [{
    name: "a",
    folders: [
      folder("inbox", 3, { specialUse: ["inbox"], subFolders: [folder("sub", 2)] }),
      folder("parent", 4, { subFolders: [folder("nested", 6, { specialUse: ["inbox"] })] }),
      folder("trash", 7, { specialUse: ["trash"] }),
    ],
  }];
  const bg = await background({ accounts, stored: { countInboxOnly: true } });
  assert.deepEqual(bg.pushes().at(-1), ["push", 9, "a: 9"]);
  bg.stored.countInboxOnly = false;
  await bg.events.storage[0]({ countInboxOnly: {} }, "local");
  await bg.clock.run();
  assert.deepEqual(bg.pushes().at(-1), ["push", 15, "a: 15"]);
});

test("a burst of events causes one extra walk, and no identical push", async () => {
  const bg = await background({ accounts: [{ name: "a", folders: [folder("x", 1)] }] });
  let walks = 0;
  const list = bg.context.browser.accounts.list;
  bg.context.browser.accounts.list = () => (walks++, list());
  for (let i = 0; i < 100; i++) {
    bg.events.info[0]();
  }
  await bg.clock.run(3);
  assert.equal(walks, 1);
  assert.equal(bg.pushes().length, 1);
});

test("a failed native write is retried", async () => {
  let ok = false;
  const bg = await background({ pushOk: () => ok });
  ok = true;
  bg.events.info[0]();
  await bg.clock.run();
  bg.events.info[0]();
  await bg.clock.run();
  assert.equal(bg.pushes().length, 2);
});

test("long tooltips keep whole lines and sum up the rest", async () => {
  const accounts = Array.from({ length: 12 }, (_, i) => ({
    name: `someone-${i}@example.com`,
    folders: [folder(`f${i}`, 2)],
  }));
  const bg = await background({ accounts });
  const [, total, tooltip] = bg.pushes()[0];
  assert.equal(total, 24);
  assert.ok(tooltip.length <= 110, `${tooltip.length}`);
  const lines = tooltip.split("\n");
  assert.match(lines.at(-1), /^… \+\d+$/);
  const shown = lines.slice(0, -1).length * 2;
  assert.equal(shown + Number(lines.at(-1).slice(3)), 24);
});

test("one huge account name is truncated, keeping its count", async () => {
  const bg = await background({ accounts: [{ name: "n".repeat(300), folders: [folder("x", 8)] }] });
  const tooltip = bg.pushes()[0][2];
  assert.ok(tooltip.length <= 110);
  assert.ok(tooltip.endsWith("…: 8"));
});

test("storage changes are applied; first run adopts native settings", async () => {
  const bg = await background({ adopted: { startMinimized: false, enableCloseToTray: true } });
  assert.deepEqual(bg.calls.find(c => c[0] === "sync"), ["sync", false, true]);
  assert.deepEqual(bg.calls.find(c => c[0] === "init"), ["init", true]);
  bg.stored.showTooltip = false;
  await bg.events.storage[0]({ showTooltip: {} }, "local");
  await bg.clock.run();
  assert.deepEqual(bg.pushes().at(-1), ["push", 0, ""]);
});

test("nothing native is called outside Windows", async () => {
  const bg = await background({ os: "linux" });
  assert.deepEqual(bg.calls, []);
});

// --- implementation.js --------------------------------------------------

function experiment({ prefs = {}, xul = {}, badgeArity = 3, startupReason = "APP_STARTUP", paint = null, getBadge = n => `img${n}`, errors = null } = {}) {
  const clock = timers();
  const user = new Map(Object.entries(prefs));
  const observers = new Map();
  const windows = [];
  const tray = [];
  const hidden = [];
  const overlay = [];
  let lifecycle = null;
  const get = (name, fallback) => (user.has(name) ? user.get(name) : fallback);
  const set = (name, value) => user.set(name, value);
  const Services = {
    prefs: {
      getBoolPref: get, getStringPref: get, getIntPref: get,
      setBoolPref: set, setStringPref: set,
      prefHasUserValue: name => user.has(name),
      clearUserPref: name => user.delete(name),
    },
    obs: {
      addObserver: (o, t) => (observers.get(t) ?? observers.set(t, new Set()).get(t)).add(o),
      removeObserver: (o, t) => assert.ok(observers.get(t)?.delete(o), `not observing ${t}`),
      notifyObservers: (s, t) => observers.get(t)?.forEach(o => o.observe(s, t)),
    },
    wm: {
      getEnumerator: () => windows.filter(w => w.type === "mail:3pane"),
      getMostRecentWindow: () => windows.at(-1),
    },
    xulStore: { getValue: (url, id, attr) => xul[`${id}.${attr}`] ?? "" },
  };
  class Manager {
    async _updateUnreadCount() {
      tray.push("native");
    }
  }
  const manager = new Manager();
  const painter = paint
    ? { updateUnreadCount: (count, tip, image) => paint(count, overlay) }
    : badgeArity === 3
    ? { async updateUnreadCount(count, tip, image) { overlay.push([count, image]); } }
    : { async updateUnreadCount(count, tip) { overlay.push([count]); } };
  const modules = {
    "ExtensionCommon.sys.mjs": { ExtensionCommon: { ExtensionAPI: class { constructor(e) { this.extension = e; } } } },
    "AddonManager.sys.mjs": { AddonManager: { addAddonListener: l => (lifecycle = l), removeAddonListener: () => (lifecycle = null) } },
    "Timer.sys.mjs": clock,
    "MailNotificationManager.sys.mjs": { MailNotificationManager: manager },
    "WinUnreadBadge.sys.mjs": { WinUnreadBadge: painter },
    "SystemTrayBadgeManager.sys.mjs": badgeArity === 3 ? { SystemTrayBadgeManager: { getBadge } } : null,
  };
  const context = vm.createContext({
    Services,
    ChromeUtils: {
      importESModule(url) {
        const module = modules[url.split("/").at(-1)];
        if (!module) throw new Error(`no module ${url}`);
        return module;
      },
    },
    Ci: {},
    Cc: {
      "@mozilla.org/messenger/osintegration;1": {
        getService: () => ({
          updateUnreadCount: (...args) => tray.push(args),
          hideWindow: base => { base.visibility = false; hidden.push(base); },
        }),
      },
    },
    console: { info() {}, debug() {}, warn() {}, error: (...a) => {
      if (!errors) throw new Error(a.join(" "));
      errors.push(a.join(" "));
    } },
  });
  vm.runInContext(read("api/MinimizeToTray/implementation.js"), context);
  const extension = { startupReason };
  const instance = new context.MinimizeToTray(extension);
  const api = instance.getAPI().MinimizeToTray;
  const id = "minimizetotray-restore@hanatarou.github.io";

  function makeWindow({ height = "200px", loaded = true } = {}) {
    const listeners = {};
    const pane = { style: { height, setProperty(k, v) { this[k] = v; } } };
    const win = {
      type: loaded ? "mail:3pane" : null,
      STATE_MINIMIZED: 2,
      windowState: 3,
      base: { visibility: true },
      pane,
      listeners,
      document: {
        readyState: loaded ? "complete" : "loading",
        documentElement: { getAttribute: () => win.type },
      },
      gTabmail: { currentAbout3Pane: { document: { getElementById: () => pane } } },
      addEventListener: (t, fn) => (listeners[t] ??= []).push(fn),
      removeEventListener: (t, fn) => (listeners[t] = listeners[t].filter(f => f !== fn)),
      fire: t => [...(listeners[t] ?? [])].forEach(fn => fn()),
    };
    win.docShell = { treeOwner: { QueryInterface: () => win.base } };
    return win;
  }

  return {
    api, instance, clock, user, windows, tray, hidden, overlay, observers, manager, Manager, Services, makeWindow,
    disable: () => lifecycle.onDisabling({ id }),
  };
}

const CLOSE = "mail.closeToTray";
const START = "mail.closeToTray.startInTray";
const SNAPSHOT = "extensions.minimizetotray-restore.paneSnapshot";

test("the user's native prefs come back on disable, repeatedly", async () => {
  const tb = experiment({ prefs: { [CLOSE]: true } });
  const adopted = await tb.api.initNativePrefs(true);
  assert.deepEqual({ ...adopted }, { startMinimized: false, enableCloseToTray: true });
  for (let round = 0; round < 2; round++) {
    // Second round: re-enabled, with stored settings (not a first run).
    if (round) await tb.api.initNativePrefs(false);
    await tb.api.syncTraySettings(true, false);
    assert.equal(tb.user.get(CLOSE), false);
    tb.disable();
    assert.equal(tb.user.get(CLOSE), true);
    assert.equal(tb.user.has(START), false);
  }
});

test("upgrading from 1.3.x restores defaults, not the add-on's own writes", async () => {
  const tb = experiment({ prefs: { [CLOSE]: true, [START]: true } });
  assert.equal(await tb.api.initNativePrefs(false), null);
  tb.disable();
  assert.equal(tb.user.has(CLOSE), false);
  assert.equal(tb.user.has(START), false);
});

test("native writes are followed by ours; disable removes the hook", async () => {
  const tb = experiment();
  await tb.api.syncTraySettings(false, false);
  await tb.api.updateTrayTooltip(-3, "x");
  assert.equal(tb.tray.at(-1)[0], 0);
  await tb.api.updateTrayTooltip(4, "work: 4");
  await drain();
  tb.tray.length = 0;
  await tb.manager._updateUnreadCount();
  assert.deepEqual(tb.tray.map(e => (e === "native" ? e : e[0])), ["native", 4]);
  assert.deepEqual([...tb.overlay.at(-1)], [4, "img4"]);
  tb.instance.onShutdown(false);
  assert.equal(Object.hasOwn(tb.manager, "_updateUnreadCount"), false);
});

test("badge works with the 2-argument module of TB 154-158", async () => {
  const tb = experiment({ badgeArity: 2 });
  await tb.api.updateTrayTooltip(2, "a: 2");
  await tb.api.updateTrayTooltip(0, "");
  await drain();
  assert.deepEqual(tb.overlay.map(e => e[0]), [2, 0]);
});

test("a window opened later is watched once it has loaded", async () => {
  const tb = experiment();
  await tb.api.watch();
  await tb.api.watch();
  const win = tb.makeWindow({ loaded: false });
  tb.Services.obs.notifyObservers(win, "domwindowopened");
  win.type = "mail:3pane";
  tb.windows.push(win);
  win.fire("load");
  assert.equal(win.listeners.sizemodechange.length, 1);
  win.windowState = win.STATE_MINIMIZED;
  win.fire("sizemodechange");
  assert.equal(tb.hidden.length, 1);
  tb.instance.onShutdown(false);
  assert.equal(win.listeners.sizemodechange.length, 0);
});

test("start minimized hides at app startup only", async () => {
  for (const [startupReason, expected] of [["APP_STARTUP", 1], ["ADDON_INSTALL", 0], ["ADDON_UPGRADE", 0]]) {
    const tb = experiment({ startupReason });
    tb.windows.push(tb.makeWindow());
    await tb.api.startMinimized();
    assert.equal(tb.hidden.length, expected, startupReason);
  }
});

const snapshot = (height, stored = "300", layout = 0) => JSON.stringify({ height, stored, layout });

async function paneAfterStartup({ saved, xulHeight = "300", hide = false, height = "90px" }) {
  const tb = experiment({ prefs: { [SNAPSHOT]: saved }, xul: { "messagepaneboxwrapper.height": xulHeight } });
  const win = tb.makeWindow({ height });
  if (hide) win.base.visibility = false;
  tb.windows.push(win);
  await tb.api.watch();
  await tb.clock.run(3);
  return { tb, win };
}

test("pane height is restored once the layout is visible and settled", async () => {
  const { win } = await paneAfterStartup({ saved: snapshot("162px") });
  assert.equal(win.pane.style.height, "162px");
});

test("hidden start: nothing is touched or captured until the window returns", async () => {
  const { tb, win } = await paneAfterStartup({ saved: snapshot("162px"), hide: true });
  win.fire("close");
  assert.equal(tb.user.get(SNAPSHOT), snapshot("162px"));
  assert.equal(win.pane.style.height, "90px");
  win.base.visibility = true;
  tb.Services.obs.notifyObservers(null, "refresh-badge-tray");
  await tb.clock.run(3);
  assert.equal(win.pane.style.height, "162px");
});

test("a snapshot older than the user's last splitter drag is ignored", async () => {
  const { tb, win } = await paneAfterStartup({ saved: snapshot("162px"), xulHeight: "420" });
  assert.equal(win.pane.style.height, "90px");
  win.fire("close");
  assert.deepEqual(JSON.parse(tb.user.get(SNAPSHOT)), JSON.parse(snapshot("90px", "420")));
});

test("1.3.x snapshots still work; the vertical layout is left alone", async () => {
  assert.equal((await paneAfterStartup({ saved: "162px" })).win.pane.style.height, "162px");
  const tb = experiment({ prefs: { [SNAPSHOT]: "162px", "mail.pane_config.dynamic": 2 } });
  const win = tb.makeWindow({ height: "90px" });
  tb.windows.push(win);
  await tb.api.watch();
  await tb.clock.run(3);
  assert.equal(win.pane.style.height, "90px");
});

// --- failure branches ---------------------------------------------------

test("native prefs are never written if saving them failed", async () => {
  const bg = await background({ initFails: true });
  await bg.events.storage[0]({ startMinimized: {} }, "local");
  assert.equal(bg.calls.some(c => c[0] === "sync"), false);
  assert.ok(bg.calls.some(c => c[0] === "watch"));
  assert.equal(bg.pushes().length, 1);
});

test("a stuck paint times out, and only the newest waiting one follows", async () => {
  const errors = [];
  const tb = experiment({
    errors,
    paint: (count, overlay) => {
      overlay.push(count);
      return count === 1 ? new Promise(() => {}) : Promise.resolve();
    },
  });
  await tb.api.updateTrayTooltip(1, "a");
  await drain();
  for (const n of [2, 3, 4]) {
    await tb.api.updateTrayTooltip(n, "a");
  }
  await tb.clock.run();
  assert.deepEqual(tb.overlay, [1, 4]);
  assert.match(errors[0], /timed out/);
});

test("a successful paint leaves no timer behind", async () => {
  const tb = experiment();
  await tb.api.updateTrayTooltip(2, "a");
  await drain();
  assert.equal(tb.clock.size(), 0);
});

test("a failing badge renderer is logged and does not block later paints", async () => {
  const errors = [];
  const tb = experiment({
    errors,
    getBadge: n => {
      if (n === 1) throw new Error("no canvas");
      return `img${n}`;
    },
  });
  await tb.api.updateTrayTooltip(1, "a");
  await drain();
  await tb.api.updateTrayTooltip(2, "a");
  await drain();
  assert.equal(errors.length, 1);
  assert.deepEqual(tb.overlay.map(e => e[0]), [2]);
});

test("truncation never splits a surrogate pair", async () => {
  for (const pad of ["", "x"]) {
    const bg = await background({
      accounts: [{ name: pad + "\u{1F4E7}".repeat(100), folders: [folder("x", 8)] }],
    });
    const tooltip = bg.pushes()[0][2];
    assert.ok(tooltip.isWellFormed(), JSON.stringify(tooltip));
    assert.ok(tooltip.length <= 110);
  }
});

test("a snapshot from another layout is not applied", async () => {
  const tb = experiment({
    prefs: { [SNAPSHOT]: snapshot("162px"), "mail.pane_config.dynamic": 1 },
    xul: { "messagepaneboxwrapper.height": "300" },
  });
  const win = tb.makeWindow({ height: "90px" });
  tb.windows.push(win);
  await tb.api.watch();
  await tb.clock.run(3);
  assert.equal(win.pane.style.height, "90px");
});

// --- locales and pages --------------------------------------------------

test("each option has a checkbox, and both pages agree on the defaults", () => {
  const defaults = path => read(path).match(/const DEFAULTS = \{[^}]*\}/)[0];
  assert.equal(defaults("options/options.js"), defaults("background.js"));
  for (const [, key] of defaults("background.js").matchAll(/(\w+):/g)) {
    assert.ok(read("options/options.html").includes(`id="${key}"`), key);
  }
});

test("every locale has every key, and every used key exists", () => {
  const load = name => JSON.parse(read(`_locales/${name}/messages.json`));
  const keys = Object.keys(load("en-US")).sort();
  for (const name of readdirSync(new URL("../_locales", import.meta.url))) {
    assert.deepEqual(Object.keys(load(name)).sort(), keys, name);
  }
  const sources = ["manifest.json", "options/options.html", "background.js"].map(read).join("\n");
  for (const [, a, b] of sources.matchAll(/__MSG_(\w+?)__|getMessage\("(\w+)"\)/g)) {
    assert.ok(keys.includes(a ?? b), a ?? b);
  }
});

test("the schema and the implementation expose the same functions", () => {
  const names = JSON.parse(read("api/MinimizeToTray/schema.json"))[0].functions.map(f => f.name);
  assert.deepEqual(Object.keys(experiment().api).sort(), names.sort());
});
