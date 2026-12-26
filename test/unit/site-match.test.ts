import { describe, expect, it } from "vitest";

const {
  normalizeSiteHost,
  hostMatches,
  innerUrl,
  matchSite,
  withScheme,
} = require("../../native/site-match.cjs");
const { mapToolToMessage } = require("../../native/host-helpers.cjs");

describe("site-match", () => {
  it("normalizes a host, a URL or a wildcard to one lower-case host name", () => {
    expect(normalizeSiteHost("MyBank.com")).toBe("mybank.com");
    expect(normalizeSiteHost("https://www.MyBank.com:8443/login?x=1")).toBe("www.mybank.com");
    expect(normalizeSiteHost("*.mybank.com")).toBe("mybank.com");
    expect(normalizeSiteHost(".mybank.com.")).toBe("mybank.com");
    expect(normalizeSiteHost("  mybank.com  ")).toBe("mybank.com");
    expect(normalizeSiteHost("localhost:3000")).toBe("localhost");
    expect(normalizeSiteHost("bücher.de")).toBe("xn--bcher-kva.de");
    expect(normalizeSiteHost("a_b.example.com")).toBe("a_b.example.com");
  });

  it("refuses what is not a host name", () => {
    for (const input of [
      "",
      "   ",
      "*",
      "my bank.com",
      "https://",
      "about:blank",
      "file:///etc/hosts",
      "mybank..com",
    ]) {
      expect(normalizeSiteHost(input), input).toBeNull();
    }
  });

  it("matches at label boundaries, subdomains included", () => {
    expect(hostMatches("mybank.com", "mybank.com")).toBe(true);
    expect(hostMatches("app.mybank.com", "mybank.com")).toBe(true);
    expect(hostMatches("a.b.mybank.com", "mybank.com")).toBe(true);
    expect(hostMatches("notmybank.com", "mybank.com")).toBe(false);
    expect(hostMatches("mybank.com.evil.test", "mybank.com")).toBe(false);
    expect(hostMatches("mybank.co", "mybank.com")).toBe(false);
    expect(hostMatches("mybank.com", "app.mybank.com")).toBe(false);
  });

  it("reads the URL inside a view-source:, blob: or filesystem: URL", () => {
    expect(innerUrl(" View-Source:https://mybank.com/x ")).toBe("https://mybank.com/x");
    expect(innerUrl("view-source:localhost:3000/x")).toBe("localhost:3000/x");
    expect(innerUrl("blob:https://mybank.com/1f2e")).toBe("https://mybank.com/1f2e");
    expect(innerUrl("https://example.org/?u=view-source:x")).toBe(
      "https://example.org/?u=view-source:x",
    );
    expect(innerUrl("about:blank")).toBe("about:blank");
    expect(innerUrl(undefined)).toBeUndefined();
  });

  it("finds the entry a URL falls under, by the host the browser would open", () => {
    const sites = ["mybank.com", "mail.example.org"];
    expect(matchSite("https://login.mybank.com/x", sites)).toBe("mybank.com");
    expect(matchSite("MYBANK.COM", sites)).toBe("mybank.com");
    expect(matchSite("http://mybank.com.:80/", sites)).toBe("mybank.com");
    expect(matchSite("https://notmybank.com/", sites)).toBeNull();
    expect(matchSite("https://example.org/", sites)).toBeNull();
    expect(matchSite("https://mail.example.org/inbox", sites)).toBe("mail.example.org");
    // The host is the part after the user info, as the browser reads it.
    expect(matchSite("https://mybank.com@evil.test/", sites)).toBeNull();
    expect(matchSite("https://evil.test@mybank.com/", sites)).toBe("mybank.com");
    // Hosts the browser opens though they break the label rules.
    expect(matchSite("https://a_b.mybank.com/x", sites)).toBe("mybank.com");
    expect(matchSite(`https://${"a".repeat(70)}.mybank.com/`, sites)).toBe("mybank.com");
    expect(matchSite("about:blank", sites)).toBeNull();
    expect(matchSite("chrome://settings", sites)).toBeNull();
    expect(matchSite(undefined, sites)).toBeNull();
    expect(matchSite("https://mybank.com/", [])).toBeNull();
  });
});

describe("a URL typed without a scheme", () => {
  it.each([
    // As Chrome's address bar: https, but http for an IP address, a local name or a given port.
    ["example.com", "https://example.com"],
    ["example.com/a:b?u=http://x.test", "https://example.com/a:b?u=http://x.test"],
    ["  www.example.com/a#b ", "https://www.example.com/a#b"],
    ["//cdn.example.com/a.js", "https://cdn.example.com/a.js"],
    ["example.com:8443/x", "http://example.com:8443/x"],
    ["example.com:80", "http://example.com:80"],
    ["example.com:80/a?b=1", "http://example.com:80/a?b=1"],
    ["ada@example.com:80", "http://ada@example.com:80"],
    ["example.com:443", "http://example.com:443"],
    ["127.0.0.1:50604/404", "http://127.0.0.1:50604/404"],
    ["192.168.1.1", "http://192.168.1.1"],
    ["[::1]:3000/", "http://[::1]:3000/"],
    ["localhost", "http://localhost"],
    ["localhost:3000/export.csv", "http://localhost:3000/export.csv"],
    ["app.localhost/x", "http://app.localhost/x"],
    ["printer/status", "http://printer/status"],
    ["nas.local", "http://nas.local"],
    ["/tmp/report.html", "file:///tmp/report.html"],
    ["/tmp/a#b?.html", "file:///tmp/a%23b%3F.html"],
  ])("%s opens %s", (typed, opened) => {
    expect(withScheme(typed)).toBe(opened);
  });

  it.each([
    "https://example.com/a",
    "HTTP://example.com",
    "about:blank",
    "data:text/html,<p>hi</p>",
    "data:,1",
    "file:///tmp/a.html",
    "chrome://version",
    "chrome-extension://abc/page.html",
    "view-source:https://example.com",
    "tel:18005551212",
    "",
    undefined,
  ])("leaves %s as it is", (url) => {
    expect(withScheme(url)).toBe(url);
  });

  it("gets its scheme in every command that opens it", () => {
    const url = "127.0.0.1:8080/a";
    const opened = `http://${url}`;
    expect(mapToolToMessage("navigate", { url }, 1).url).toBe(opened);
    expect(mapToolToMessage("tab.new", { url }).url).toBe(opened);
    expect(mapToolToMessage("tab.new", { urls: [url, "example.com"] }).urls).toEqual([
      opened,
      "https://example.com",
    ]);
    expect(mapToolToMessage("window.new", { url }).url).toBe(opened);
    expect(mapToolToMessage("health", { url }).url).toBe(opened);
    expect(mapToolToMessage("smoke", { urls: [url] }).urls).toEqual([opened]);
  });
});
