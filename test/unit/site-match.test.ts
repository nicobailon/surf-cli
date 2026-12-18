import { describe, expect, it } from "vitest";

const { normalizeSiteHost, hostMatches, matchSite } = require("../../native/site-match.cjs");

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
