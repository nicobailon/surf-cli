// Host names a user lists, such as excluded sites, and the URLs that fall under them. A listed host
// covers itself and its subdomains, matched at label boundaries: mybank.com covers app.mybank.com
// but not notmybank.com. URLs are parsed as the browser parses them (WHATWG URL), so the host is
// the one the browser would open.

// Underscores too: Chrome opens a_b.example.com.
const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

function parseHost(input) {
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
}

function cleanHost(host) {
  if (!host) return null;
  const name = host.toLowerCase().replace(/\.+$/, "");
  if (name.startsWith("[")) return name; // IPv6 literal, as URL wrote it
  const labels = name.split(".");
  return labels.every((label) => LABEL.test(label)) ? name : null;
}

/** The host a user typed (mybank.com, *.mybank.com, a URL), lower case and without port; null if it isn't one. */
function normalizeSiteHost(input) {
  if (typeof input !== "string") return null;
  const text = input.trim().replace(/^\*?\.+/, "");
  if (!text || /^\d+$/.test(text)) return null; // a bare number would read as an IPv4 address
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return cleanHost(parseHost(text));
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return null; // about:, data:, mailto: and the like
  if (/[\s/?#@]/.test(text.replace(/[/?#].*$/, ""))) return null;
  return cleanHost(parseHost(`https://${text}`));
}

/** True when host is pattern or one of its subdomains. Both are normalized host names. */
function hostMatches(host, pattern) {
  if (!host || !pattern) return false;
  return host === pattern || host.endsWith(`.${pattern}`);
}

/** The host a URL (or bare host) opens, lower case; null when it isn't an http or https URL. */
function urlHost(url) {
  if (typeof url !== "string") return null;
  const text = url.trim();
  const parsed = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^:/]+:\d/.test(text)
    ? parseHost(text)
    : parseHost(`https://${text}`);
  // Whatever the browser would open: no label rules here (Chrome opens a_b.mybank.com).
  return parsed?.toLowerCase().replace(/\.+$/, "") || null;
}

/** The URL inside a view-source:, blob: or filesystem: URL, whose page belongs to the site it names; other URLs as they are. */
function innerUrl(url) {
  return typeof url === "string" ? url.trim().replace(/^(view-source|blob|filesystem):/i, "") : url;
}

/** The listed host a URL (or bare host) falls under, or null. Only http and https URLs match. */
function matchSite(url, hosts) {
  if (!Array.isArray(hosts) || hosts.length === 0) return null;
  const host = urlHost(url);
  if (!host) return null;
  return hosts.find((pattern) => hostMatches(host, pattern)) ?? null;
}

const { pathToFileURL } = require("url");

// Hosts Chrome's address bar opens over http: an IP address, a name without a dot and local names.
const LOCAL_HOST = /^\[|^\d+(\.\d+){3}$|^[^.]+$|\.(localhost|local|internal|test|lan|home\.arpa)$/;

/**
 * A URL as Chrome's address bar completes it: https:// before a host, http:// before a local one or
 * one with a port, file:// before a path. Extension APIs read "example.com" as a file of the
 * extension's own. A URL with a scheme (about:, data:, chrome:) stays as it is.
 */
function withScheme(input) {
  if (typeof input !== "string") return input;
  const text = input.trim().replace(/^\/\//, "");
  if (!text || (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^:]+:\d{1,5}([/?#]|$)/.test(text))) return input;
  if (text.startsWith("/")) return pathToFileURL(text).href;
  const parsed = URL.canParse(`http://${text}`) ? new URL(`http://${text}`) : null;
  // From the text: the parser drops a port that is the scheme's own (80).
  const hasPort = /:\d+$/.test(text.replace(/[/?#].*$/s, ""));
  return `${parsed && (hasPort || LOCAL_HOST.test(parsed.hostname)) ? "http" : "https"}://${text}`;
}

module.exports = { normalizeSiteHost, hostMatches, innerUrl, matchSite, urlHost, withScheme };
