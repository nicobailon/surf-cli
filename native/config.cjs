const fs = require("fs");
const path = require("path");
const os = require("os");

const CONFIG_NAME = "surf.json";

let cachedConfig = null;
let cachedConfigPath = null;

const STARTER_CONFIG = {
  // Set to false to disable auto-saving screenshots to /tmp
  // When disabled, screenshots return base64 + ID instead of file path
  autoSaveScreenshots: true,
  // Max wait (ms, up to 30000) for the page to settle after actions; --settle <ms> overrides it.
  settleMs: 2000,
  routes: {
    main: ["http://localhost:3000"]
  },
  selectors: {
    chatgpt: {
      input: "#prompt-textarea"
    }
  }
};

// Grok models can be customized in surf.json if X.com UI changes:
// {
//   "grok": {
//     "models": {
//       "auto": { "id": "auto", "name": "Auto" },
//       "fast": { "id": "fast", "name": "Fast" },
//       "expert": { "id": "expert", "name": "Expert" },
//       "grok-4.20-beta": { "id": "grok-4.20-beta", "name": "Grok 4.20 Beta" }
//     }
//   }
// }

// Start the browser when no Surf host is running (off unless set):
// { "browser": { "autostart": true, "app": "chrome", "timeoutMs": 30000 } }
// "app" is chrome, chromium, brave, edge, arc or helium; "command": ["/path/to/browser", ...] overrides it.

function findConfigPath() {
  const cwdPath = path.join(process.cwd(), CONFIG_NAME);
  if (fs.existsSync(cwdPath)) {
    return cwdPath;
  }
  const homePath = path.join(os.homedir(), CONFIG_NAME);
  if (fs.existsSync(homePath)) {
    return homePath;
  }
  return null;
}

function loadConfig() {
  if (cachedConfig !== null) {
    return cachedConfig;
  }
  const configPath = findConfigPath();
  if (!configPath) {
    cachedConfig = {};
    cachedConfigPath = null;
    return cachedConfig;
  }
  try {
    const content = fs.readFileSync(configPath, "utf-8");
    cachedConfig = JSON.parse(content);
    cachedConfigPath = configPath;
    return cachedConfig;
  } catch (err) {
    console.error(`Warning: Failed to parse ${configPath}: ${err.message}`);
    cachedConfig = {};
    cachedConfigPath = null;
    return cachedConfig;
  }
}

function getConfigPath() {
  if (cachedConfig === null) {
    loadConfig();
  }
  return cachedConfigPath;
}

function createStarterConfig(targetDir = process.cwd()) {
  const targetPath = path.join(targetDir, CONFIG_NAME);
  if (fs.existsSync(targetPath)) {
    return { success: false, error: "Config already exists", path: targetPath };
  }
  try {
    fs.writeFileSync(targetPath, JSON.stringify(STARTER_CONFIG, null, 2) + "\n");
    return { success: true, path: targetPath };
  } catch (err) {
    return { success: false, error: err.message, path: targetPath };
  }
}

function clearCache() {
  cachedConfig = null;
  cachedConfigPath = null;
}

// Excluded sites live in ~/surf.json under "exclude", whatever the folder: the host reads that
// one file on each check, so a change applies at once, from any folder and any client.
function homeConfigPath() {
  return path.join(os.homedir(), CONFIG_NAME);
}

function readHomeConfig() {
  const configPath = homeConfigPath();
  let content;
  try {
    content = fs.readFileSync(configPath, "utf-8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`${configPath} can't be read (${err.message}); fix it so surf can check excluded sites`);
  }
  let config;
  try {
    config = JSON.parse(content);
  } catch (err) {
    throw new Error(`${configPath} isn't valid JSON (${err.message}); fix it so surf can check excluded sites`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${configPath} isn't a JSON object; fix it so surf can check excluded sites`);
  }
  return config;
}

/** The excluded hosts, normalized. Throws when ~/surf.json can't be read, so callers fail closed. */
function readExcludedSites() {
  const { normalizeSiteHost } = require("./site-match.cjs");
  const list = readHomeConfig().exclude;
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`"exclude" in ${homeConfigPath()} must be a list of host names`);
  return [...new Set(list.map(normalizeSiteHost).filter(Boolean))];
}

// Sites whose pages the tab archive saves as a link and title, never their text: ~/surf.json,
// "archive": { "linksOnly": [...] }. Until the user edits it, it is this list of mail and account
// sites; their first edit writes the whole list out, so any of these can be removed.
const DEFAULT_LINKS_ONLY = [
  "mail.google.com", "accounts.google.com", "myaccount.google.com",
  "outlook.live.com", "outlook.office.com", "outlook.office365.com", "outlook.cloud.microsoft",
  "login.live.com", "login.microsoftonline.com", "account.microsoft.com",
  "icloud.com", "account.apple.com", "appleid.apple.com",
  "mail.yahoo.com", "login.yahoo.com", "mail.aol.com",
  "mail.proton.me", "account.proton.me", "app.tuta.com", "app.fastmail.com", "app.hey.com", "mail.zoho.com", "accounts.zoho.com",
  "okta.com", "auth0.com", "onelogin.com", "id.atlassian.com", "signin.aws.amazon.com",
  "1password.com", "vault.bitwarden.com", "vault.bitwarden.eu", "lastpass.com",
];

/** The links-only hosts, normalized. Throws when ~/surf.json can't be read, so a save fails closed. */
function readLinksOnlySites() {
  const { normalizeSiteHost } = require("./site-match.cjs");
  const { archive } = readHomeConfig();
  const list = archive?.linksOnly;
  if (list === undefined) return [...DEFAULT_LINKS_ONLY];
  if (!Array.isArray(list)) throw new Error(`"archive.linksOnly" in ${homeConfigPath()} must be a list of host names`);
  return [...new Set(list.map(normalizeSiteHost).filter(Boolean))];
}

/** Writes the links-only list to ~/surf.json. An empty list is kept: it means no site is on it. */
function writeLinksOnlySites(hosts) {
  return updateHomeConfig((config) => {
    config.archive = { ...config.archive, linksOnly: hosts };
  });
}

/** Writes the exclude list to ~/surf.json. */
function writeExcludedSites(hosts) {
  return updateHomeConfig((config) => {
    if (hosts.length > 0) config.exclude = hosts;
    else delete config.exclude;
  });
}

/** Rewrites ~/surf.json after change(config), keeping its other keys. */
function updateHomeConfig(change) {
  // A symlinked ~/surf.json (managed dotfiles) is written through, not replaced.
  let configPath = homeConfigPath();
  try { configPath = fs.realpathSync(configPath); } catch {}
  const config = readHomeConfig();
  change(config);
  const temp = `${configPath}.${process.pid}.tmp`;
  let mode = 0o644;
  try { mode = fs.statSync(configPath).mode & 0o777; } catch {}
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode });
  fs.renameSync(temp, configPath);
  clearCache();
  return configPath;
}

module.exports = {
  loadConfig,
  getConfigPath,
  createStarterConfig,
  clearCache,
  homeConfigPath,
  readExcludedSites,
  writeExcludedSites,
  DEFAULT_LINKS_ONLY,
  readLinksOnlySites,
  writeLinksOnlySites,
  STARTER_CONFIG,
};
