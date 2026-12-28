import { describe, expect, it } from "vitest";

declare const require: (moduleName: string) => any;

const fs = require("node:fs");
const path = require("node:path");
const { readResponse } = require("../../native/op-extract.cjs");
const { renderRequest } = require("../../native/op-run.cjs");
const { inferResponse, keyFields } = require("../../native/op-infer.cjs");
const { nameInputs, requestOf } = require("../../native/op-inputs.cjs");
const {
  matchHint,
  pageShare,
  pickRequest,
  rankRequests,
  visibleText,
} = require("../../native/op-rank.cjs");

const fixture = (name: string) =>
  fs.readFileSync(path.join("test", "fixtures", "sites", name), "utf8") as string;
const booksList = fixture("books-page-1.html");
const booksDetail = fixture("books-detail.html");
const quotesPage = fixture("quotes-page-1.html");
const quotesJs = fixture("quotes-js.html");
const quotesScroll = fixture("quotes-scroll.html");
const quotesApi = fixture("quotes-api-page-1.json");
const arxivList = fixture("arxiv-list.html");
const arxivAbs = fixture("arxiv-abs.html");

let seq = 0;
type Captured = Record<string, unknown> & { url: string };
const entry = (fields: Captured): Captured => ({
  id: `r_${++seq}`,
  method: "GET",
  status: 200,
  type: "Document",
  mimeType: "text/html",
  ts: 1_800_000_000_000 + seq,
  requestHeaders: {},
  ...fields,
});
const json = (url: string, body: string, fields: Record<string, unknown> = {}) =>
  entry({ url, type: "XHR", mimeType: "application/json", responseBody: body, ...fields });
const assets = [
  entry({
    url: "https://books.toscrape.com/static/main.css",
    type: "Stylesheet",
    mimeType: "text/css",
    responseBody: "body{}",
  }),
  entry({ url: "https://books.toscrape.com/media/a.jpg", type: "Image", mimeType: "image/jpeg" }),
  entry({
    url: "https://books.toscrape.com/static/x.js",
    type: "Script",
    mimeType: "text/javascript",
    responseBody: "var x = 1;",
  }),
];

// The page's words after its script ran: the quotes the API returned.
const quotesText = JSON.parse(quotesApi)
  .quotes.map(
    (quote: { text: string; author: { name: string } }) => `${quote.text} by ${quote.author.name}`,
  )
  .join(" ");

describe("op-rank", () => {
  it("picks a listing's own document over its assets and a third-party call", () => {
    const page = entry({
      url: "https://books.toscrape.com/catalogue/page-2.html",
      responseBody: booksList,
    });
    const ranked = rankRequests(
      [
        ...assets,
        page,
        json("https://stats.example.net/collect", '{"ok":true}', { method: "POST" }),
      ],
      { pageUrl: page.url, pageText: visibleText(booksList), goal: "books with prices" },
    );
    expect(ranked[0].entry).toBe(page);
    expect(ranked[0].reasons).toEqual(
      expect.arrayContaining(["HTML document", "same site", "the page itself"]),
    );
    expect(
      ranked.map((candidate: { entry: { type: string } }) => candidate.entry.type),
    ).not.toContain("Image");
    expect(pickRequest(ranked, {})).toEqual({ pick: ranked[0] });
  });

  it("picks the JSON the page loaded over its near-empty document", () => {
    const page = entry({ url: "https://quotes.toscrape.com/scroll", responseBody: quotesScroll });
    const api = json("https://quotes.toscrape.com/api/quotes?page=1", quotesApi);
    const ranked = rankRequests([page, api], {
      pageUrl: page.url,
      pageText: quotesText,
      goal: "quotes",
    });
    expect(ranked[0].entry).toBe(api);
    expect(ranked[0].reasons).toEqual(
      expect.arrayContaining(["JSON", "10 records", "names the goal"]),
    );
    expect(pickRequest(ranked, {}).pick.entry).toBe(api);
  });

  it("prefers what the --do steps loaded, and --match picks by URL", () => {
    const first = json("https://quotes.toscrape.com/api/quotes?page=1", quotesApi, { ts: 1000 });
    const second = json("https://quotes.toscrape.com/api/quotes?page=2", quotesApi, { ts: 3000 });
    const ranked = rankRequests([first, second], {
      pageUrl: "https://quotes.toscrape.com/scroll",
      pageText: quotesText,
      after: 2000,
    });
    expect(ranked[0].entry).toBe(second);
    expect(ranked[0].reasons).toContain("sent after the --do steps");
    expect(pickRequest(ranked, {}).pick.entry).toBe(second);
    expect(pickRequest(ranked, { match: "page=1" }).pick.entry).toBe(first);
    expect(pickRequest(ranked, { match: "/nothing" })).toEqual({
      error: 'no captured request\'s URL holds "/nothing"',
    });
  });

  it("calls a pick weak when the lead is under 3 points, with a --match that tells them apart", () => {
    const a = json("https://shop.example/api/a?x=1", '[{"name":"a"},{"name":"b"}]');
    const b = json("https://shop.example/api/b?x=1", '[{"name":"c"},{"name":"d"}]');
    const ranked = rankRequests([a, b], { pageUrl: "https://shop.example/", pageText: "" });
    expect(ranked[0].score - ranked[1].score).toBeLessThan(3);
    expect(pickRequest(ranked, {}).weak).toMatch(/leads .* by 0 points/);
    expect(matchHint(ranked)).toBe(new URL(ranked[0].entry.url).pathname);
    expect(pickRequest([], {})).toEqual({ error: "the capture holds no request to pick" });
    // A load that failed after its answer keeps its status but is no candidate.
    expect(
      rankRequests([{ ...a, flags: ["failed"] }], { pageUrl: "https://shop.example/" }),
    ).toEqual([]);
  });

  it("ranks a POST as a write", () => {
    const post = entry({
      url: "https://quotes.toscrape.com/filter.aspx",
      method: "POST",
      responseBody: quotesPage,
    });
    const [top] = rankRequests([post], { pageUrl: post.url, pageText: visibleText(quotesPage) });
    expect(top.effect).toBe("write");
  });

  it("keeps a form POST answered by a redirect, prefers it for a write goal, and --match POST picks it", () => {
    const html = (url: string, fields: Partial<Captured> = {}) =>
      entry({
        url,
        responseBody: `<html><body><h1>Comment</h1>${"word ".repeat(30)}</body></html>`,
        ...fields,
      });
    const form = html("https://blog.example/comments/new");
    const post = html("https://blog.example/comments", {
      method: "POST",
      status: 303,
      responseBody: undefined,
    });
    const shown = html("https://blog.example/comments/1");
    const capture = [form, post, shown];
    const context = { pageUrl: shown.url, pageText: "Comment" };
    const written = rankRequests(capture, { ...context, goal: "post a comment" });
    expect(pickRequest(written, {}).pick.entry).toBe(post);
    const read = rankRequests(capture, { ...context, goal: "the comment" });
    expect(read.map((candidate: { entry: Captured }) => candidate.entry)).toContain(post);
    expect(pickRequest(read, { match: "POST" }).pick.entry).toBe(post);
    expect(pickRequest(read, { match: "POST /comments" }).pick.entry).toBe(post);
    expect(pickRequest(read, { match: "GET /comments/1" }).pick.entry).toBe(shown);
    // A redirected read is still no data.
    expect(rankRequests([html("https://blog.example/go", { status: 302 })], context)).toEqual([]);
  });

  it("measures how much of what the tab shows a page's HTML holds, its script data counted", () => {
    // quotes.toscrape.com shows the same quotes on / and /js/; /js/ builds them from an inline
    // `var data`, and /scroll fetches them by XHR.
    const shown = visibleText(fixture("quotes-page-1.html"));
    expect(pageShare(fixture("quotes-js.html"), shown)).toBeGreaterThan(0.9);
    expect(pageShare(fixture("quotes-scroll.html"), shown)).toBeLessThan(0.1);
    expect(pageShare(booksList, visibleText(booksList))).toBe(1);
    // A tab that shows too little to tell.
    expect(pageShare(booksList, "Books to Scrape")).toBeUndefined();
  });
});

describe("op-inputs", () => {
  it("keeps the request's query, a JSON or form body and its safe headers", () => {
    expect(
      requestOf(
        entry({
          url: "https://a.example/api/search?q=graphs&page=2#top",
          method: "POST",
          requestHeaders: {
            "Content-Type": "application/json",
            Cookie: "sid=1",
            Accept: "application/json",
            "User-Agent": "x",
          },
          requestBody: '{"filters":{"tag":"ml"}}',
        }),
      ),
    ).toEqual({
      method: "POST",
      url: "https://a.example/api/search",
      query: { q: "graphs", page: "2" },
      headers: { "content-type": "application/json", accept: "application/json" },
      body: { filters: { tag: "ml" } },
    });
    const form = requestOf(
      entry({
        url: "https://a.example/f",
        method: "POST",
        requestHeaders: { "content-type": "application/x-www-form-urlencoded" },
        requestBody: "author=Albert+Einstein&tag=x",
      }),
    );
    expect(form.body).toEqual({ author: "Albert Einstein", tag: "x" });
  });

  it("makes each --<name> sample an input where it sits, a page with a default", () => {
    const named = nameInputs({
      request: { url: "https://books.toscrape.com/catalogue/page-2.html" },
      samples: { page: "2" },
    });
    expect(named.request).toEqual({
      url: "https://books.toscrape.com/catalogue/page-{{page}}.html",
    });
    expect(named.args).toEqual({ page: { default: 2, example: 2 } });
    expect(named.paging).toEqual({ name: "page", next: "+1" });
    const missing = nameInputs({ request: { url: "https://a.example/x" }, samples: { tag: "ml" } });
    expect(missing.args).toEqual({});
    expect(missing.warnings).toEqual([
      "--tag's value ml isn't in the picked request, so it is no input",
    ]);
  });

  it("keeps leading zeros in a captured paging input", () => {
    const named = nameInputs({
      request: { url: "https://a.example/s", query: { from: "0012" } },
    });
    expect(named.request.query).toEqual({ from: "{{from}}" });
    expect(named.args).toEqual({ from: { default: "0012", example: "0012" } });
  });

  it("puts a sample only where the hook URL wrote {{name}} when the pick is that URL", () => {
    const named = nameInputs({
      request: { url: "https://a.example/list", query: { page: "2", size: "2" } },
      samples: { page: "2" },
      template: "https://a.example/list?page={{page}}&size=2",
    });
    expect(named.request.query).toEqual({ page: "{{page}}", size: "2" });
    const elsewhere = nameInputs({
      request: { url: "https://a.example/api", query: { p: "2", size: "2" } },
      samples: { page: "2" },
      template: "https://a.example/list?page={{page}}",
    });
    expect(elsewhere.request.query).toEqual({ p: "{{page}}", size: "{{page}}" });
  });

  it("keeps every value of a repeated query key, and sends them all", () => {
    const request = requestOf(entry({ url: "https://a.example/s?tag=a&tag=b&q=x" }));
    expect(request.query).toEqual({ tag: ["a", "b"], q: "x" });
    const named = nameInputs({ request, samples: { tag: "b" } });
    expect(named.request.query).toEqual({ tag: ["a", "{{tag}}"], q: "{{query}}" });
    expect(renderRequest(named.request, { args: { tag: "c", query: "y" }, env: {} }).url).toBe(
      "https://a.example/s?tag=a&tag=c&q=y",
    );
  });

  it("names a search key query, a paging key page and a page-N segment page", () => {
    const named = nameInputs({
      request: { url: "https://a.example/search", query: { q: "python", page: "3", lang: "en" } },
    });
    expect(named.request.query).toEqual({ q: "{{query}}", page: "{{page}}", lang: "en" });
    expect(named.args).toEqual({
      query: { required: true, example: "python" },
      page: { default: 3, example: 3 },
    });
    expect(
      nameInputs({ request: { url: "https://books.toscrape.com/catalogue/page-7.html" } }).request
        .url,
    ).toBe("https://books.toscrape.com/catalogue/page-{{page}}.html");
    expect(
      nameInputs({ request: { url: "https://a.example/s", query: { start: "40" } } }).paging,
    ).toEqual({ name: "start", next: "+count" });
  });

  it("names an id-like path segment after the word before it, and calls the page a detail", () => {
    const abs = nameInputs({ request: { url: "https://arxiv.org/abs/2101.10010" } });
    expect(abs.request.url).toBe("https://arxiv.org/abs/{{abs_id}}");
    expect(abs.args).toEqual({ abs_id: { required: true, example: "2101.10010" } });
    expect(abs.detail).toBe(true);
    const book = nameInputs({
      request: { url: "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html" },
    });
    expect(book.request.url).toBe(
      "https://books.toscrape.com/catalogue/{{catalogue_id}}/index.html",
    );
    const list = nameInputs({ request: { url: "https://arxiv.org/list/cs.CL/recent" } });
    expect(list).toMatchObject({ args: {}, detail: false });
  });

  it("makes a typed value an input named after its key", () => {
    const named = nameInputs({
      request: {
        method: "POST",
        url: "https://quotes.toscrape.com/filter.aspx",
        body: { author: "Albert Einstein", tag: "----------" },
      },
      typed: ["Albert Einstein"],
    });
    expect(named.request.body).toEqual({ author: "{{author}}", tag: "----------" });
    expect(named.args).toEqual({ author: { required: true, example: "Albert Einstein" } });
    const searched = nameInputs({
      request: { url: "https://a.example/find", query: { kw: "rust lang" } },
      typed: ["rust lang"],
    });
    expect(searched.request.query).toEqual({ kw: "{{kw}}" });
  });

  it("catches secret names in any spelling, keeps a repeated form field, and saves a secret-named wrapper", () => {
    const { validateOp } = require("../../native/playbooks.cjs");
    const body = {
      "user[password]": "hunter2",
      newPassword: "n3w",
      clientSecret: "cs",
      csrfToken: "ct",
      custname: "Ada",
      keyword: "pizza",
      monkey: "m",
      passenger: "p",
      key: "theme",
      topping: ["bacon", "cheese"],
    };
    const named = nameInputs({ request: { method: "POST", url: "https://a.example/o", body } });
    expect(Object.keys(named.args).sort()).toEqual([
      "client_secret",
      "csrf_token",
      "new_password",
      "user_password",
    ]);
    for (const spec of Object.values(named.args)) {
      expect(spec).toEqual({ required: true });
    }
    expect(named.request.body).toMatchObject({
      custname: "Ada",
      keyword: "pizza",
      monkey: "m",
      passenger: "p",
      key: "theme",
    });
    expect(JSON.stringify(named)).not.toMatch(/hunter2|n3w|"cs"|"ct"/);
    // A trailing number still names a secret (Django's password1, WordPress's pass1).
    const { isSecret } = require("../../native/op-inputs.cjs");
    for (const name of [
      "password1",
      "password2",
      "new_password1",
      "pass1",
      "pass2",
      "newPassword1",
      "Password1",
    ]) {
      expect(isSecret(name)).toBe(true);
    }
    for (const name of ["page2", "custname", "keyword", "address1", "passenger2"]) {
      expect(isSecret(name)).toBe(false);
    }
    // A sample given for a secret is never kept.
    const sampled = nameInputs({
      request: { method: "POST", url: "https://a.example/o", body: { pw: "s3cret" } },
      samples: { password: "s3cret" },
    });
    expect(sampled.args.password).toEqual({ required: true });
    // A read keeps its query as it is; the rule is for writes.
    const read = nameInputs({
      request: { url: "https://a.example/s", query: { token: "t", key: "theme" } },
    });
    expect(read).toMatchObject({ args: {}, request: { query: { token: "t", key: "theme" } } });
    const form = requestOf(
      entry({
        url: "https://a.example/o",
        method: "POST",
        requestHeaders: { "Content-Type": "application/x-www-form-urlencoded" },
        requestBody: "size=large&topping=bacon&topping=cheese",
      }),
    );
    expect(form.body).toEqual({ size: "large", topping: ["bacon", "cheese"] });
    expect(renderRequest(form, { args: {}, env: {} }).body).toBe(
      "size=large&topping=bacon&topping=cheese",
    );
    const wrapped = nameInputs({
      request: {
        method: "POST",
        url: "https://a.example/login",
        body: { session: { email: "a@b.c", password: "pw" } },
      },
    });
    expect(wrapped.request.body).toEqual({ session: { email: "a@b.c", password: "{{password}}" } });
    expect(() =>
      validateOp({ id: "login", args: wrapped.args, request: wrapped.request }, {}),
    ).not.toThrow();
  });

  it("makes a secret-named body or query field a required input with no stored value", () => {
    const named = nameInputs({
      request: {
        method: "POST",
        url: "https://a.example/login",
        query: { api_key: "k-123", lang: "en" },
        body: { user: "ada", password: "hunter2", csrf_token: "t0k", nested: { secret: "s" } },
      },
      typed: ["ada", "hunter2"],
      samples: { lang: "en" },
    });
    expect(named.request.body).toEqual({
      user: "{{user}}",
      password: "{{password}}",
      csrf_token: "{{csrf_token}}",
      nested: { secret: "{{secret}}" },
    });
    expect(named.request.query).toEqual({ api_key: "{{api_key}}", lang: "{{lang}}" });
    for (const name of ["password", "csrf_token", "secret", "api_key"]) {
      expect(named.args[name]).toEqual({ required: true });
    }
    expect(named.args.user).toEqual({ required: true, example: "ada" });
    expect(JSON.stringify(named)).not.toMatch(/hunter2|k-123|t0k/);
  });
});

describe("op-infer", () => {
  // The extract an inference writes reads its own response back through the runner's reader.
  const infer = (body: string, url: string, options: Record<string, unknown> = {}) => {
    const response = {
      body,
      url,
      contentType: body.trim().startsWith("{") ? "application/json" : "text/html",
    };
    const found = inferResponse(response, options);
    return { ...found, read: readResponse(response, found.extract) };
  };

  it("reads a book listing: the repeated item with a link, its title attribute and classed fields", () => {
    const found = infer(booksList, "https://books.toscrape.com/catalogue/page-1.html");
    expect(found.extract).toEqual({
      records: "article.product_pod",
      fields: {
        title: "h3 a@title",
        url: "h3 a@href",
        star_rating: {
          selector: ".star-rating@class",
          match: "(?:^|\\s)(?!star-rating(?:\\s|$))(\\S+)",
        },
        price_color: ".price_color",
      },
    });
    expect(found.count).toBe(3);
    expect(found.read[0]).toEqual({
      title: "A Light in the Attic",
      url: "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html",
      star_rating: "Three",
      price_color: "£51.77",
    });
    expect(keyFields(found)).toEqual(["title", "url"]);
  });

  it("reads a book's detail page: meta, heading, the price beside it and labelled cells", () => {
    const found = infer(
      booksDetail,
      "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html",
      { detail: true },
    );
    expect(found.count).toBeNull();
    expect(found.extract.records).toBeUndefined();
    expect(found.extract.fields).toMatchObject({
      title: "h1",
      price_color: ".product_main .price_color",
      upc: "table.table-striped tr:nth-child(1) td",
    });
    expect(found.read).toMatchObject({
      title: "A Light in the Attic",
      price_color: "£51.77",
      upc: "a897fe39b1053632",
    });
  });

  it("reads a quotes page's HTML, the quotes API's JSON and the data its /js/ page embeds", () => {
    const html = infer(quotesPage, "https://quotes.toscrape.com/");
    expect(html.extract.records).toBe("div.quote");
    expect(html.extract.fields).toMatchObject({ text: ".text", author: ".author" });
    expect(html.read[0]).toMatchObject({ author: "Albert Einstein" });

    const api = infer(quotesApi, "https://quotes.toscrape.com/api/quotes?page=1");
    expect(api.extract).toEqual({
      records: "$.quotes",
      fields: {
        author_name: "author.name",
        author_goodreads_link: "author.goodreads_link",
        author_slug: "author.slug",
        tags: "tags",
        text: "text",
      },
    });
    expect(api.count).toBe(10);
    expect(api.read[0]).toMatchObject({
      author_name: "Albert Einstein",
      tags: ["change", "deep-thoughts", "thinking", "world"],
    });
    expect(keyFields(api)).toEqual(["text", "author_name"]);

    const embedded = infer(quotesJs, "https://quotes.toscrape.com/js/");
    expect(embedded.extract).toMatchObject({ in: "js:data", records: "$" });
    expect(embedded.count).toBe(10);
    expect(embedded.read[0]).toMatchObject({ author_name: "Albert Einstein" });
  });

  it("reads arXiv's dt/dd listing as one record per dt, its dd read through + dd", () => {
    const found = infer(arxivList, "https://arxiv.org/list/cs.CL/recent");
    expect(found.extract.records).toBe("dl#articles > dt");
    expect(found.extract.fields).toMatchObject({
      url: 'a[title="Abstract"]@href',
      id: 'a[title="Abstract"]@id',
      title: "+ dd .list-title",
      authors: "+ dd .list-authors",
    });
    expect(found.count).toBe(4);
    expect(found.read).toHaveLength(4);
    for (const record of found.read) {
      expect(Object.keys(record)).toEqual(expect.arrayContaining(["id", "url", "title"]));
    }
    expect(found.read[0]).toMatchObject({
      url: "https://arxiv.org/abs/2611.23218",
      id: "2611.23218",
      title: expect.stringContaining("What Does a Bias Head Measure?"),
    });
    expect(found.read[3]).toMatchObject({
      id: "2611.23158",
      authors: expect.stringContaining("Nikit Srivastava"),
    });
    expect(keyFields(found)).toEqual(["title", "url"]);
  });

  // A page whose list sits in `depth` plain divs.
  const nested = (depth: number, list: string) =>
    `<html><body><h1>Shop</h1>${"<div>".repeat(depth)}${list}${"</div>".repeat(depth)}</body></html>`;
  const times = (count: number, item: (n: number) => string) =>
    Array.from({ length: count }, (_, index) => item(index + 1)).join("");
  const cards = times(
    10,
    (n) =>
      `<li class="card"><a class="name" href="/p/${n}">Mug ${n}</a><b class="price">$${n}</b></li>`,
  );

  it.each([5, 10])("reads a list inside %i plain divs, not the divs around it", (depth) => {
    const products = infer(nested(depth, `<ul>${cards}</ul>`), "https://shop.example/");
    expect(products).toMatchObject({ count: 10, extract: { records: "li.card" } });
    expect(products.read[9]).toMatchObject({ url: "https://shop.example/p/10", price: "$10" });

    const links = infer(
      nested(
        depth,
        times(30, (n) => `<a href="/l/${n}">Link ${n}</a>`),
      ),
      "https://shop.example/",
    );
    expect(links).toMatchObject({ count: 30, extract: { records: "div > a" } });

    // The items are plain divs too, so only their path tells them from the wrappers.
    const rows = infer(
      nested(
        depth,
        times(30, (n) => `<div><a href="/r/${n}">Row ${n}</a><i>new</i></div>`),
      ),
      "https://shop.example/",
    );
    expect(rows.count).toBe(30);
    expect(rows.read[0]).toEqual({ url: "https://shop.example/r/1", title: "Row 1" });
  });

  it("reads a blog's posts, not the menu whose grids sit inside each other's plain divs", () => {
    const link = (n: number) => `<a href="/m/${n}"><b>Tool ${n}</b><i>About tool ${n}</i></a>`;
    const column = `<div>${times(2, link)}</div>`;
    const menu = `<div class="grid"><div><div class="grid">${column}${column}</div></div></div>`;
    const post = (n: number) =>
      `<a class="post" href="/blog/${n}"><h2>Post ${n}</h2><p class="date">May ${n}</p></a>`;
    const page = `<html><body><h1>Blog</h1><nav>${menu.repeat(3)}</nav><main>${times(13, post)}</main></body></html>`;
    const found = infer(page, "https://blog.example/");
    expect(found).toMatchObject({ count: 13, extract: { records: "a.post" } });
    expect(found.read[12]).toEqual({
      title: "Post 13",
      url: "https://blog.example/blog/13",
      date: "May 13",
    });
  });

  it("keeps every comment of a thread and every node of a tree, replies inside them included", () => {
    const nav = `<nav>${times(40, (n) => `<a class="tab" href="/t/${n}">Tab ${n}</a>`)}</nav>`;
    const own = (n: number) =>
      `<a class="who" href="/u/${n}">user${n}</a><p class="said">Reply ${n}</p>`;
    // Each comment holds one reply, eight deep.
    let thread = "";
    for (let n = 8; n > 0; n--) {
      thread = `<div class="comment">${own(n)}${thread}</div>`;
    }
    const comments = infer(`<html><body>${nav}${thread}</body></html>`, "https://forum.example/");
    expect(comments).toMatchObject({ count: 8, extract: { records: "div.comment" } });
    expect(comments.read[7]).toMatchObject({ url: "https://forum.example/u/8", said: "Reply 8" });

    // The first comment's reply has a longer name than its own.
    const say = (name: string, more = "") =>
      `<div class="comment"><a class="who" href="/u/${name}">${name}</a><p class="said">Hi from ${name}</p>${more}</div>`;
    const talk = say("al", say("alexandra")) + say("bo") + say("cy", say("di"));
    const replies = infer(`<html><body>${talk}${nav}</body></html>`, "https://forum.example/");
    expect(replies.read.map((comment: { url: string }) => comment.url.split("/u/")[1])).toEqual([
      "al",
      "alexandra",
      "bo",
      "cy",
      "di",
    ]);

    let tree = "";
    for (let n = 8; n > 0; n--) {
      tree = `<li>${own(n)}${tree && `<ul>${tree}</ul>`}</li>`;
    }
    const nodes = infer(
      `<html><body>${nav}<ul>${tree}</ul></body></html>`,
      "https://docs.example/",
    );
    expect(nodes).toMatchObject({ count: 8, extract: { records: "ul > li" } });

    // Branches with no label of their own: each <li> holds only the list below it.
    const leaves = (at: number) =>
      `<ul>${times(3, (n) => `<li><a href="/n/${at}/${n}">Node ${at}.${n}</a></li>`)}</ul>`;
    const bare = `<ul>${times(4, (n) => `<li>${leaves(n)}</li>`)}</ul>`;
    const menu = times(10, (n) => `<a class="tab" href="/t/${n}">Tab ${n}</a>`);
    const unlabelled = infer(`<html><body>${menu}${bare}</body></html>`, "https://docs.example/");
    expect(unlabelled).toMatchObject({ count: 16, extract: { records: "ul > li" } });
  });

  const shop = "https://shop.example/";
  // Four rich items, fewer than the links of any menu below.
  const mugs = times(
    4,
    (n) =>
      `<li class="card"><h3><a href="/p/${n}">Mug ${n}</a></h3><b class="price">$${n}</b><i class="size">${n} cl</i></li>`,
  );
  const links = (count: number) =>
    times(count, (n) => `<li><a class="entry" href="/m/${n}">Entry ${n}</a></li>`);

  it.each([
    ["nav", (list: string) => `<nav>${list}</nav>`],
    ["footer", (list: string) => `<footer>${list}</footer>`],
    ["aside", (list: string) => `<aside>${list}</aside>`],
    [
      "details",
      (list: string) => `<details class="select-menu"><summary>Language</summary>${list}</details>`,
    ],
    ["role", (list: string) => `<div role="navigation">${list}</div>`],
    ["class", (list: string) => `<div class="site-nav">${list}</div>`],
    ["id", (list: string) => `<div id="mainSidebar">${list}</div>`],
  ])("picks a page's own list over a longer menu, marked by its %s", (_, menu) => {
    const list = `<ul>${links(200)}</ul>`;
    const found = infer(`<body>${menu(list)}<main><ul>${mugs}</ul></main></body>`, shop);
    expect(found).toMatchObject({ count: 4, extract: { records: "li.card" } });
    expect(found.doubt).toBeUndefined();
    expect(found.read[0]).toMatchObject({ title: "Mug 1", url: "https://shop.example/p/1" });
  });

  it("keeps a menu when the page has no other list, and marks the doubt", () => {
    const found = infer(`<body><nav><ul>${links(9)}</ul></nav><p>Loading</p></body>`, shop);
    expect(found).toMatchObject({ count: 9, extract: { records: "a.entry" }, doubt: "menu" });
  });

  const plain = `<div>${times(10, (n) => `<p><a href="/l/${n}">L${n}</a></p>`)}</div>`;
  it.each([
    ["a layout named after its sidebar", '<div id="content-sidebar-wrap">', "</div>"],
    ["a layout with a sidebar's name first", '<div class="sidebar-layout">', "</div>"],
    ["a tab named after its menu", '<div id="nav-home" role="tabpanel">', "</div>"],
    ["a menu of real items in a details", '<details class="menu-section">', "</details>"],
    [
      "a main part named after its sidebar",
      '<section class="right-sidebar" role="main">',
      "</section>",
    ],
    ["an open details", "<details open><summary>Mugs</summary>", "</details>"],
    ["a closed details", "<details><summary>Mugs</summary>", "</details>"],
  ])("reads the page's own list inside %s", (_, before, after) => {
    const found = infer(`<body>${before}<ul>${mugs}</ul>${after}${plain}</body>`, shop);
    expect(found).toMatchObject({ count: 4, extract: { records: "li.card" } });
    expect(found.doubt).toBeUndefined();
  });

  it.each(["name", "product-name"])(
    "reads products named by a class called %s, linked by their picture",
    (name) => {
      const product = (n: number) =>
        `<div class="card"><a href="/p/${n}"><img src="/${n}.jpg"></a><p class="${name}">Mug ${n}</p><p class="price">$${n}</p></div>`;
      const found = infer(`<body>${times(6, product)}${plain}</body>`, shop);
      expect(found).toMatchObject({ count: 6, extract: { records: "div.card" } });
      expect(found.read[5]).toMatchObject({ [name.replace("-", "_")]: "Mug 6", price: "$6" });
    },
  );

  it("ends soon on a large page with no group to read", () => {
    const box = (n: number) =>
      `<div class="g${n}">${times(5, (at) => `<p><a class="z${n}_${at}" href="/${n}/${at}">A</a> note</p>`)}<p class="k${n}">x</p></div>`;
    const started = Date.now();
    infer(
      `<html><head><title>x</title><meta name="description" content="x"></head><body>${times(1500, box)}</body></html>`,
      shop,
    );
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it.each([
    'class="container has-sidebar"',
    'class="with_footer"',
    'id="noNav"',
    'id="content-sidebar-wrap"',
  ])("reads posts in a small layout (%s) over an unrelated list of links", (layout) => {
    const posts = times(
      10,
      (n) => `<article><h2><a href="/p/${n}">Post ${n}</a></h2><time>Dec ${n}</time></article>`,
    );
    const found = infer(
      `<body><div ${layout}>${posts}</div><p>${"x".repeat(1150)}</p><ul class="menu">${links(5)}</ul></body>`,
      shop,
    );
    expect(found.count).toBe(10);
    expect(found.read[9]).toMatchObject({ title: "Post 10", url: "https://shop.example/p/10" });
    expect(found.doubt).toBeUndefined();
  });

  it.each(['class="content sidebar"', 'id="no" class="nav"', 'class="has-sidebar site-nav"'])(
    "keeps a separate menu name in %s",
    (attributes) => {
      const found = infer(
        `<body><div ${attributes}><ul>${links(9)}</ul></div><main>Loading</main></body>`,
        shop,
      );
      expect(found).toMatchObject({ count: 9, doubt: "menu" });
    },
  );

  it("does not take a layout named after its sidebar for a menu", () => {
    const found = infer(
      `<body><div class="with-sidebar"><nav><ul>${links(200)}</ul></nav><main><ul>${mugs}</ul></main></div></body>`,
      shop,
    );
    expect(found).toMatchObject({ count: 4, extract: { records: "li.card" } });
  });

  it("reads posts whose short selector also matches other links", () => {
    // The posts are `div > a`, and so are the two links above them.
    const post = (n: number) =>
      `<div><a href="/post/${n}"><p class="when">May ${n}</p><p class="what">Post ${n}</p></a></div>`;
    const found = infer(
      `<body><div><a class="feed" href="/rss">RSS</a><a class="us" href="/about">About</a></div><section class="posts">${times(6, post)}</section></body>`,
      shop,
    );
    expect(found.count).toBe(6);
    expect(found.read[5]).toMatchObject({ url: "https://shop.example/post/6", what: "Post 6" });
  });

  it("tries the next group when no selector finds just the best one", () => {
    // Each cell's font holds a link and a note; the fonts with a class hold only text.
    const cell = (n: number) => `<td><font><a href="/e/${n}">Essay ${n}</a> (new)</font></td>`;
    const found = infer(
      `<body><table><tr><td><font class="big">Essays</font></td><td><font class="small">By year</font></td>${times(8, cell)}</tr></table></body>`,
      shop,
    );
    expect(found.count).toBe(8);
    expect(found.read[7]).toEqual({ url: "https://shop.example/e/8", title: "Essay 8" });
  });

  it("reads a record split over two table rows as one", () => {
    // The second row holds more text than the first; the last record has no score.
    const story = (n: number) => `<tr class="story" id="s${n}">
      <td class="title"><i class="rank">${n}.</i></td>
      <td class="title"><b class="line"><a href="/s/${n}">Story ${n}</a></b></td></tr>
      <tr><td colspan="1"></td><td class="under"><span class="subline">${n < 6 ? `<b class="score">${n} points</b>` : ""}
        by <a class="who" href="/u/${n}">user${n}</a> <i class="age">${n} hours ago</i> <a href="/s/${n}/talk">${n} comments</a></span></td></tr>
      <tr class="gap"></tr>`;
    const found = infer(`<body><table>${times(6, story)}</table></body>`, shop);
    expect(found).toMatchObject({ count: 6, extract: { records: "tr.story" } });
    expect(found.read[0]).toMatchObject({
      id: "s1",
      title: "Story 1",
      url: "https://shop.example/s/1",
      score: "1 points",
      age: "1 hours ago",
    });
    expect(found.read[5]).toMatchObject({ title: "Story 6", age: "6 hours ago" });
    expect(found.read[5].score).toBeUndefined();
  });

  it.each(["", ' class="first"'])(
    "does not join rows that alternate between two classes%s",
    (extra) => {
      const row = (n: number) =>
        `<tr class="${n % 2 ? "odd" : "even"}"><td${n === 1 ? extra : ""}><a href="/f/${n}">file${n}</a></td><td><span class="size">${n} KB</span></td><td>May ${n}</td></tr>`;
      const found = infer(`<body><table>${times(30, row)}</table></body>`, shop);
      expect(JSON.stringify(found.extract)).not.toContain("+ tr");
      for (const file of found.read) {
        expect(file.size).toBe(`${file.title.replace("file", "")} KB`);
      }
    },
  );

  it("reads the entries of a list boxed by letter, not the boxes", () => {
    const letter = (n: number) =>
      `<div class="letter"><h3>${String.fromCharCode(64 + n)}</h3><ul>${times(3, (at) => `<li><a href="/w/${n}/${at}">Word ${n}.${at}</a></li>`)}</ul></div>`;
    const found = infer(`<body><h1>Words</h1>${times(8, letter)}</body>`, shop);
    expect(found.count).toBe(24);
    expect(found.read[23]).toEqual({ url: "https://shop.example/w/8/3", title: "Word 8.3" });
  });

  it("reads posts rather than their tags, and posts rather than the rows that hold two", () => {
    const tags = (n: number) =>
      times(13, (at) => `<a class="tag" href="/t/${n}-${at}">tag ${at}</a>`);
    const post = (n: number, more = "") =>
      `<article class="post"><h2><a href="/a/${n}">Post ${n}</a></h2><p class="by">Ada ${n}</p><p class="on">May ${n}</p>${more}</article>`;
    const tagged = infer(`<body>${times(10, (n) => post(n, tags(n)))}</body>`, shop);
    expect(tagged).toMatchObject({ count: 10, extract: { records: "article.post" } });

    const pairs = times(5, (n) => `<div class="row">${post(2 * n - 1)}${post(2 * n)}</div>`);
    const rows = infer(`<body>${pairs}</body>`, shop);
    expect(rows).toMatchObject({ count: 10, extract: { records: "article.post" } });
  });

  it("reads every post when some have one more class, titled by the highest heading", () => {
    const post = (n: number) =>
      `<article class="post${n % 4 ? "" : " pinned"}"><h3 class="kind"><a href="/k/${n % 2}">Kind ${n % 2}</a></h3><h2 class="name"><a href="/a/${n}">Post ${n}</a></h2><p class="on">May ${n}</p></article>`;
    const found = infer(`<body>${times(12, post)}</body>`, shop);
    expect(found).toMatchObject({ count: 12, extract: { records: "article.post" } });
    expect(found.read[3]).toMatchObject({ title: "Post 4", url: "https://shop.example/a/4" });
  });

  it("marks a page with no list, unless its URL names one item", () => {
    const page = "<html><body><h1>Library</h1><p>Loading</p></body></html>";
    expect(infer(page, shop)).toMatchObject({ count: null, doubt: "page" });
    expect(infer(page, "https://shop.example/p/1000", { detail: true }).doubt).toBeUndefined();
  });

  it("reads a list 2,000 elements deep in seconds", () => {
    const found = infer(nested(2000, `<ul>${cards}</ul>`), "https://shop.example/");
    expect(found).toMatchObject({ count: 10, extract: { records: "li.card" } });
  });

  it("reads an arXiv abstract page from its citation meta tags and own heading", () => {
    const found = infer(arxivAbs, "https://arxiv.org/abs/2101.10010", { detail: true });
    expect(found.extract.fields).toMatchObject({
      title: 'meta[name="citation_title"]@content',
      author: 'meta[name="citation_author"]@content[]',
      heading: "h1.title",
    });
    expect(found.read.title).toBe("The First Fermi-LAT Solar Flare Catalog");
    expect(found.read.author[0]).toBe("Ajello, M.");
  });

  it("returns nothing when a response holds no records or fields", () => {
    expect(
      inferResponse({ body: "<html><body></body></html>", url: "https://a.example/" }, {}),
    ).toBeUndefined();
    expect(
      inferResponse(
        {
          body: '{"origin":"1.2.3.4"}',
          url: "https://a.example/ip",
          contentType: "application/json",
        },
        {},
      ),
    ).toEqual({
      extract: { fields: { origin: "origin" } },
      count: null,
    });
  });
});
