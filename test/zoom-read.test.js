const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { validate } = require("../app/commands");
const { cleanScreenText } = require("../app/controls/expect");
const { Gemini } = require("../app/gemini");
const { liveModels } = require("../app/providers");

test("commands.validate accepts zoom and read_screen with strict region bounds", () => {
  assert.deepEqual(
    validate([{ action: "zoom", x: 100, y: 200, w: 300, h: 200, effect: "none" }]),
    [{ action: "zoom", x: 100, y: 200, w: 300, h: 200, effect: "none" }],
  );
  assert.throws(
    () => validate([{ action: "zoom", x: 800, y: 200, w: 300, h: 200, effect: "none" }]),
    /Invalid region/,
  );
  assert.throws(
    () => validate([{ action: "zoom", x: 100, y: 200, effect: "none" }]),
    /Invalid region/,
  );
  assert.throws(
    () => validate([{ action: "zoom", effect: "none" }]),
    /Invalid position/,
  );

  // read_screen allows full screen (no coords) OR a valid region.
  assert.deepEqual(
    validate([{ action: "read_screen", effect: "none" }]),
    [{ action: "read_screen", effect: "none" }],
  );
  assert.deepEqual(
    validate([{ action: "read_screen", x: 0, y: 0, w: 500, h: 500, effect: "none" }]),
    [{ action: "read_screen", x: 0, y: 0, w: 500, h: 500, effect: "none" }],
  );
  assert.throws(
    () => validate([{ action: "read_screen", x: 100, y: 100, effect: "none" }]),
    /Invalid region/,
  );
  assert.throws(
    () => validate([{ action: "read_screen", w: 200, h: 200, effect: "none" }]),
    /Invalid position/,
  );
});

test("cleanScreenText preserves PC specs, redacts secret-like lines, and trims to 2000 chars", () => {
  const words = [
    { text: "Installed", flags: 1 },
    { text: "RAM", flags: 1 },
    { text: "16.0", flags: 1 },
    { text: "GB", flags: 2 },
    { text: "api_key:", flags: 1 },
    { text: "abcd1234567890", flags: 2 },
    { text: "Processor", flags: 1 },
    { text: "Core", flags: 1 },
    { text: "i7-13700H", flags: 2 },
  ];
  const cleaned = cleanScreenText(words);
  assert.match(cleaned, /Installed RAM 16\.0 GB/);
  assert.match(cleaned, /\[redacted\]/);
  assert.doesNotMatch(cleaned, /abcd1234567890/);
  assert.match(cleaned, /Processor Core i7-13700H/);

  const longWords = Array.from({ length: 400 }, (_, i) => ({
    text: "word" + i,
    flags: i % 10 === 9 ? 2 : 1,
  }));
  const trimmed = cleanScreenText(longWords, 200);
  assert.ok(trimmed.length <= 200);
  assert.ok(trimmed.endsWith("…"));
});

test("Gemini attaches zoom crop image without annotating over it or overwriting screen.previous", async (t) => {
  const sent = [];
  const fullFrame = "data:image/jpeg;base64,RlVMTA==";
  const zoomFrame = "data:image/jpeg;base64,Wk9PTQ==";
  let annotateCalls = 0;
  let zoomPending = null;

  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => {
        this.emit("open");
        this.emit("message", JSON.stringify({ setupComplete: {} }));
      });
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }

  const bot = new Gemini(
    "AIza-test",
    {
      provider: "gemini",
      model: liveModels.gemini[0],
      preferences: "",
      frame: async () => fullFrame,
      observe: async () => "",
      annotate: async (frame) => {
        annotateCalls++;
        return frame;
      },
      takeZoom: () => {
        const z = zoomPending;
        zoomPending = null;
        return z;
      },
      act: async (steps) => {
        if (steps[0].action === "zoom") {
          zoomPending = zoomFrame;
          return "Zoomed region.";
        }
        return "Executed";
      },
      done: () => {},
      error: (e) => {
        throw Error(e);
      },
      status: () => {},
      cancel: () => {},
      arm: () => {},
    },
    FakeSocket,
  );
  t.after(() => bot.close());

  await bot.ask("Read tiny text");
  const beforeCalls = annotateCalls;
  bot.ws.emit(
    "message",
    JSON.stringify({
      toolCall: {
        functionCalls: [
          {
            id: "z1",
            name: "desktop",
            args: {
              steps: [{ action: "zoom", x: 100, y: 100, w: 200, h: 150, effect: "none" }],
            },
          },
        ],
      },
    }),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bot.screen.previous, fullFrame);
  assert.equal(annotateCalls, beforeCalls);
  const resp = sent.at(-1).toolResponse.functionResponses[0];
  assert.equal(resp.parts[0].inlineData.data, "Wk9PTQ==");
});
