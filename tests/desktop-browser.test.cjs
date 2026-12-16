const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");

const firefox = process.env.INSTALOCKED_FIREFOX || "C:/Program Files/Mozilla Firefox/firefox.exe";
const extension = process.env.INSTALOCKED_PREVIEW || join(__dirname, "..");
const page = readFileSync(join(__dirname, "fixtures", "desktop.html"), "utf8");

async function connect(process) {
  const address = await new Promise((resolve, reject) => {
    let output = "";
    process.on("error", reject);
    process.on("exit", (code) => reject(new Error(`Firefox exited during startup (${code})`)));
    process.stderr.on("data", (chunk) => {
      output += chunk;
      const endpoint = output.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (endpoint) resolve(endpoint[1]);
    });
  });
  const socket = new WebSocket(address + "/session");
  await once(socket, "open");
  const pending = new Map();
  const listeners = new Map();
  let id = 0;
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const reply = pending.get(message.id);
    if (!reply) {
      listeners.get(message.method)?.(message.params);
      return;
    }
    pending.delete(message.id);
    if (message.error) reply.reject(new Error(`${message.error}: ${message.message}`));
    else reply.resolve(message.result);
  });
  return { call, listeners, close: () => socket.close() };
}

test("Firefox desktop keeps Home stable through sidebar and Story interactions", { timeout: 30000 }, async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "instalocked-browser-"));
  const process = spawn(firefox, [
    "-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", "0", "about:blank"
  ], { windowsHide: true });
  t.after(() => process.kill());
  const driver = await connect(process);
  t.after(driver.close);
  const { call, listeners } = driver;
  await call("session.new", { capabilities: { alwaysMatch: {} } });
  await call("webExtension.install", { extensionData: { type: "path", path: extension } });
  await call("session.subscribe", { events: ["network.beforeRequestSent", "log.entryAdded"] });

  const errors = [];
  listeners.set("log.entryAdded", (entry) => {
    if (entry.level === "error") errors.push(entry.text);
  });
  listeners.set("network.beforeRequestSent", (event) => {
    if (!event.isBlocked) return;
    call("network.provideResponse", {
      request: event.request.request,
      statusCode: 200,
      headers: [{ name: "Content-Type", value: { type: "string", value: "text/html" } }],
      body: { type: "string", value: page }
    }).catch((error) => errors.push(error.message));
  });
  await call("network.addIntercept", {
    phases: ["beforeRequestSent"],
    urlPatterns: [{ type: "pattern", protocol: "https", hostname: "www.instagram.com", pathname: "/" }]
  });
  const { contexts: [{ context }] } = await call("browsingContext.getTree");
  await call("browsingContext.navigate", { context, url: "https://www.instagram.com/", wait: "complete" });
  async function evaluate(expression) {
    const response = await call("script.evaluate", { target: { context }, expression, awaitPromise: true });
    assert.equal(response.type, "success", response.exceptionDetails?.text);
    return response.result.value;
  }
  async function click(id) {
    const [x, y] = JSON.parse(await evaluate(`JSON.stringify((() => {
      const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
    })())`));
    await call("input.performActions", { context, actions: [{
      type: "pointer", id: "mouse", parameters: { pointerType: "mouse" },
      actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]
    }] });
    await delay(180);
  }
  async function wheel(deltaY) {
    await call("input.performActions", { context, actions: [{
      type: "wheel", id: "wheel",
      actions: [{ type: "scroll", x: 360, y: 250, deltaX: 0, deltaY, duration: 100 }]
    }] });
    await delay(180);
  }

  await delay(1600);
  assert.equal(await evaluate("document.documentElement.classList.contains('igfo-active')"), true);
  const startup = JSON.parse(await evaluate("JSON.stringify(window.framesObserved)"));
  assert(startup.length > 5, "Startup frame sampling did not run");
  assert(startup.every((frame) => !frame.popup), "Notification tooltip flashed");
  await wheel(640);
  assert(await evaluate("scrollY") > 0, "Wheel did not scroll Home");
  await click("notifications");
  assert.equal(await evaluate("document.getElementById('panel').textContent"), "Notifications");
  await click("close");
  await click("messages");
  assert.equal(await evaluate("location.pathname"), "/direct/inbox/");
  await click("home");
  await click("reels");
  assert.equal(await evaluate("location.pathname"), "/reels/");
  await click("home");
  const expectedPosts = Array.from({ length: 40 }, (_, index) => String(index));
  const flashes = [];
  let lastDepth = -1;
  for (const distance of [350, 1250, 2400]) {
    await wheel(distance);
    const depth = await evaluate("scrollY");
    assert(depth > lastDepth, "Story round trips must start at distinct scroll depths");
    lastDepth = depth;
    await evaluate("window.framesObserved.length = 0");

    await click("stories");
    assert.equal(await evaluate("location.pathname"), "/stories/friend/1/");
    await click("close");
    assert.equal(await evaluate("location.pathname"), "/");
    await wheel(280);

    const frames = JSON.parse(await evaluate("JSON.stringify(window.framesObserved)"));
    assert(frames.some((frame) => frame.panel === "Story viewer"), `No Story frames at scrollY ${depth}`);
    assert(frames.some((frame) => frame.path === "/"), `No Home return frames at scrollY ${depth}`);
    const invalid = frames.find((frame) =>
      frame.visiblePosts.join(",") !== expectedPosts.join(",") || frame.recommendations.length
    );
    if (invalid) flashes.push({ depth, ...invalid });
  }
  assert.deepEqual(flashes, [], "Post visibility or follow recommendations flashed during Stories");
  assert.deepEqual(errors, []);
});
