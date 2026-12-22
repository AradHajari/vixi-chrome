import { describe, expect, it } from "vitest";
import { TabLog } from "../src/background/tools/logs";

/** A tab's network log with a clock of its own. */
function tab() {
  let now = 1000;
  const log = new TabLog(() => now);
  let ids = 0;
  const start = (url: string, o: { method?: string; type?: string } = {}) => {
    const requestId = String(++ids);
    log.onEvent("Network.requestWillBeSent", {
      requestId,
      type: o.type ?? "Fetch",
      timestamp: now / 1000,
      request: { url, method: o.method ?? "GET" },
    });
    return requestId;
  };
  /** The request goes on to another address. */
  const redirect = (requestId: string, url: string) =>
    log.onEvent("Network.requestWillBeSent", {
      requestId,
      type: "Fetch",
      redirectResponse: { status: 302 },
      request: { url, method: "GET" },
    });
  const answer = (requestId: string, status = 200, mimeType = "application/json") =>
    log.onEvent("Network.responseReceived", { requestId, response: { status, mimeType } });
  const finish = (requestId: string, encodedDataLength = 100) =>
    log.onEvent("Network.loadingFinished", {
      requestId,
      encodedDataLength,
      timestamp: now / 1000,
    });
  const fail = (requestId: string, errorText: string, canceled = false) =>
    log.onEvent("Network.loadingFailed", { requestId, errorText, canceled });
  log.onEvent("Page.frameNavigated", { frame: { id: "F", url: "https://shop.test/orders" } });
  return { log, start, redirect, answer, finish, fail, pass: (ms: number) => void (now += ms) };
}

describe("what the page is waiting for", () => {
  it("is the answers it asked for, not pictures, and only those asked for since", () => {
    const { log, start, finish } = tab();
    start("https://shop.test/api/old");
    const since = log.lastSeq;
    const save = start("https://shop.test/api/orders?draft=1", { method: "POST" });
    start("https://shop.test/logo.png", { type: "Image" });
    expect(log.waitingFor(since)).toEqual(["POST /api/orders"]);
    expect(log.waitingFor()).toHaveLength(2);
    finish(save);
    expect(log.waitingFor(since)).toEqual([]);
  });

  it("is never a stream or a long poll, once one has been seen not to end", () => {
    const { log, start, answer, pass } = tab();
    answer(start("https://shop.test/events"), 200, "text/event-stream");
    expect(log.waitingFor()).toEqual([]);
    start("https://shop.test/poll?n=1");
    expect(log.waitingFor()).toEqual(["GET /poll"]);
    pass(3100);
    expect(log.waitingFor()).toEqual([]);
    start("https://shop.test/poll?n=2"); // the next one is known from the start
    expect(log.waitingFor()).toEqual([]);
  });

  it("is a slow request again after it has ended", () => {
    const { log, start, finish, pass } = tab();
    const slow = start("https://shop.test/api/report");
    pass(5000);
    expect(log.waitingFor()).toEqual([]);
    finish(slow);
    start("https://shop.test/api/report");
    expect(log.waitingFor()).toEqual(["GET /api/report"]);
  });

  it("ends with a redirect to an address that is never shown", () => {
    const { log, start, redirect } = tab();
    redirect(start("https://shop.test/go"), "http://169.254.169.254/latest/meta-data/");
    expect(log.waitingFor()).toEqual([]);
    expect(log.inflight.size).toBe(0);
    expect(log.networkQuery().requests).toEqual([expect.stringMatching(/shop\.test\/go 302/)]);
  });

  it("counts answers the page has yet to show, not those that came with the document", () => {
    const { log, start, finish, pass } = tab();
    finish(start("https://shop.test/app.js", { type: "Script" }));
    log.onEvent("Page.domContentEventFired", {});
    expect(log.lastAnswerAt).toBe(0);
    pass(500);
    finish(start("https://shop.test/api/orders"));
    expect(log.lastAnswerAt).toBe(1500);
  });

  it("keeps the request for the document itself when the page changes, and drops the old page's", () => {
    const { log, start, finish } = tab();
    start("https://shop.test/api/orders");
    const id = start("https://shop.test/new", { type: "Document" });
    log.onEvent("Page.frameNavigated", {
      frame: { id: "F", loaderId: id, url: "https://shop.test/new" },
    });
    expect(log.waitingFor()).toEqual(["GET /new"]);
    finish(id);
    expect(log.waitingFor()).toEqual([]);
    expect(log.networkQuery().total).toBe(1);
  });
});

describe("what went wrong after an action", () => {
  it("names what the site refused, without the query, and leaves out what is not its failure", () => {
    const { log, start, answer, finish, fail } = tab();
    const before = start("https://shop.test/api/early");
    answer(before, 500);
    const since = log.lastSeq;
    const bad = start("https://shop.test/api/orders?token=SECRET", { method: "POST" });
    answer(bad, 422);
    finish(bad);
    fail(start("https://shop.test/api/search"), "net::ERR_ABORTED", true); // typed on: the page gave it up
    fail(start("https://ads.test/track"), "net::ERR_BLOCKED_BY_CLIENT"); // an ad blocker
    fail(start("https://api.test/v1/rates"), "net::ERR_NAME_NOT_RESOLVED");
    answer(start("https://shop.test/missing.png", { type: "Image" }), 404);
    expect(log.failures(since)).toEqual([
      "POST /api/orders 422",
      "GET https://api.test/v1/rates net::ERR_NAME_NOT_RESOLVED",
    ]);
  });
});

describe("the list of requests", () => {
  it("is one line each, equal ones together, without preflights and secrets", () => {
    const { log, start, answer, finish, pass } = tab();
    const get = (url: string, o = {}) => {
      const id = start(url, o);
      answer(id);
      pass(40);
      finish(id, 1234);
    };
    get("https://shop.test/api/orders", { method: "OPTIONS" });
    get("https://shop.test/api/orders");
    get("https://shop.test/api/orders");
    get("https://shop.test/cb?access_token=SECRET");
    const r = log.networkQuery();
    expect(r.requests).toEqual([
      "3 GET https://shop.test/api/orders 200 Fetch 40 ms 1.2 kB ×2",
      "4 GET https://shop.test/cb?access_token=[redacted] 200 Fetch 40 ms 1.2 kB",
    ]);
    expect(r.total).toBe(3);
    expect(log.networkQuery({ method: "options" }).requests).toHaveLength(1);
    expect(log.networkQuery({ since: 3 }).requests).toHaveLength(1);
  });

  it("hides the secrets of what a request sent", () => {
    const { log } = tab();
    const sent = (postData: string, headers = {}) => {
      const request = { url: "https://shop.test/a", method: "POST", postData, headers };
      log.onEvent("Network.requestWillBeSent", { requestId: postData, type: "Fetch", request });
      return log.request(postData)!;
    };
    expect(sent('{"city":"Bern","session":"S3CR3T-1"}').postData).toBe(
      '{"city":"Bern","session":"[redacted]"}',
    );
    expect(sent("key=sk-1234567890abcdefghijkl&n=1").postData).toBe("key=[redacted]&n=1");
    const headers = sent("n=2", { "X-SessionId": "S3CR3T-2", Accept: "*/*" }).requestHeaders;
    expect(headers).toEqual({ "X-SessionId": "[redacted]", Accept: "*/*" });
  });

  it("gives a request's details by its number, and by Chrome's own id", () => {
    const { log, start } = tab();
    const id = start("https://shop.test/a");
    expect(log.request("1")).toBe(log.request(id));
    expect(log.request("99")).toBeUndefined();
  });
});
