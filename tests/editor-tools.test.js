const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const extensionPath = path.join(__dirname, "../extension");
const readExtensionFile = file =>
  fs.readFileSync(path.join(extensionPath, file), "utf8");
const scripts = [
  "common/script.js",
  "editor/annotations.js",
  "editor/script.js"
].map(file => new vm.Script(readExtensionFile(file), {filename: file}));
const page = readExtensionFile("editor/page.html");
const toolbarMarkup = page.match(/<ul id="toolbar">[^]*?<\/ul>/)[0];
const idsIn = markup =>
  [...markup.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);

const WIDTH = 120;
const HEIGHT = 40;
const TOOL_KEYS = {
  select: "v",
  crop: "x",
  rectangle: "r",
  circle: "e",
  line: "d",
  pencil: "f",
  text: "t"
};

class FakeImageData {
  constructor(data, width, height) {
    Object.assign(this, {data, width, height});
  }
}

class FakeEventTarget {
  listeners = new Map();

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type, properties = {}) {
    const event = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...properties
    };
    [...this.listeners.get(type) ?? []].forEach(listener => {
      if (typeof listener == "function") {
        listener(event);
      } else {
        listener.handleEvent(event);
      }
    });
  }
}

class FakeElement extends FakeEventTarget {
  className = "";
  style = {};
  attributes = new Map();
  firstChild = {style: {}, textContent: ""};

  constructor(nodeName, id = "") {
    super();
    this.nodeName = nodeName;
    this.id = id;
  }

  get classList() {
    const names = new Set(this.className.split(/\s+/).filter(Boolean));
    const save = () => this.className = [...names].join(" ");
    return {
      contains: name => names.has(name),
      add: name => save(names.add(name)),
      remove: name => save(names.delete(name))
    };
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  appendChild() {}
  focus() {}

  closest() {
    return this;
  }

  getBoundingClientRect() {
    return {left: 0, top: 0, width: 0, height: 0};
  }

  querySelectorAll() {
    return [];
  }

  getElementsByTagName() {
    return [];
  }
}

class FakeContext {
  constructor(canvas) {
    this.canvas = canvas;
    [
      "arc", "beginPath", "clearRect", "closePath", "ellipse", "fill",
      "fillText", "lineTo", "moveTo", "restore", "save", "stroke",
      "strokeRect"
    ].forEach(method => this[method] = () => {});
  }

  drawImage(source) {
    this.canvas.pixels.set(source.pixels);
  }

  getImageData(x, y, width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((y + row) * this.canvas.width + x) * 4;
      data.set(
        this.canvas.pixels.subarray(start, start + width * 4),
        row * width * 4
      );
    }
    return new FakeImageData(data, width, height);
  }

  putImageData({data, width, height}, x, y) {
    for (let row = 0; row < height; row++) {
      this.canvas.pixels.set(
        data.subarray(row * width * 4, (row + 1) * width * 4),
        ((y + row) * this.canvas.width + x) * 4
      );
    }
  }
}

class FakeCanvas extends FakeElement {
  #width = 0;
  #height = 0;
  #context = new FakeContext(this);
  pixels = new Uint8ClampedArray();

  get width() {
    return this.#width;
  }

  set width(value) {
    this.#width = value;
    this.#reset();
  }

  get height() {
    return this.#height;
  }

  set height(value) {
    this.#height = value;
    this.#reset();
  }

  #reset() {
    this.pixels = new Uint8ClampedArray(this.#width * this.#height * 4);
  }

  getContext() {
    return this.#context;
  }

  getBoundingClientRect() {
    return {left: 0, top: 0, width: this.#width, height: this.#height};
  }

  toDataURL() {
    return "data:image/png;base64,";
  }
}

class StripedImage {
  width = WIDTH;
  height = HEIGHT;
  pixels = Uint8ClampedArray.from(
    {length: WIDTH * HEIGHT * 4},
    (_, index) => index % 4 == 3 || Math.floor(index / 4) % 2 ? 255 : 0
  );

  set src(value) {
    this.onload({target: this});
  }
}

function createElement(nodeName, id) {
  return nodeName == "canvas" ?
    new FakeCanvas(nodeName, id) : new FakeElement(nodeName, id);
}

function openEditor() {
  const elements = new Map(idsIn(page).map(id => [
    id,
    createElement(page.match(`<(\\w+) id="${id}"`)[1], id)
  ]));
  const element = id => elements.get(id);
  const window = Object.assign(new FakeEventTarget(), {
    scrollX: 0,
    scrollY: 0
  });
  const document = Object.assign(new FakeEventTarget(), {
    body: new FakeElement("body"),
    createElement,
    getElementById: id => element(id) ?? null,
    querySelector: selector => element(selector.slice(1)),
    querySelectorAll: () => idsIn(toolbarMarkup)
      .filter(id => id != "toolbar")
      .map(element)
  });
  const messages = [];
  const chrome = {
    i18n: {getMessage: name => name},
    storage: {
      local: {get: (keys, callback) => callback({}), set() {}},
      onChanged: {addListener() {}, removeListener() {}}
    },
    runtime: {
      sendMessage(...args) {
        const respond = args[3];
        messages.push(respond ? args[1] : args[0]);
        respond?.({dataUri: "data:image/png;base64,"});
      }
    }
  };
  const context = vm.createContext({
    browser: {
      clipboard: {setImageData: async () => {}},
      runtime: chrome.runtime
    },
    chrome,
    console,
    document,
    fetch: async () => ({arrayBuffer: async () => new ArrayBuffer(0)}),
    Image: StripedImage,
    ImageData: FakeImageData,
    window
  });
  scripts.forEach(script => script.runInContext(context));
  window.dispatch("load");

  const display = element("display");
  const at = (x, y) => ({pageX: x, pageY: y});
  return {
    display,
    messages,
    state: context.Editor,
    button: tool => element(`button-${tool}`),
    clickButton: tool => element(`button-${tool}`).dispatch("click"),
    pressShortcut: key => document.body.dispatch("keypress", {key}),
    pressKey: (key, target = document.body) =>
      document.body.dispatch("keydown", {key, target}),
    pointerDown: (x, y) => display.dispatch("mousedown", at(x, y)),
    pointerMove: (x, y) => document.dispatch("mousemove", at(x, y)),
    pointerUp: (x, y) => document.dispatch("mouseup", at(x, y)),
    drag(fromX, toX) {
      this.pointerDown(fromX, 10);
      this.pointerMove(toX, 30);
      this.pointerUp(toX, 30);
    },
    drawRectangle() {
      this.clickButton("rectangle");
      this.drag(80, 110);
      return this.state.selectedAnnotationId;
    },
    isBlurredAt(x, y = 10) {
      const value = display.pixels[(y * WIDTH + x) * 4];
      return value != 0 && value != 255;
    }
  };
}

function assertActiveTool(editor, tool) {
  assert.equal(editor.state.current.id, `button-${tool}`);
  assert.equal(editor.display.className, `${tool}canvas`);
  [...Object.keys(TOOL_KEYS), "blur"].forEach(name => {
    assert.equal(
      editor.button(name).classList.contains("current"),
      name == tool,
      `${name} highlight while ${tool} is active`
    );
  });
}

function assertUndoDisabled(editor, disabled) {
  assert.equal(editor.button("undo").hasAttribute("disabled"), disabled);
}

test("opens on Select", () => {
  const editor = openEditor();
  assertActiveTool(editor, "select");
  assertUndoDisabled(editor, true);
});

test("consecutive blur strokes each commit and keep Blur active", () => {
  const editor = openEditor();
  editor.clickButton("blur");
  [20, 50, 80].forEach((x, index) => {
    assert.equal(editor.isBlurredAt(x), false);
    editor.drag(x, x + 5);
    assert.equal(editor.isBlurredAt(x), true);
    assert.equal(editor.state._history.length, index + 2);
    assertActiveTool(editor, "blur");
  });
});

test("a single click blurs and keeps Blur active", () => {
  const editor = openEditor();
  editor.clickButton("blur");
  editor.pointerDown(20, 10);
  editor.pointerUp(20, 10);
  assert.equal(editor.isBlurredAt(20), true);
  assertUndoDisabled(editor, false);
  assertActiveTool(editor, "blur");
});

[
  ["the toolbar", editor => editor.clickButton("undo")],
  ["Z", editor => editor.pressShortcut("z")]
].forEach(([source, undo]) => {
  test(`Undo from ${source} removes one stroke and keeps Blur active`, () => {
    const editor = openEditor();
    editor.clickButton("blur");
    editor.drag(20, 25);
    editor.drag(50, 55);

    undo(editor);
    assert.equal(editor.isBlurredAt(20), true);
    assert.equal(editor.isBlurredAt(50), false);
    assertUndoDisabled(editor, false);
    assertActiveTool(editor, "blur");

    editor.drag(80, 85);
    assert.equal(editor.isBlurredAt(80), true);
    assert.equal(editor.state.annotations.length, 0);
  });

  test(`undoing every stroke from ${source} keeps Blur active`, () => {
    const editor = openEditor();
    editor.clickButton("blur");
    editor.drag(20, 25);
    editor.drag(50, 55);

    undo(editor);
    undo(editor);
    assert.equal(editor.isBlurredAt(20), false);
    assert.equal(editor.isBlurredAt(50), false);
    assertUndoDisabled(editor, true);
    assertActiveTool(editor, "blur");

    undo(editor);
    assertActiveTool(editor, "blur");
  });
});

test("Undo with another drawing tool active still selects Select", () => {
  const editor = openEditor();
  editor.drawRectangle();
  editor.clickButton("pencil");
  editor.clickButton("undo");
  assert.equal(editor.state.annotations.length, 0);
  assertActiveTool(editor, "select");
});

test("Escape during a blur stroke discards it and selects Select", () => {
  const editor = openEditor();
  editor.clickButton("blur");
  editor.pointerDown(20, 10);
  editor.pointerMove(25, 10);
  assert.equal(editor.isBlurredAt(20), true);

  editor.pressKey("Escape");
  editor.pointerUp(25, 10);
  assert.equal(editor.isBlurredAt(20), false);
  assertUndoDisabled(editor, true);
  assertActiveTool(editor, "select");
});

test("completing a rectangle selects it with Select active", () => {
  const editor = openEditor();
  const rectangleId = editor.drawRectangle();
  assert.equal(editor.state.annotations.length, 1);
  assert.equal(editor.state.annotations[0].type, "rectangle");
  assert.equal(rectangleId, editor.state.annotations[0].id);
  assertActiveTool(editor, "select");
});

[
  ["local", "s", "download"],
  ["copy", "c", "copy_image"]
].forEach(([action, key, messageType]) => {
  test(`${action} runs without leaving Blur`, async () => {
    const editor = openEditor();
    const sentCount = () =>
      editor.messages.filter(message => message.type == messageType).length;
    editor.clickButton("blur");
    editor.clickButton(action);
    await new Promise(setImmediate);
    assert.equal(sentCount(), 1);
    assertActiveTool(editor, "blur");

    editor.pressShortcut(key);
    await new Promise(setImmediate);
    assert.equal(sentCount(), 2);
    assertActiveTool(editor, "blur");
  });
});

test("choosing Blur again keeps it active", () => {
  const editor = openEditor();
  editor.clickButton("blur");
  editor.clickButton("blur");
  assertActiveTool(editor, "blur");
  editor.pressShortcut("b");
  assertActiveTool(editor, "blur");
});

Object.entries(TOOL_KEYS).forEach(([tool, key]) => {
  test(`${tool} can be chosen after a blur stroke`, () => {
    const editor = openEditor();
    editor.clickButton("blur");
    editor.drag(20, 25);
    editor.clickButton(tool);
    assertActiveTool(editor, tool);

    editor.pressShortcut("b");
    editor.pressShortcut(key);
    assertActiveTool(editor, tool);
  });
});

["Delete", "Backspace"].forEach(key => {
  [...Object.keys(TOOL_KEYS), "blur"]
    .filter(tool => tool != "select")
    .forEach(tool => {
      test(`${key} keeps a hidden selection while ${tool} is active`, () => {
        const editor = openEditor();
        const rectangleId = editor.drawRectangle();
        editor.clickButton(tool);
        editor.pressKey(key);
        assert.equal(editor.state.annotations.length, 1);
        assert.equal(editor.state.selectedAnnotationId, rectangleId);
        assert.equal(editor.state._history.length, 2);
        assertActiveTool(editor, tool);
      });
    });

  test(`${key} removes the selected annotation while Select is active`, () => {
    const editor = openEditor();
    editor.drawRectangle();
    editor.pressKey(key);
    assert.equal(editor.state.annotations.length, 0);
    assert.equal(editor.state.selectedAnnotationId, null);

    editor.clickButton("undo");
    assert.equal(editor.state.annotations.length, 1);
  });

  test(`${key} in an editable field keeps the selected annotation`, () => {
    const editor = openEditor();
    editor.drawRectangle();
    editor.pressKey(key, {nodeName: "TEXTAREA"});
    assert.equal(editor.state.annotations.length, 1);
  });
});
