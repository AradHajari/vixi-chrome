// What an agent relies on when it acts: the cursor is where the action is, the right element is found and waited for, and
// the answer says what became of it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Result, startSite, startVixi, textOf, until } from "./harness";

let vixi: Awaited<ReturnType<typeof startVixi>>;
let site: Awaited<ReturnType<typeof startSite>>;
let page: Page;
let tab = "";
const json = (r: Result) => JSON.parse(textOf(r)) as Record<string, unknown>;
const act = async (args: Record<string, unknown>) => json(await vixi.ok("chrome_act", args));
const refusal = async (args: Record<string, unknown>) => {
  const r = await vixi.call("chrome_act", args);
  expect(r.isError, textOf(r)).toBe(true);
  return textOf(r);
};
const said = () => page.locator("#out").textContent();

beforeAll(async () => {
  site = await startSite();
  vixi = await startVixi();
});
afterAll(async () => {
  await vixi?.close();
  await site?.close();
});
beforeEach(async () => {
  const url = `${site.origin}/order`;
  if (!page) {
    tab = String(json(await vixi.ok("chrome_open", { url, foreground: true })).tab);
    page = vixi.ctx.pages().find((p) => p.url() === url)!;
  } else await vixi.ok("chrome_navigate", { url });
});

/** Has the page note, at every real event, whether Vixi's cursor is on the element that gets it, and what it says. */
async function watchCursor() {
  const cdp = await vixi.ctx.newCDPSession(page);
  type Node = {
    backendNodeId: number;
    attributes?: string[];
    children?: Node[];
    shadowRoots?: Node[];
  };
  // The overlay's shadow root is closed: only the debugger sees into it.
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as unknown as {
    root: Node;
  };
  const find = (n: Node): number => {
    const cls = n.attributes?.[n.attributes.indexOf("class") + 1] ?? "";
    if (/^cur( |$)/.test(cls)) return n.backendNodeId;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const id = find(c);
      if (id) return id;
    }
    return 0;
  };
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: find(root) });
  await cdp.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function () {
      window.landed = [];
      const note = (e) => {
        if (!e.isTrusted) return;
        const m = new DOMMatrix(getComputedStyle(this).transform);
        const r = e.target.getBoundingClientRect();
        const on = m.e >= r.left - 1 && m.e <= r.right + 1 && m.f >= r.top - 1 && m.f <= r.bottom + 1;
        const shown = Number(getComputedStyle(this).opacity) > 0.9;
        landed.push([e.type, e.target.id || e.target.tagName, on && shown, this.querySelector(".cur-text").textContent]);
      };
      for (const type of ["click", "beforeinput"]) addEventListener(type, note, true);
    }`,
  });
  await cdp.detach();
}
const landed = () => page.evaluate(() => (window as unknown as { landed: unknown[] }).landed);

describe("the cursor", () => {
  it("is on what is clicked and typed into at that moment, and says so", async () => {
    await act({ kind: "click", selector: "#customer" });
    await watchCursor();
    await act({ kind: "type", name: "Code", text: "A" });
    await vixi.ok("chrome_screenshot"); // looking and waiting do not send it away
    await vixi.ok("chrome_batch", {
      steps: [
        { tool: "click", args: { name: "Fragile" } },
        { tool: "wait", args: { ms: 700 } },
        { tool: "type", args: { selector: "#customer", text: "B" } },
        { tool: "click", args: { name: "Edit", near: "Contoso" } },
      ],
    });
    expect(await landed()).toEqual([
      ["beforeinput", "code", true, "Typing in Code"],
      ["click", "fragile", true, "Clicking Fragile"],
      ["beforeinput", "customer", true, "Typing in Customer"],
      ["click", "BUTTON", true, "Clicking Edit"],
    ]);
  });
});

describe("finding the element", () => {
  it("by the words on it, and by what is next to it when several have them", async () => {
    const several = await refusal({ kind: "click", name: "Edit" });
    expect(several).toMatch(/^ambiguous: /);
    expect(several.match(/\be\d+\b/g)!.length).toBeGreaterThanOrEqual(2); // to pick from, without another snapshot
    await act({ kind: "click", name: "Edit", near: "Contoso" });
    expect(await said()).toBe("editing Contoso");
    const none = await refusal({ kind: "click", name: "Delete everything" });
    expect(none).toMatch(/^no_element: /);
  });

  it("in an iframe, and says which one when several match there", async () => {
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.srcdoc = `<h2>One</h2><button onclick="this.textContent='Sent'">Send</button>
        <h2>Two</h2><button onclick="this.textContent='Sent'">Send</button>`;
      frame.style.cssText = "width: 400px; height: 300px";
      document.body.prepend(frame);
    });
    const several = await refusal({ kind: "click", name: "Send" });
    expect(several).toMatch(/^ambiguous: .*\bf\d+:e\d+ under "One"; f\d+:e\d+ under "Two"/);
    await act({ kind: "click", name: "Send", near: "Two" });
    expect(await page.frameLocator("iframe").locator("button").allTextContents()).toEqual([
      "Send",
      "Sent",
    ]);
  });

  it("waits for what covers, disables or brings it, in one call as in a batch", async () => {
    await page.evaluate("cover(900)");
    await act({ kind: "click", name: "Edit", near: "Northwind" });
    expect(await said()).toBe("editing Northwind");
    // The button goes on a moment after there is a customer.
    const saved = await vixi.ok("chrome_batch", {
      steps: [
        { tool: "type", args: { name: "Customer", text: "Ada" } },
        { tool: "click", args: { name: "Save order" } },
      ],
    });
    expect(json(saved).ok).toBe(true);
  });

  it("says what is in the way when that does not go", async () => {
    expect(await refusal({ kind: "click", name: "Save order" })).toMatch(/^disabled: /);
    await page.evaluate("cover()");
    expect(await refusal({ kind: "click", selector: "#customer" })).toMatch(
      /^covered: covered by div#loading/,
    );
  });
});

describe("filling in a form", () => {
  it("sets every kind of field by its label", async () => {
    const fields = [
      { name: "Customer", value: "Ada" },
      { name: "Due date", value: "2030-05-06" },
      { name: "Country", value: "Canada" },
      { name: "Carrier", value: "Sea" },
      { name: "City", value: "Montreal" },
      { name: "Size", value: "Large" },
      { name: "Fragile", value: "true" },
    ];
    expect(await act({ kind: "fill", fields })).toMatchObject({ filled: 7 });
    expect(
      await page.evaluate(() => {
        const at = (id: string) => document.getElementById(id) as HTMLInputElement;
        return [
          ...["customer", "due", "country"].map((id) => at(id).value),
          at("carrier").textContent!.trim(),
          at("city").dataset.picked,
          at("large").checked,
          at("fragile").checked,
        ];
      }),
    ).toEqual(["Ada", "2030-05-06", "ca", "Sea", "Montreal", true, true]);
  });

  it("goes on after a field it cannot fill, and says which one and why", async () => {
    const error = await refusal({
      kind: "fill",
      fields: [
        { name: "Colour", value: "red" },
        { name: "Customer", value: "Ada" },
        { name: "Code", value: "ABCDEF" },
      ],
    });
    expect(error).toMatch(/not filled: "Colour": .*Filled: Customer, Code/);
    // What a field made of the text is news.
    const code = await act({ kind: "fill", fields: [{ name: "Code", value: "ABCDEF" }] });
    expect(code.notes).toEqual({ Code: 'holds "ABCD"' });
  });
});

describe("controls that are drawn by the page", () => {
  const shows = (id: string) => page.locator(`#${id} span`).first().textContent();
  beforeEach(async () => {
    await vixi.ok("chrome_navigate", { url: `${site.origin}/widgets` });
  });

  it("picks from lists however they are built, also a row that is not drawn yet", async () => {
    await act({ kind: "select", name: "Colour", label: "Green" });
    await act({ kind: "select", name: "City", label: "Kyoto 60" });
    await act({ kind: "select", name: "Food", label: "Pizza" });
    expect(await Promise.all(["dot", "covered", "inside"].map(shows))).toEqual([
      "Green",
      "Kyoto 60",
      "Pizza",
    ]);
    expect(await page.title()).toBe("Fixture widgets"); // not the button with the same words
  });

  it("says what a list has when the option is not in it, and closes it without that being the user", async () => {
    const error = await refusal({ kind: "select", name: "Toppings", label: "Ham" });
    expect(error).toBe('no_element: no option "Ham". The list has: Onion, Olive, Basil');
    expect(await page.locator(".popup").count()).toBe(0);
    expect(textOf(await vixi.ok("chrome_snapshot"))).not.toContain("user_activity");
  });

  it("picks several, and fills in a date made of parts", async () => {
    const fields = [
      { name: "Toppings", values: ["Onion", "Basil"] },
      { name: "Start", value: "2030-05-06" },
    ];
    expect((await act({ kind: "fill", fields })).notes).toBeUndefined();
    expect(await shows("several")).toBe("Onion, Basil");
    expect(await page.locator(".popup").count()).toBe(0);
    expect((await page.locator("#start").textContent())!.replace(/\s/g, "")).toBe("05/06/2030");
    const short = await refusal({ kind: "fill", fields: [{ name: "Start", value: "5/6" }] });
    expect(short).toContain("it has the parts Month, Day, Year");
  });

  it("leaves what is picked already as it is", async () => {
    await act({ kind: "select", name: "Sauces", values: ["Mayo", "Ketchup"] });
    await act({ kind: "select", name: "Sides", values: ["Salad", "Rice"] });
    await act({ kind: "select", name: "Drinks", values: ["Tea", "Milk"] });
    const chips = async (id: string) => (await page.locator(`#${id} b`).allTextContents()).sort();
    expect(await chips("toggling")).toEqual(["Ketchup", "Mayo", "Pesto"]);
    expect(await chips("shrinking")).toEqual(["Fries", "Rice", "Salad"]);
    expect(await chips("hiding")).toEqual(["Milk", "Tea"]);
  });
});

describe("what an action answers", () => {
  it("whether a checkbox or radio changed, also one that is hidden behind its label", async () => {
    expect(await act({ kind: "click", selector: "#large" })).toMatchObject({ checked: true });
    expect(await page.locator("#large").isChecked()).toBe(true);
    expect(await act({ kind: "click", name: "Fragile" })).toMatchObject({ checked: true });
    expect(await act({ kind: "click", name: "Fragile" })).toMatchObject({ checked: false });
    await page.evaluate(() => {
      document.getElementById("fragile")!.onclick = () => false;
    });
    expect(await act({ kind: "click", name: "Fragile" })).toMatchObject({
      checked: false,
      note: "the click did not change it",
    });
  });

  it("what the field holds, when that is not what was typed", async () => {
    const r = await act({ kind: "type", name: "Code", text: "ABCDEF" });
    expect(r).toMatchObject({ value: "ABCD", note: expect.stringContaining("not hold exactly") });
    expect(await act({ kind: "type", name: "Code", text: "AB" })).toEqual({ typed: true });
  });

  it("the request the site refused, and the message that came up, without being asked", async () => {
    await act({ kind: "type", name: "Customer", text: "Ada" });
    expect(await act({ kind: "click", name: "Save order" })).toMatchObject({
      failed_requests: ["POST /refuse 422"],
      appeared: [expect.stringContaining("Customer is on hold")],
    });
  });
});

describe("what only looks right", () => {
  beforeEach(async () => {
    await vixi.ok("chrome_navigate", { url: `${site.origin}/traps` });
  });

  it("does not click a button of another row, or one whose name merely contains the words", async () => {
    expect(await refusal({ kind: "click", name: "Delete", near: "Staging" })).toMatch(
      /^no_element: "Delete" is on the page, but not with "Staging": e\d+ by "Production Delete"/,
    );
    expect(await refusal({ kind: "click", name: "Delete", near: "Nowhere" })).toContain(
      'the words "Nowhere" are not on the page',
    );
    for (const name of ["Subscribe", "Approve"])
      expect(await refusal({ kind: "click", name })).toMatch(/^no_element: .*Closest: e\d+ button/);
    expect(await said()).toBe("");
    // It waits for the right one.
    await page.evaluate(() => {
      setTimeout(() => {
        const b = document.createElement("button");
        b.textContent = "Delete";
        b.onclick = () => (document.title = "deleted staging");
        document.getElementById("staging")!.append(b);
      }, 500);
    });
    expect(await act({ kind: "click", name: "Delete", near: "Staging" })).toMatchObject({
      title: "deleted staging",
    });
  });

  it("takes an option from the list that opened, not what is called the same elsewhere", async () => {
    await act({ kind: "select", name: "Land", label: "Canada" });
    expect(await page.locator("#land").textContent()).toBe("Canada (list)");
    expect(await said()).toBe("Canada (list)");
  });

  it("does not call it done when the page puts the old value back, and waits for one that is slow", async () => {
    expect(await refusal({ kind: "select", name: "Plan", label: "Pro" })).toContain(
      'the page put it back to "Free"',
    );
    expect(await refusal({ kind: "select", name: "Plan", label: "Gone" })).toMatch(/^disabled/);
    await act({ kind: "fill", fields: [{ name: "Region", value: "West" }] });
    expect(await page.locator("#late").inputValue()).toBe("West");
    expect(
      await refusal({ kind: "fill", fields: [{ name: "Meeting", value: "2030-05-06" }] }),
    ).toContain("it has the parts Month, Day, Year, Hour, Minute");
  });

  it("types into an editor that keeps its own copy, and says when one took nothing", async () => {
    expect(await act({ kind: "type", name: "Story", text: "New text" })).toEqual({ typed: true });
    expect(await page.locator("#editor").innerText()).toBe("New text");
    await act({ kind: "type", name: "Story", text: "!", clear: false });
    expect(await page.locator("#editor").innerText()).toBe("New text!");
    expect(await act({ kind: "type", name: "Refusing", text: "Hello" })).toMatchObject({
      value: "",
      note: expect.stringContaining("stays empty"),
    });
    expect(await refusal({ kind: "type", name: "Serial", text: "x" })).toContain("read-only");
    expect(await page.locator("#serial").inputValue()).toBe("immutable-42");
    // What is added to the end may be only a space, or not fit.
    await act({ kind: "type", name: "Name", text: "Ada" });
    expect(await act({ kind: "type", name: "Name", text: " ", clear: false })).toEqual({
      typed: true,
    });
    expect(await act({ kind: "type", name: "Short", text: "abc", clear: false })).toMatchObject({
      value: "abca",
    });
  });

  it("follows what is still moving", async () => {
    await page.evaluate("slide(500)");
    await act({ kind: "click", selector: "#moving" });
    expect(await said()).toBe("Catch me");
  });

  it("clicks a button whose words are not in it, and one that is drawn anew when it is pressed", async () => {
    for (const name of ["Save draft", "Refresh"]) {
      await act({ kind: "click", name });
      expect(await said()).toBe(name);
    }
  });

  it("clicks the label of a checkbox that is parked off the page", async () => {
    expect(await act({ kind: "click", name: "Terms" })).toMatchObject({ checked: true });
    expect(await page.locator("#parked").isChecked()).toBe(true);
  });

  it("never gives away what a password or token field holds", async () => {
    const answers = await Promise.all([
      vixi.ok("chrome_snapshot"),
      vixi.ok("chrome_act", { kind: "hover", name: "Password" }),
      vixi.ok("chrome_read", { kind: "dom", selector: "#password", mode: "attributes" }),
      vixi.ok("chrome_read", { kind: "dom", selector: "#password" }),
      vixi.ok("chrome_read", { kind: "find", query: "password field" }),
      vixi.ok("chrome_read", { kind: "find", query: "copy button" }),
      vixi.ok("chrome_read", { kind: "dom", selector: "#tok", mode: "attributes" }),
      vixi.ok("chrome_read", { kind: "text", selector: "#tok" }),
      vixi.ok("chrome_read", { kind: "text" }),
      vixi.ok("chrome_batch", { steps: [{ tool: "find", args: { query: "hunter2-token" } }] }),
    ]);
    for (const a of answers) expect(textOf(a)).not.toContain("hunter2");
  });

  it("clicks in an iframe only where that iframe is in front", async () => {
    await page.evaluate(() => {
      const box = document.createElement("div");
      box.style.cssText = "position: relative; margin-top: 2000px";
      const frame = (words: string, css = "") => {
        const f = document.createElement("iframe");
        f.srcdoc = `<button style="width: 280px; height: 40px" onclick="this.textContent = 'did ${words}'">${words}</button>`;
        f.style.cssText = css;
        f.title = words;
        box.append(f);
      };
      frame("Pay");
      frame("Refund", "position: absolute; left: 0; top: 0");
      document.body.append(box);
    });
    expect(await refusal({ kind: "click", name: "Pay" })).toMatch(/^covered: .*iframe/);
    await act({ kind: "click", name: "Refund" }); // scrolled to first: it is far down the page
    expect(textOf(await vixi.ok("chrome_snapshot"))).toContain("did Refund");
  });

  it("reaches both ends of an iframe that is taller than the window", async () => {
    await page.evaluate(() => {
      const f = document.createElement("iframe");
      f.srcdoc = `<button onclick="this.textContent = 'did it'">Start</button>
        <button style="position: absolute; top: 2900px" onclick="this.textContent = 'done'">Pay now</button>`;
      f.style.height = "3000px";
      document.body.prepend(f);
    });
    await act({ kind: "click", name: "Pay now" });
    await act({ kind: "click", name: "Start" });
    const outline = textOf(await vixi.ok("chrome_snapshot"));
    expect(outline).toContain('"done"');
    expect(outline).toContain('"did it"');
  });

  it("ends at once when the user presses Stop, with nothing more typed", async () => {
    const running = vixi.call("chrome_act", {
      kind: "fill",
      fields: [
        { name: "Name", value: "Ada Lovelace of London" },
        { name: "Street", value: "St James's Square" },
        { name: "Town", value: "London" },
      ],
    });
    await page.waitForFunction(() => !!(document.getElementById("name") as HTMLInputElement).value);
    await vixi.worker.evaluate(
      (id) =>
        chrome.scripting.executeScript({
          target: { tabId: id },
          func: () => void chrome.runtime.sendMessage({ type: "vixi:ui", action: "stop" }),
        }),
      Number(tab),
    );
    expect(textOf(await running)).toContain("user_stopped");
    const values = () =>
      page.evaluate(() =>
        ["name", "street", "town"].map(
          (id) => (document.getElementById(id) as HTMLInputElement).value,
        ),
      );
    const then = await values();
    await new Promise((r) => setTimeout(r, 1500));
    expect(await values()).toEqual(then);
    expect(then[2]).toBe("");
    // The user gives the tab back.
    await vixi.worker.evaluate(
      (id) =>
        chrome.scripting.executeScript({
          target: { tabId: id },
          func: () => void chrome.runtime.sendMessage({ type: "vixi:ui", action: "handback" }),
        }),
      Number(tab),
    );
    await until(async () => !(await vixi.call("chrome_snapshot")).isError, 5000);
  });
});

describe("reading", () => {
  it("comes with opening a page, in one call, and says what is there once", async () => {
    const opened = textOf(
      await vixi.ok("chrome_navigate", { url: `${site.origin}/order`, snapshot: true }),
    );
    const [head, outline] = opened.split("\n\n");
    expect(JSON.parse(head!)).toMatchObject({
      tab,
      url: `${site.origin}/order`,
      title: "Fixture order",
    });
    expect(head).not.toContain("snapshot");
    expect(outline).toMatch(/- textbox "Customer" \[ref=e\d+\]/);
  });

  it("finds words in an iframe, and those that a step before brings up", async () => {
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.srcdoc = `<button onclick="setTimeout(() => (this.textContent = 'Paid in full'), 600)">Pay</button>`;
      document.body.prepend(frame);
    });
    const batch = await vixi.ok("chrome_batch", {
      steps: [
        { tool: "click", args: { name: "Pay" } },
        { tool: "find", args: { query: "Paid in full" } },
      ],
    });
    expect(textOf(batch)).toMatch(
      /"count":1,"matches":\[\{"text":"Paid in full",.*"ref":"f\d+:e\d+"/,
    );
  });

  it("scrolls to what has a name", async () => {
    await page.evaluate(() => {
      const end = document.createElement("section");
      end.setAttribute("aria-label", "Terms");
      end.style.cssText = "display: block; height: 100px";
      document.body.append(end);
    });
    await act({ kind: "scroll", name: "Terms" });
    const top = await page.evaluate(
      () => document.querySelector("[aria-label=Terms]")!.getBoundingClientRect().top,
    );
    expect(top).toBeLessThan(await page.evaluate(() => innerHeight));
    expect(await refusal({ kind: "scroll", name: "Nowhere" })).toMatch(/^no_element: /);
  });
});

describe("a script", () => {
  const evaluate = (expression: string) => vixi.call("chrome_evaluate", { expression });

  it("that clicks is not taken for the user, and one that fails still says what the user did", async () => {
    await vixi.ok("chrome_snapshot");
    const label = `document.querySelector("label:has(#fragile)")`;
    expect(textOf(await evaluate(`${label}.click(); 1`))).not.toContain("user_activity");
    expect(textOf(await vixi.ok("chrome_snapshot"))).not.toContain("user_activity");
    await new Promise((r) => setTimeout(r, 700)); // Vixi's own input is over
    await page.locator("#customer").click();
    const failed = await evaluate("null.x");
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("The user used this tab since your last call");
  });
});

describe("a picture", () => {
  /** Whether each of some points of a picture, in shares of its size, is red. */
  const redAt = (r: Result, points: [number, number][]) => {
    const { data, mimeType } = r.content.find((c) => c.type === "image")!;
    return page.evaluate(
      async ([src, at]) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext("2d")!;
        g.drawImage(img, 0, 0);
        return at.map(([x, y]) => {
          const [r, gr] = g.getImageData(x * img.width, y * img.height, 1, 1).data;
          return r! > 200 && gr! < 60;
        });
      },
      [`data:${mimeType};base64,${data}`, points] as const,
    );
  };

  it("of a whole page has what sticks to its top there, once, and leaves the page as it was", async () => {
    await page.evaluate(() => scrollTo(0, 900));
    const shot = await vixi.ok("chrome_screenshot", { fullPage: true });
    const y = (px: number) => px / 2600;
    expect(
      await redAt(
        shot,
        [y(25), y(925)].map((v) => [0.5, v]),
      ),
    ).toEqual([true, false]);
    expect(await page.evaluate(() => scrollY)).toBe(900);
  });

  it("can be smaller, and a step of a batch", async () => {
    const width = (r: Result) => (JSON.parse(textOf(r)) as { width: number }).width;
    const [full, half] = [
      await vixi.ok("chrome_screenshot"),
      await vixi.ok("chrome_screenshot", { scale: 0.5 }),
    ].map(width);
    expect(half! / full!).toBeCloseTo(0.5, 1);
    const batch = await vixi.ok("chrome_batch", {
      steps: [
        { tool: "click", args: { name: "Edit", near: "Contoso" } },
        { tool: "screenshot", args: { scale: 0.5 } },
      ],
    });
    expect(batch.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(textOf(batch)).not.toContain("base64");
    expect(textOf(batch).length).toBeLessThan(500);
  });
});

it("two calls sent together run in the order they were sent", async () => {
  await page.evaluate(() => setTimeout(() => (document.title = "Later"), 500));
  const [, title] = await Promise.all([
    vixi.ok("chrome_wait", { ms: 700 }),
    vixi.ok("chrome_evaluate", { expression: "document.title" }),
  ]);
  expect(json(title!).value).toBe("Later");
});

it("closes a tab that was still loading when its call was cancelled, but not one that the user is in", async () => {
  const { bridge } = vixi.srv;
  const { deviceId } = bridge.devices()[0]!;
  const find = (name: string) => vixi.ctx.pages().find((p) => p.url().includes(name));
  /** What its card says that the agent is doing. */
  const doing = async (name: string) => {
    const id = await vixi.worker.evaluate(
      async (name) => (await chrome.tabs.query({})).find((t) => t.url?.includes(name))!.id!,
      name,
    );
    const look = await bridge.invoke(deviceId, "browser.look", { tab: id, ms: 200 }, 5000);
    const { state, doing } = look.result as { state: string; doing?: string };
    return state === "live" ? (doing ?? "") : state;
  };
  const cancelled = async (name: string, meanwhile: (opened: Page) => Promise<unknown>) => {
    const stop = new AbortController();
    const args = { url: `${site.origin}/form?${name}&slow` };
    const opening = bridge.invoke(deviceId, "browser.open", args, 10_000, stop.signal);
    const ended = expect(opening).rejects.toMatchObject({ code: "cancelled" });
    await until(async () => !!(await find(name)?.locator("#name").isVisible()));
    await meanwhile(find(name)!);
    stop.abort();
    await ended;
  };
  await cancelled("draft", async (opened) => {
    await opened.bringToFront();
    await opened.locator("#name").fill("Arad");
    await until(async () => (await doing("draft")) === "Opening localhost");
    await page.bringToFront();
  });
  await until(async () => (await doing("draft")) === "");
  await cancelled("unseen", async () => undefined);
  // It has loaded, and Vixi waits for what the page still asks for.
  await cancelled("loaded", async (opened) => {
    await opened.evaluate(() => addEventListener("load", () => void fetch("/form?more&slow")));
    await opened.waitForLoadState("load");
  });
  await until(async () => !find("unseen") && !find("loaded"));
  expect(await find("draft")!.locator("#name").inputValue()).toBe("Arad");
  await find("draft")!.close();
});

it("closes the tabs that were only read, and none that something was done in", async () => {
  const open = async (path: string) =>
    json(await vixi.ok("chrome_open", { url: `${site.origin}/${path}` })).tab as string;
  const run = async (expression: string) =>
    json(await vixi.ok("chrome_evaluate", { expression })).value;
  const read = await open("form?read");
  await vixi.ok("chrome_snapshot");
  await vixi.ok("chrome_act", { action: "hover", name: "Greet" });
  // Once somebody has clicked there, or a script has run as if, Chrome would ask before it closes this one.
  const asks = await open("form?asks");
  expect(await run("document.querySelector('#card').value.length")).toBe(16);
  expect(await run("({ last4: document.querySelector('#card').value.slice(-4) })")).toEqual({
    last4: "4242",
  });
  const changed = await open("form?changed");
  expect(await run("document.querySelector('#name').value = 'Arad'")).toBe("Arad");
  const waited = await open("form?waited");
  expect(await run("(async () => document.title)()")).toBe("Fixture form");
  // What a script declares is there for the next one.
  const declared = await open("form?declared");
  expect(await run("const theName = document.querySelector('#name'); theName.id")).toBe("name");
  expect(await run("theName.id")).toBe("name");
  const typed = await open("form?typed");
  await vixi.ok("chrome_act", { action: "type", name: "Name", text: "Arad" });
  const last = await open("form?last");
  const mine = [read, asks, changed, waited, declared, typed, last];
  const left = async () => {
    const { tabs } = json(await vixi.ok("chrome_tabs"));
    const ids = (tabs as { tab: string }[]).map(({ tab }) => tab);
    return mine.filter((id) => ids.includes(id));
  };

  const page = await vixi.ctx.newPage();
  await page.goto(vixi.worker.url().replace(/[^/]*$/, "popup.html"));
  const cdp = await vixi.ctx.newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  /** Chrome stops the service worker meanwhile, as it does with one that has nothing to do. */
  const later = async (minutes: number, closes: string) => {
    await cdp.send("ServiceWorker.stopAllWorkers");
    await page.evaluate(async (ms) => {
      const { vixiWorkspace: saved } = await chrome.storage.session.get("vixiWorkspace");
      for (const tab of (saved as { tabs: { lastCall: number }[] }).tabs) tab.lastCall -= ms;
      await chrome.storage.session.set({ vixiWorkspace: saved });
    }, minutes * 60_000);
    await until(async () => {
      await page.evaluate(() => chrome.alarms.create("vixi-watchdog", { when: Date.now() + 10 }));
      return !(await left().catch(() => mine)).includes(closes);
    });
  };
  await later(6, asks);
  expect(await left()).toEqual([changed, waited, declared, typed, last]);
  const gone = await vixi.call("chrome_snapshot", { tab: read });
  expect(textOf(gone)).toMatch(/^no_tab: .*Vixi closed it.*chrome_open: \S+\/form\?read$/);

  await later(31, last);
  expect(await left()).toEqual([changed, waited, declared, typed]);
  // What is meant for the one that has gone must not end up in the one before.
  const type = { action: "type", name: "Name", text: "1234" };
  expect(textOf(await vixi.call("chrome_act", type))).toMatch(/^no_tab: .*Vixi closed it/);
  expect(textOf(await vixi.call("chrome_act", type))).toMatch(/^no_tab: no tab given/);
  const name = { expression: "document.querySelector('#name').value", tab: typed };
  expect(json(await vixi.ok("chrome_evaluate", name)).value).toBe("Arad");
  for (const id of [changed, waited, declared, typed]) await vixi.ok("chrome_close", { tab: id });
  await vixi.ok("chrome_snapshot", { tab });
  await page.close();
});

it("restarts by itself on new files once no tab is in use, and is connected again", async () => {
  // As in every install from a folder: without Developer mode Chrome would switch the extension off as it restarts.
  const settings = await vixi.ctx.newPage();
  await settings.goto("chrome://extensions");
  await settings.evaluate(() =>
    (
      chrome as unknown as {
        developerPrivate: { updateProfileConfiguration(o: { inDeveloperMode: boolean }): unknown };
      }
    ).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }),
  );
  await settings.close();

  const file = join(vixi.dist, "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { version: string };
  writeFileSync(file, JSON.stringify({ ...manifest, version: "99.0.0" }));
  const running = () => vixi.ctx.serviceWorkers()[0];
  const version = () => running()?.evaluate(() => chrome.runtime.getManifest().version);
  const round = async () => {
    await running()?.evaluate(() =>
      chrome.alarms.create("vixi-watchdog", { when: Date.now() + 10 }),
    );
    await new Promise((r) => setTimeout(r, 400));
  };
  for (let i = 0; i < 3; i++) await round();
  expect(await version()).toBe(manifest.version); // a tab is in use
  await vixi.ok("chrome_close", { tab });
  await round();
  await until(async () => (await version()?.catch(() => "")) === "99.0.0");
  await until(async () => vixi.srv.bridge.devices().some((d) => d.online));
});
