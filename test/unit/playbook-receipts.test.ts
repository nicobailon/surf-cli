import { afterEach, describe, expect, it } from "vitest";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const receipts = require("../../native/playbook-receipts.cjs");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("playbook write receipts", () => {
  it("claims semantic intent before dispatch and does not let a new attempt ID bypass ambiguity", () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const op = {
      id: "mutate",
      effect: "write",
      safety: { duplicate: "transactional", key: ["resourceId"] },
    };
    const first = receipts.reserveReceipt({
      playbookId: "fixture",
      op,
      args: { resourceId: "r1", secret: "do-not-store" },
      attemptId: "attempt-one",
      root,
    });
    receipts.updateReceipt(first, "indeterminate", { error: "timeout with secret" }, root);
    expect(() =>
      receipts.reserveReceipt({
        playbookId: "fixture",
        op,
        args: { resourceId: "r1", secret: "different" },
        attemptId: "attempt-two",
        root,
      }),
    ).toThrow(/indeterminate/);
    const stored = fs.readFileSync(first.path, "utf8");
    expect(stored).not.toContain("r1");
    expect(stored).not.toContain("secret");
    expect(fs.readdirSync(first.claimDir).filter((name: string) => name.endsWith(".json"))).toEqual(
      ["attempt-one.json"],
    );
  });

  it("fails closed when a process created the semantic claim but crashed before its attempt receipt", () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const op = {
      id: "mutate",
      effect: "write",
      safety: { duplicate: "transactional", key: ["resourceId"] },
    };
    const claimKey = receipts.semanticClaimKey({
      playbookId: "fixture",
      op,
      args: { resourceId: "r1" },
      root,
    });
    fs.mkdirSync(path.join(receipts.receiptRoot(root), claimKey), { mode: 0o700 });
    expect(() =>
      receipts.reserveReceipt({
        playbookId: "fixture",
        op,
        args: { resourceId: "r1" },
        root,
      }),
    ).toThrow(/unresolved semantic claim/);
  });

  it("allows same-attempt retry before dispatch and requires idempotency after dispatch", () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const op = {
      id: "mutate",
      effect: "write",
      safety: { duplicate: "transactional", key: ["resourceId"] },
    };
    const first = receipts.reserveReceipt({
      playbookId: "fixture",
      op,
      args: { resourceId: "r1" },
      attemptId: "attempt-one",
      root,
    });
    receipts.updateReceipt(first, "not_dispatched", {}, root);
    expect(
      receipts.reserveReceipt({
        playbookId: "fixture",
        op,
        args: { resourceId: "r1" },
        retryAttempt: "attempt-one",
        root,
      }).attemptId,
    ).toBe("attempt-one");

    receipts.updateReceipt(first, "indeterminate", { error: "timeout" }, root);
    expect(() =>
      receipts.reserveReceipt({
        playbookId: "fixture",
        op,
        args: { resourceId: "r1" },
        retryAttempt: "attempt-one",
        root,
      }),
    ).toThrow(/server idempotency/);
    expect(
      receipts.reserveReceipt({
        playbookId: "fixture",
        op: { ...op, safety: { ...op.safety, serverIdempotency: { header: "Idempotency-Key" } } },
        args: { resourceId: "r1" },
        retryAttempt: "attempt-one",
        root,
      }).attemptId,
    ).toBe("attempt-one");
  });

  it.each([
    ["dispatched", {}],
    ["indeterminate", { error: "tab closed" }],
  ])("keeps the earlier %s state when the retry sends nothing", (status, details) => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const op = {
      id: "send",
      effect: "write",
      safety: {
        duplicate: "repeatable-window",
        serverIdempotency: { header: "Idempotency-Key" },
      },
    };
    const reserve = (extra = {}) =>
      receipts.reserveReceipt({ playbookId: "shop", op, args: { name: "Ada" }, root, ...extra });
    const first = receipts.updateReceipt(reserve({ attemptId: "one" }), status, details, root);

    const retry = reserve({ retryAttempt: "one" });
    // The outcome may be known only after the send was marked.
    receipts.updateReceipt(retry, "dispatched", {}, root);
    expect(receipts.updateReceipt(retry, "not_dispatched", { error: "no tab" }, root)).toEqual(
      first,
    );
    expect(() => reserve()).toThrow(new RegExp(`write blocked by ${status} receipt one`));

    receipts.updateReceipt(reserve({ retryAttempt: "one" }), "verified", {}, root);
    expect(() => reserve({ retryAttempt: "one" })).toThrow(/already verified/);
  });

  it("keys scalar inputs by their text form, so numeric and textual values share a receipt", () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const { validateOp } = require("../../native/playbooks.cjs");
    const op = validateOp(
      { id: "order", args: { item: {} }, request: { method: "POST", url: "https://a.test/post" } },
      {},
    );
    const key = (item: unknown) =>
      receipts.semanticClaimKey({ playbookId: "shop", op, args: { item }, root });
    expect(key(2101)).toBe(key("2101"));
    expect(key("0012")).not.toBe(key("12"));

    const first = receipts.reserveReceipt({ playbookId: "shop", op, args: { item: 2101 }, root });
    receipts.updateReceipt(first, "verified", {}, root);
    expect(() =>
      receipts.reserveReceipt({ playbookId: "shop", op, args: { item: "2101" }, root }),
    ).toThrow(/write blocked by verified receipt/);
  });

  it("the default guard: same op and inputs blocked 5 minutes after a send, an unknown outcome until --repeat", () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const { validateOp } = require("../../native/playbooks.cjs");
    const op = validateOp(
      { id: "order", args: { name: {} }, request: { method: "POST", url: "https://a.test/post" } },
      {},
    );
    const send = (args: Record<string, unknown>, now: number, extra = {}) =>
      receipts.reserveReceipt({ playbookId: "shop", op, args, now, root, ...extra });
    const t0 = Date.parse("2026-11-18T10:00:00Z");
    receipts.updateReceipt(send({ name: "Ada" }, t0), "verified", {}, root);
    expect(() => send({ name: "Ada" }, t0 + 60_000)).toThrow(
      /write blocked by verified receipt .*sent 1 min ago.*--repeat sends it again/,
    );
    // Other inputs are another write.
    expect(send({ name: "Bob" }, t0 + 60_000)).toBeTruthy();
    const repeated = send({ name: "Ada" }, t0 + 60_000, { repeat: true });
    receipts.updateReceipt(repeated, "verified", {}, root);
    const later = t0 + 60_000 + 5 * 60_000;
    const after = send({ name: "Ada" }, later);
    // A send whose outcome is unknown blocks past the window, until --repeat.
    receipts.updateReceipt(after, "indeterminate", { error: "tab closed" }, root);
    expect(() => send({ name: "Ada" }, later + 60 * 60_000)).toThrow(
      /indeterminate receipt .*outcome is unknown.*--repeat/,
    );
    expect(send({ name: "Ada" }, later + 60 * 60_000, { repeat: true })).toBeTruthy();
    // Nothing went out: the next run may send.
    const unsent = send({ name: "Cy" }, later);
    receipts.updateReceipt(unsent, "not_dispatched", {}, root);
    expect(send({ name: "Cy" }, later)).toBeTruthy();
    // A send the site answered with an error is blocked for the window too, then may go again.
    const denied = send({ name: "Dee" }, later);
    receipts.updateReceipt(denied, "indeterminate", { error: "status 403", answered: true }, root);
    expect(() => send({ name: "Dee" }, later + 60_000)).toThrow(/answered 1 min ago/);
    expect(send({ name: "Dee" }, later + 5 * 60_000)).toBeTruthy();
    expect(fs.readFileSync(after.path, "utf8")).not.toContain("Ada");
  });

  it("an attempt that sent nothing doesn't hide the send before it", () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "surf-receipts-")), "state");
    roots.push(path.dirname(root));
    const { validateOp } = require("../../native/playbooks.cjs");
    const op = validateOp(
      { id: "order", args: { name: {} }, request: { method: "POST", url: "https://a.test/post" } },
      {},
    );
    const attempt = (name: string, now: number, extra = {}) =>
      receipts.reserveReceipt({ playbookId: "shop", op, args: { name }, now, root, ...extra });
    const t0 = Date.parse("2026-11-18T10:00:00Z");
    // Sent, then a --repeat run whose tab never reached the site.
    receipts.updateReceipt(attempt("Ada", t0), "verified", {}, root);
    const unsent = attempt("Ada", t0 + 10_000, { repeat: true });
    receipts.updateReceipt(unsent, "not_dispatched", {}, root);
    expect(() => attempt("Ada", t0 + 60_000)).toThrow(/blocked by verified receipt .*1 min ago/);
    expect(attempt("Ada", t0 + 5 * 60_000)).toBeTruthy();

    // The same after a send whose outcome is unknown: blocked until --repeat, however old.
    const unknown = attempt("Bob", t0);
    receipts.updateReceipt(unknown, "indeterminate", { error: "tab closed" }, root);
    const unsentToo = attempt("Bob", t0 + 10_000, { repeat: true });
    receipts.updateReceipt(unsentToo, "not_dispatched", {}, root);
    expect(() => attempt("Bob", t0 + 60 * 60_000)).toThrow(/outcome is unknown/);
    expect(attempt("Bob", t0 + 60 * 60_000, { repeat: true })).toBeTruthy();
  });
});
