const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const scripts = ["common/script.js", "editor/annotations.js", "editor/script.js"]
  .map(file => new vm.Script(
    fs.readFileSync(path.join(__dirname, "../extension", file), "utf8"),
    {filename: file}
  ));

const IMAGE = {width: 600, height: 400};
const CANVAS_OFFSET = {left: 30, top: 50};
const KEY_CODES = {Enter: 13, Escape: 27};
const RED = [255, 0, 0, 255];

class FakeTarget {
  constructor() {
    this.listeners = [];
  }
  addEventListener(type, listener) {
    if (!this.listeners.some(l => l.type == type && l.listener == listener)) {
      this.listeners.push({type, listener});
    }
  }
  removeEventListener(type, listener) {
    this.listeners = this.listeners.filter(
      l => l.type != type || l.listener != listener
    );
  }
  dispatch(type, properties = {}) {
    const event = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...properties
    };
    this.listeners.filter(l => l.type == type).forEach(({listener}) => {
      if (typeof listener == "function") {
        listener.call(this, event);
      } else {
        listener.handleEvent(event);
      }
    });
  }
}

class FakeElement extends FakeTarget {
  constructor(id = "") {
    super();
    const classes = new Set();
    const attributes = new Map();
    this.id = id;
    this.nodeName = "DIV";
    this.style = {};
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name)
    };
    this.setAttribute = (name, value) => attributes.set(name, value);
    this.removeAttribute = name => attributes.delete(name);
    this.hasAttribute = name => attributes.has(name);
  }
  get firstChild() {
    return this._firstChild ||= new FakeElement();
  }
  appendChild() {}
  closest() {
    return this;
  }
  contains(node) {
    return node == this;
  }
  querySelectorAll() {
    return [];
  }
  getElementsByTagName() {
    return [];
  }
  getBoundingClientRect() {
    return {...CANVAS_OFFSET, width: this.width || 0, height: this.height || 0};
  }
}

class FakeCanvas extends FakeElement {
  constructor(id) {
    super(id);
    this._size = {width: 0, height: 0};
    this._context = new FakeContext(this);
    this._clear();
  }
  get width() {
    return this._size.width;
  }
  set width(value) {
    this._size.width = value;
    this._clear();
  }
  get height() {
    return this._size.height;
  }
  set height(value) {
    this._size.height = value;
    this._clear();
  }
  _clear() {
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
  }
  getContext() {
    return this._context;
  }
  toDataURL() {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    return "data:image/png;base64," +
      Buffer.concat([header, Buffer.from(this.pixels.buffer)]).toString("base64");
  }
}

class FakeContext {
  constructor(canvas) {
    this.canvas = canvas;
  }
  save() {}
  restore() {}
  strokeRect() {}
  arc() {}
  fill() {}
  clearRect() {
    this.canvas._clear();
  }
  drawImage(image) {
    this.putImageData({
      width: image.width,
      height: image.height,
      data: image.pixels
    }, 0, 0);
  }
  getImageData(x, y, width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    this._eachPixel(width, height, (column, row, index) => {
      data.set(pixelAt(this.canvas, x + column, y + row), index);
    });
    return {width, height, data};
  }
  putImageData(image, x, y) {
    this._eachPixel(image.width, image.height, (column, row, index) => {
      this._setPixel(
        x + column,
        y + row,
        image.data.subarray(index, index + 4)
      );
    });
  }
  beginPath() {
    this._path = [];
  }
  moveTo(x, y) {
    this._path.push({x, y});
  }
  lineTo(x, y) {
    this._path.push({x, y});
  }
  stroke() {
    const [start, end] = this._path;
    if (!end) {
      return;
    }
    assert.equal(start.y, end.y, "the fake only strokes horizontal lines");
    assert.equal(this.strokeStyle, "#FF0000", "the fake only strokes red");
    for (let y = start.y - this.lineWidth / 2; y < start.y + this.lineWidth / 2; y++) {
      for (let x = start.x; x < end.x; x++) {
        this._setPixel(x, y, RED);
      }
    }
  }
  _eachPixel(width, height, callback) {
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        callback(column, row, 4 * (row * width + column));
      }
    }
  }
  _setPixel(x, y, color) {
    if (x >= 0 && y >= 0 && x < this.canvas.width && y < this.canvas.height) {
      this.canvas.pixels.set(color, 4 * (y * this.canvas.width + x));
    }
  }
}

function pixelAt({width, pixels}, x, y) {
  const index = 4 * (y * width + x);
  return pixels.subarray(index, index + 4);
}

function sourceColor(x, y) {
  return [x % 256, y % 256, Math.floor(x / 256) + 16 * Math.floor(y / 256), 255];
}

function sourceImage() {
  const image = new FakeCanvas();
  image.width = IMAGE.width;
  image.height = IMAGE.height;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      image.pixels.set(sourceColor(x, y), 4 * (y * image.width + x));
    }
  }
  return image;
}

function decodeImage(bytes) {
  const buffer = Buffer.from(bytes);
  return {
    width: buffer.readUInt32BE(0),
    height: buffer.readUInt32BE(4),
    pixels: buffer.subarray(8)
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function openEditor() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) {
      const Type = ["display", "selection"].includes(id) ? FakeCanvas : FakeElement;
      elements.set(id, new Type(id));
    }
    return elements.get(id);
  };
  const toolbarButtons = [
    "select", "crop", "rectangle", "circle", "line", "pencil", "text", "blur",
    "undo", "local", "copy", "cancel"
  ].map(id => element("button-" + id));
  const document = Object.assign(new FakeTarget(), {
    body: new FakeElement(),
    createElement: name => name == "canvas" ? new FakeCanvas() : new FakeElement(),
    getElementById: id => elements.get(id) || null,
    querySelector: selector => element(selector.slice(1)),
    querySelectorAll: () => toolbarButtons
  });
  const window = Object.assign(new FakeTarget(), {scrollX: 0, scrollY: 0});
  const downloads = [];
  const clipboard = [];
  let copyFinished;
  const chrome = {
    i18n: {getMessage: key => key},
    storage: {onChanged: {addListener() {}, removeListener() {}}},
    runtime: {
      sendMessage(message) {
        assert.equal(message.type, "download");
        downloads.push(decodeImage(
          Buffer.from(message.url.split(",")[1], "base64")
        ));
      }
    }
  };
  const browser = {
    clipboard: {
      async setImageData(arrayBuffer, type) {
        assert.equal(type, "png");
        clipboard.push(decodeImage(arrayBuffer));
      }
    },
    runtime: {
      async sendMessage(message) {
        copyFinished(message);
      }
    }
  };
  const context = vm.createContext({
    browser, chrome, console, document, fetch, window
  });
  scripts.forEach(script => script.runInContext(context));
  const {Editor, EditorCropOverlay} = context;
  Editor.init(sourceImage());

  const overlay = () => EditorCropOverlay._overlay.overlay;

  return {
    click(id) {
      element("button-" + id).dispatch("click");
    },
    press(key) {
      const event = {
        key,
        keyCode: KEY_CODES[key],
        DOM_VK_RETURN: KEY_CODES.Enter,
        DOM_VK_ESCAPE: KEY_CODES.Escape,
        target: document.body
      };
      document.body.dispatch("keydown", event);
      window.dispatch("keydown", event);
      if (!KEY_CODES[key]) {
        document.body.dispatch("keypress", event);
      }
    },
    drag(x, y, width, height) {
      const start = {
        pageX: CANVAS_OFFSET.left + x,
        pageY: CANVAS_OFFSET.top + y
      };
      const end = {pageX: start.pageX + width, pageY: start.pageY + height};
      overlay().dispatch("mousedown", start);
      document.dispatch("mousemove", end);
      document.dispatch("mouseup", end);
    },
    doubleClickSelection() {
      overlay().dispatch("dblclick");
    },
    addLine(start, end) {
      Editor.annotations.push({
        id: Editor.nextId(),
        type: "line",
        start,
        end,
        color: "#FF0000",
        lineWidth: 6,
        arrowMode: "none"
      });
      Editor.commitVector();
      Editor.render();
    },
    async copy(trigger) {
      const finished = new Promise(resolve => {
        copyFinished = resolve;
      });
      trigger();
      assert.equal((await finished).failed, false);
      return clipboard.at(-1);
    },
    save() {
      this.click("local");
      return downloads.at(-1);
    },
    downloads,
    annotations: () => plain(Editor.annotations),
    activeTool: () => Editor.current.id.replace("button-", ""),
    isOverlayVisible: () => overlay().style.display == "block",
    selectionSize: () => {
      const {width, height} = EditorCropOverlay._overlay.target.style;
      return [width, height];
    },
    canUndo: () => !element("button-undo").hasAttribute("disabled")
  };
}

function openEditorWithSelection(width = 200, height = 150) {
  const editor = openEditor();
  editor.click("crop");
  editor.drag(100, 80, width, height);
  return editor;
}

function assertShowsSourceRegion(image, x, y, width, height) {
  assert.deepEqual([image.width, image.height], [width, height]);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const actual = pixelAt(image, column, row);
      const expected = sourceColor(x + column, y + row);
      if (expected.some((channel, index) => channel != actual[index])) {
        assert.deepEqual([...actual], expected, `pixel at ${column},${row}`);
      }
    }
  }
}

function assertUnchangedImage(image) {
  assertShowsSourceRegion(image, 0, 0, IMAGE.width, IMAGE.height);
}

const activations = {
  button: id => editor => editor.click(id),
  shortcut: key => editor => editor.press(key)
};

[
  ["Save button", activations.button("local")],
  ["S shortcut", activations.shortcut("s")]
].forEach(([name, save]) => {
  test(`${name} exports the pending crop`, () => {
    const editor = openEditorWithSelection();
    save(editor);
    assert.equal(editor.downloads.length, 1);
    assertShowsSourceRegion(editor.downloads[0], 100, 80, 200, 150);
    assert.equal(editor.activeTool(), "select");
    assert.equal(editor.isOverlayVisible(), false);
  });
});

[
  ["Copy button", activations.button("copy")],
  ["C shortcut", activations.shortcut("c")]
].forEach(([name, copy]) => {
  test(`${name} copies the pending crop`, async () => {
    const editor = openEditorWithSelection();
    const copied = await editor.copy(() => copy(editor));
    assertShowsSourceRegion(copied, 100, 80, 200, 150);
  });
});

[
  ["Crop button", activations.button("crop")],
  ["X shortcut", activations.shortcut("x")]
].forEach(([name, chooseCrop]) => {
  test(`${name} applies the pending crop when Crop is active`, () => {
    const editor = openEditorWithSelection();
    chooseCrop(editor);
    assert.equal(editor.activeTool(), "select");
    assert.equal(editor.isOverlayVisible(), false);
    assertShowsSourceRegion(editor.save(), 100, 80, 200, 150);
  });
});

test("Escape discards the selection before Save", () => {
  const editor = openEditorWithSelection();
  editor.press("Escape");
  assertUnchangedImage(editor.save());
});

test("switching to a drawing tool discards the selection before Save", () => {
  const editor = openEditorWithSelection();
  editor.click("rectangle");
  assertUnchangedImage(editor.save());
  assert.equal(editor.activeTool(), "rectangle");
});

test("Copy after Escape keeps the full image", async () => {
  const editor = openEditorWithSelection();
  editor.press("Escape");
  assertUnchangedImage(await editor.copy(() => editor.click("copy")));
});

test("choosing Crop after Escape starts a new selection", () => {
  const editor = openEditorWithSelection();
  editor.press("Escape");
  editor.click("crop");
  assert.equal(editor.activeTool(), "crop");
  assert.deepEqual(editor.selectionSize(), ["0px", "0px"]);
  assertUnchangedImage(editor.save());
});

[
  ["no selection", null],
  ["a 2x150 selection", [2, 150]],
  ["a 200x2 selection", [200, 2]],
  ["a 4x5 selection", [4, 5]],
  ["a 5x4 selection", [5, 4]]
].forEach(([name, size]) => {
  const open = () => {
    const editor = openEditor();
    editor.click("crop");
    if (size) {
      editor.drag(100, 80, ...size);
    }
    return editor;
  };

  test(`Save ignores ${name}`, () => {
    const editor = open();
    assertUnchangedImage(editor.save());
    assert.equal(editor.canUndo(), false);
  });

  test(`Copy ignores ${name}`, async () => {
    const editor = open();
    assertUnchangedImage(await editor.copy(() => editor.click("copy")));
    assert.equal(editor.canUndo(), false);
  });

  test(`choosing Crop again resets ${name}`, () => {
    const editor = open();
    editor.click("crop");
    assert.equal(editor.activeTool(), "crop");
    assert.equal(editor.isOverlayVisible(), true);
    assert.deepEqual(editor.selectionSize(), ["0px", "0px"]);
    assert.equal(editor.canUndo(), false);
  });
});

test("a 5x5 selection is large enough for Save", () => {
  assertShowsSourceRegion(openEditorWithSelection(5, 5).save(), 100, 80, 5, 5);
});

[
  ["double-click", editor => editor.doubleClickSelection()],
  ["Enter", editor => editor.press("Enter")]
].forEach(([name, confirm]) => {
  test(`${name} still confirms selections below the export threshold`, () => {
    const editor = openEditorWithSelection(2, 3);
    confirm(editor);
    assert.equal(editor.activeTool(), "select");
    assertShowsSourceRegion(editor.save(), 100, 80, 2, 3);
  });

  test(`${name} still ignores an empty selection`, () => {
    const editor = openEditor();
    editor.click("crop");
    confirm(editor);
    assert.equal(editor.activeTool(), "crop");
    assert.equal(editor.canUndo(), false);
  });
});

[
  ["Save", async editor => editor.save()],
  ["Copy", editor => editor.copy(() => editor.click("copy"))],
  ["Crop", async editor => editor.click("crop")]
].forEach(([name, apply]) => {
  test(`one Undo reverts a crop applied through ${name}`, async () => {
    const editor = openEditorWithSelection();
    await apply(editor);
    assert.equal(editor.canUndo(), true);
    editor.click("undo");
    assert.equal(editor.canUndo(), false);
    assertUnchangedImage(editor.save());
  });
});

test("Save keeps a line in place and clips it at the crop boundary", () => {
  const editor = openEditor();
  const line = {start: {x: 90, y: 100}, end: {x: 130, y: 100}};
  editor.addLine(line.start, line.end);
  editor.click("crop");
  editor.drag(100, 80, 200, 150);
  const saved = editor.save();

  const [cropped] = editor.annotations();
  assert.deepEqual(cropped.start, {x: -10, y: 20});
  assert.deepEqual(cropped.end, {x: 30, y: 20});
  assert.deepEqual([saved.width, saved.height], [200, 150]);
  assert.deepEqual([...pixelAt(saved, 0, 20)], RED);
  assert.deepEqual([...pixelAt(saved, 29, 20)], RED);
  assert.deepEqual([...pixelAt(saved, 30, 20)], sourceColor(130, 100));
  assert.deepEqual([...pixelAt(saved, 199, 19)], sourceColor(299, 99));

  editor.click("undo");
  const [restored] = editor.annotations();
  assert.deepEqual({start: restored.start, end: restored.end}, line);
  const full = editor.save();
  assert.deepEqual([full.width, full.height], [600, 400]);
  assert.deepEqual([...pixelAt(full, 90, 100)], RED);
});

test("exporting again does not reapply the previous selection", async () => {
  const editor = openEditorWithSelection();
  editor.save();
  assertShowsSourceRegion(editor.save(), 100, 80, 200, 150);
  const copied = await editor.copy(() => editor.click("copy"));
  assertShowsSourceRegion(copied, 100, 80, 200, 150);
});
