// Adapted from PickTarget.ts, PickPreload.ts and AnnotationKeyboard.ts at
// T3 Code c2fcbd79523e0731a6d0ed354c3ec1e36713bb88, and from Orca's
// markup-drawing-model.ts, markup-gesture.ts, markup-shape-hit-test.ts,
// markup-shape-render.ts, element-grab overlay and annotate palette at
// 1d0435cbba5ac4665fe71b2db2e3486fb2920005.
// Copyright (c) 2026 T3 Tools Inc. and Lovecast Inc. MIT. See
// docs/third-party/t3-code-MIT.txt and
// desktop/gpui/src/browser_notes/extensions/ORCA-MIT.txt.
//
// The page draws only the outline, the ink and the tool strip. The comment
// stays in GPUI, so a site never receives the comment's keystrokes.
((id, elementMode) => {
  // PickTarget.ts. Open shadow roots expose their own hit testing.
  function pickElementAtPoint(scope, x, y, isExcluded) {
    for (const candidate of scope.elementsFromPoint(x, y)) {
      if (!scope.contains(candidate) || isExcluded(candidate)) continue;
      const inner = candidate.shadowRoot && pickElementAtPoint(candidate.shadowRoot, x, y, isExcluded);
      return inner ?? candidate;
    }
    return null;
  }

  const normalizeRect = (startX, startY, endX, endY) => ({
    x: Math.min(startX, endX),
    y: Math.min(startY, endY),
    width: Math.abs(endX - startX),
    height: Math.abs(endY - startY),
  });
  const isUsableRect = rect => rect.width >= 3 && rect.height >= 3;
  const unionRects = (rects, padding = 0) => {
    if (rects.length === 0) return null;
    const left = Math.min(...rects.map(rect => rect.x));
    const top = Math.min(...rects.map(rect => rect.y));
    const right = Math.max(...rects.map(rect => rect.x + rect.width));
    const bottom = Math.max(...rects.map(rect => rect.y + rect.height));
    return {
      x: left - padding,
      y: top - padding,
      width: right - left + padding * 2,
      height: bottom - top + padding * 2,
    };
  };

  function positionBox(node, rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      node.style.display = "none";
      return;
    }
    node.style.display = "block";
    node.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
    node.style.width = `${rect.width}px`;
    node.style.height = `${rect.height}px`;
  }

  // Orca markup-drawing-model.ts. Shapes stay in CSS viewport coordinates so
  // the editor anchor and the screenshot crop use the same numbers.
  const MARKUP_COLORS = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#111827", "#ffffff"];
  const MARKUP_WIDTHS = [2, 4, 8];
  const MARKUP_FONT_SIZES = [14, 18, 24, 32, 48];
  const DEFAULT_COLOR = MARKUP_COLORS[0];
  const DEFAULT_WIDTH = 4;
  const DEFAULT_FONT_SIZE = 18;
  const HIGHLIGHT_WIDTH_MULTIPLIER = 4;
  const HIGHLIGHT_ALPHA = 0.35;
  const ERASER_RADIUS = 8;
  const ELLIPSE_MAX_CHORD = 12;
  const ELLIPSE_MIN_SEGMENTS = 16;
  const TOOL_KEYS = {
    v: "select",
    r: "region",
    m: "marquee",
    d: "pen",
    h: "highlight",
    a: "arrow",
    b: "rect",
    o: "ellipse",
    t: "text",
    e: "erase",
  };

  let idSequence = 0;
  function nextId(prefix) {
    idSequence += 1;
    return `${prefix}_${idSequence.toString(36)}`;
  }

  function normalizePoints(from, to) {
    return {
      x: Math.min(from.x, to.x),
      y: Math.min(from.y, to.y),
      width: Math.abs(to.x - from.x),
      height: Math.abs(to.y - from.y),
    };
  }

  function arrowHeadGeometry(from, to, width) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (dx === 0 && dy === 0) return null;
    const angle = Math.atan2(dy, dx);
    const size = Math.max(10, width * 3.5);
    const spread = 0.45;
    return {
      tip: to,
      left: { x: to.x + size * Math.cos(angle + Math.PI - spread), y: to.y + size * Math.sin(angle + Math.PI - spread) },
      right: { x: to.x + size * Math.cos(angle + Math.PI + spread), y: to.y + size * Math.sin(angle + Math.PI + spread) },
    };
  }

  const textCanvas = document.createElement("canvas");
  const textContext = textCanvas.getContext("2d");
  const TEXT_FONT_FAMILY = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  function textInkBox(shape) {
    const halo = Math.max(shape.fontSize / 6, 2);
    if (textContext) {
      textContext.save();
      textContext.font = `600 ${shape.fontSize}px ${TEXT_FONT_FAMILY}`;
      textContext.textBaseline = "top";
      const metrics = textContext.measureText(shape.text);
      textContext.restore();
      return {
        x: shape.at.x - metrics.actualBoundingBoxLeft - halo / 2,
        y: shape.at.y - metrics.actualBoundingBoxAscent - halo / 2,
        width: metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight + halo,
        height: metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent + halo,
      };
    }
    return {
      x: shape.at.x,
      y: shape.at.y,
      width: Math.max(1, shape.text.length * shape.fontSize * 0.62),
      height: Math.max(1, shape.fontSize * 1.2),
    };
  }

  function shapeBounds(shape) {
    if (shape.kind === "pen" || shape.kind === "highlight") {
      const width = shape.kind === "highlight" ? shape.width * HIGHLIGHT_WIDTH_MULTIPLIER : shape.width;
      const padding = width / 2;
      const first = shape.points[0] ?? { x: 0, y: 0 };
      let left = first.x;
      let top = first.y;
      let right = first.x;
      let bottom = first.y;
      for (const point of shape.points) {
        left = Math.min(left, point.x);
        top = Math.min(top, point.y);
        right = Math.max(right, point.x);
        bottom = Math.max(bottom, point.y);
      }
      return { x: left - padding, y: top - padding, width: right - left + padding * 2, height: bottom - top + padding * 2 };
    }
    if (shape.kind === "text") return textInkBox(shape);
    const rect = normalizePoints(shape.from, shape.to);
    const padding = shape.width / 2;
    return { x: rect.x - padding, y: rect.y - padding, width: rect.width + padding * 2, height: rect.height + padding * 2 };
  }

  function rectOutline(rect) {
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    return [
      { x: rect.x, y: rect.y },
      { x: right, y: rect.y },
      { x: right, y: bottom },
      { x: rect.x, y: bottom },
      { x: rect.x, y: rect.y },
    ];
  }

  function ellipseOutline(rect) {
    const rx = rect.width / 2;
    const ry = rect.height / 2;
    const segments = Math.max(
      ELLIPSE_MIN_SEGMENTS,
      Math.ceil((2 * Math.PI * Math.max(rx, ry)) / ELLIPSE_MAX_CHORD),
    );
    const outline = [];
    for (let i = 0; i <= segments; i += 1) {
      const angle = (i / segments) * 2 * Math.PI;
      outline.push({ x: rect.x + rx + rx * Math.cos(angle), y: rect.y + ry + ry * Math.sin(angle) });
    }
    return outline;
  }

  function strokedInk(shape) {
    switch (shape.kind) {
      case "pen":
        return { paths: [shape.points], halfWidth: Math.max(shape.width / 2, 1) };
      case "highlight":
        return { paths: [shape.points], halfWidth: Math.max((shape.width * HIGHLIGHT_WIDTH_MULTIPLIER) / 2, 1) };
      case "arrow": {
        const head = arrowHeadGeometry(shape.from, shape.to, shape.width);
        return {
          paths: head ? [[shape.from, shape.to], [head.left, head.tip, head.right]] : [[shape.from, shape.to]],
          halfWidth: shape.width / 2,
        };
      }
      case "rect":
        return { paths: [rectOutline(normalizePoints(shape.from, shape.to))], halfWidth: shape.width / 2 };
      case "ellipse":
        return { paths: [ellipseOutline(normalizePoints(shape.from, shape.to))], halfWidth: shape.width / 2 };
      default:
        return { paths: [], halfWidth: 0 };
    }
  }

  function pointToSegmentDistance(point, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0
      ? 0
      : Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
    return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
  }

  function cross(origin, a, b) {
    return (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
  }

  function segmentsCross(a1, a2, b1, b2) {
    return cross(a1, a2, b1) * cross(a1, a2, b2) < 0 && cross(b1, b2, a1) * cross(b1, b2, a2) < 0;
  }

  function segmentDistance(a1, a2, b1, b2) {
    if (segmentsCross(a1, a2, b1, b2)) return 0;
    return Math.min(
      pointToSegmentDistance(a1, b1, b2),
      pointToSegmentDistance(a2, b1, b2),
      pointToSegmentDistance(b1, a1, a2),
      pointToSegmentDistance(b2, a1, a2),
    );
  }

  function sweepDistanceToPath(from, to, path) {
    let nearest = path.length === 1 ? pointToSegmentDistance(path[0], from, to) : Infinity;
    for (let i = 1; i < path.length; i += 1) {
      nearest = Math.min(nearest, segmentDistance(from, to, path[i - 1], path[i]));
    }
    return nearest;
  }

  function sweepTouchesBox(from, to, box) {
    if (!box) return false;
    const inside = from.x >= box.x && from.x <= box.x + box.width && from.y >= box.y && from.y <= box.y + box.height;
    return inside || sweepDistanceToPath(from, to, rectOutline(box)) <= ERASER_RADIUS;
  }

  function sweepTouchesShape(shape, from, to) {
    if (shape.kind === "text") return sweepTouchesBox(from, to, textInkBox(shape));
    const ink = strokedInk(shape);
    const reach = ink.halfWidth + ERASER_RADIUS;
    return ink.paths.some(path => sweepDistanceToPath(from, to, path) <= reach);
  }

  function shapesTouchedBySweep(shapes, from, to) {
    return shapes.filter(shape => sweepTouchesShape(shape, from, to));
  }

  function topmostShapeAt(shapes, point) {
    for (let i = shapes.length - 1; i >= 0; i -= 1) {
      if (sweepTouchesShape(shapes[i], point, point)) return shapes[i];
    }
    return undefined;
  }

  function shapePath(shape) {
    if (shape.points.length === 0) return "";
    let path = `M ${shape.points[0].x} ${shape.points[0].y}`;
    for (const point of shape.points.slice(1)) path += ` L ${point.x} ${point.y}`;
    return path;
  }

  function createSvgNode(name) {
    return document.createElementNS("http://www.w3.org/2000/svg", name);
  }

  function shapeNode(shape) {
    const group = createSvgNode("g");
    group.setAttribute("fill", "none");
    group.setAttribute("stroke", shape.color);
    group.setAttribute("stroke-width", String(shape.width ?? 1));
    group.setAttribute("stroke-linecap", "round");
    group.setAttribute("stroke-linejoin", "round");
    switch (shape.kind) {
      case "pen":
      case "highlight": {
        if (shape.kind === "highlight") {
          group.setAttribute("opacity", String(HIGHLIGHT_ALPHA));
          group.setAttribute("stroke-width", String(shape.width * HIGHLIGHT_WIDTH_MULTIPLIER));
        }
        if (shape.points.length === 1) {
          const dot = createSvgNode("circle");
          dot.setAttribute("cx", String(shape.points[0].x));
          dot.setAttribute("cy", String(shape.points[0].y));
          dot.setAttribute("r", String(Math.max(shape.width / 2, 1)));
          dot.setAttribute("fill", shape.color);
          dot.setAttribute("stroke", "none");
          group.appendChild(dot);
        } else {
          const path = createSvgNode("path");
          path.setAttribute("d", shapePath(shape));
          group.appendChild(path);
        }
        break;
      }
      case "arrow": {
        const line = createSvgNode("path");
        line.setAttribute("d", `M ${shape.from.x} ${shape.from.y} L ${shape.to.x} ${shape.to.y}`);
        group.appendChild(line);
        const head = arrowHeadGeometry(shape.from, shape.to, shape.width);
        if (head) {
          const path = createSvgNode("path");
          path.setAttribute("d", `M ${head.left.x} ${head.left.y} L ${head.tip.x} ${head.tip.y} L ${head.right.x} ${head.right.y}`);
          group.appendChild(path);
        }
        break;
      }
      case "rect": {
        const rect = normalizePoints(shape.from, shape.to);
        const node = createSvgNode("rect");
        node.setAttribute("x", String(rect.x));
        node.setAttribute("y", String(rect.y));
        node.setAttribute("width", String(rect.width));
        node.setAttribute("height", String(rect.height));
        group.appendChild(node);
        break;
      }
      case "ellipse": {
        const rect = normalizePoints(shape.from, shape.to);
        const node = createSvgNode("ellipse");
        node.setAttribute("cx", String(rect.x + rect.width / 2));
        node.setAttribute("cy", String(rect.y + rect.height / 2));
        node.setAttribute("rx", String(rect.width / 2));
        node.setAttribute("ry", String(rect.height / 2));
        group.appendChild(node);
        break;
      }
      case "text": {
        const halo = createSvgNode("text");
        halo.setAttribute("x", String(shape.at.x));
        halo.setAttribute("y", String(shape.at.y));
        halo.setAttribute("dominant-baseline", "text-before-edge");
        halo.setAttribute("font-family", TEXT_FONT_FAMILY);
        halo.setAttribute("font-size", String(shape.fontSize));
        halo.setAttribute("font-weight", "600");
        halo.setAttribute("fill", shape.color);
        halo.setAttribute("stroke", shape.color.toLowerCase() === "#ffffff" ? "rgba(0,0,0,0.65)" : "rgba(255,255,255,0.85)");
        halo.setAttribute("stroke-width", String(Math.max(shape.fontSize / 6, 2)));
        halo.setAttribute("paint-order", "stroke");
        halo.textContent = shape.text;
        group.appendChild(halo);
        break;
      }
    }
    return group;
  }

  if (globalThis.threadbearPicker?.id > id) return false;
  globalThis.threadbearPicker?.stop();
  if (!document.documentElement) return false;

  // PickPreload.ts uses a manual popover and closed shadow root so the
  // outline lives over dialogs and is insulated from the site's styles.
  const host = document.createElement("div");
  host.popover = "manual";
  host.style.cssText = "position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;overflow:visible;background:transparent;pointer-events:none";
  const shadow = host.attachShadow({ mode: "closed" });
  const layer = document.createElement("div");
  // Catch pointer sequences above iframe surfaces, including cross-origin ones.
  layer.style.cssText = "position:fixed;inset:0;pointer-events:auto;cursor:crosshair;touch-action:none";
  const content = document.createElement("div");
  content.style.cssText = "position:fixed;inset:0;pointer-events:none";
  const boxes = document.createElement("div");
  boxes.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2";
  const svg = createSvgNode("svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.style.cssText = "position:fixed;inset:0;overflow:visible;pointer-events:none;z-index:1";
  const BOX_STYLE = "position:fixed;top:0;left:0;pointer-events:none;border:2px solid #2563eb;background:#2563eb16;border-radius:3px;box-sizing:border-box;display:none";
  const hoverBox = document.createElement("div");
  hoverBox.style.cssText = BOX_STYLE;
  const marqueeBox = document.createElement("div");
  marqueeBox.style.cssText = BOX_STYLE;
  const pendingBox = document.createElement("div");
  pendingBox.style.cssText = "position:fixed;top:0;left:0;pointer-events:none;border:1px dashed #2563eb;border-radius:3px;box-sizing:border-box;display:none";
  boxes.append(pendingBox, hoverBox, marqueeBox);
  content.append(svg, boxes);
  const chrome = document.createElement("div");
  chrome.style.cssText = [
    "position:fixed", "left:50%", "top:10px", "transform:translateX(-50%)",
    "display:flex", "flex-wrap:wrap", "align-items:center", "gap:2px",
    "max-width:calc(100vw - 16px)", "padding:4px", "border-radius:8px",
    "background:rgba(24,24,27,0.94)", "color:#fafafa",
    "font:12px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif",
    "box-shadow:0 4px 18px rgba(0,0,0,0.35)", "pointer-events:auto", "z-index:10",
  ].join(";");
  shadow.append(layer, content, chrome);

  let tool = elementMode ? "select" : "region";
  let color = DEFAULT_COLOR;
  let width = DEFAULT_WIDTH;
  let fontSize = DEFAULT_FONT_SIZE;
  let selected = new Map();
  let regions = [];
  let shapes = [];
  let past = [];
  let future = [];
  let selectionVersion = 0;
  let shapeRevision = 0;
  let regionViewport = null;
  let dragStart = null;
  let activeShape = null;
  let eraseDrag = null;
  let eraseHistory = null;
  let pendingText = null;
  let textSeq = 0;
  let suspended = false;
  let finished = false;
  let frame = 0;
  let waiting = null;
  let pending = undefined;
  let lastAnchor = null;
  const regionNodes = new Map();
  const toolButtons = new Map();
  let statusText = null;

  function publish(value) {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(value);
    } else {
      pending = value;
    }
  }

  function next() {
    if (finished) return Promise.resolve(null);
    if (pending !== undefined) {
      const value = pending;
      pending = undefined;
      return Promise.resolve(value);
    }
    return new Promise(resolve => { waiting = resolve; });
  }

  function viewport() {
    const visual = window.visualViewport;
    const magnified = visual && visual.scale !== 1;
    return {
      x: visual?.offsetLeft ?? 0,
      y: visual?.offsetTop ?? 0,
      width: magnified ? visual.width : innerWidth,
      height: magnified ? visual.height : innerHeight,
      scrollX, scrollY, scale: visual?.scale ?? 1, devicePixelRatio,
    };
  }

  function sameViewport(a, b) {
    return Object.keys(a).every(key => a[key] === b[key]);
  }

  function clip(rect, view) {
    const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
    return normalizeRect(
      clamp(rect.x, view.x, view.x + view.width),
      clamp(rect.y, view.y, view.y + view.height),
      clamp(rect.x + rect.width, view.x, view.x + view.width),
      clamp(rect.y + rect.height, view.y, view.y + view.height),
    );
  }

  // PickPreload.ts clips the element to scrolling and clipping ancestors.
  function visibleElementRect(element, view) {
    const rect = element.getBoundingClientRect();
    let left = Math.max(view.x, rect.left);
    let top = Math.max(view.y, rect.top);
    let right = Math.min(view.x + view.width, rect.right);
    let bottom = Math.min(view.y + view.height, rect.bottom);
    if (getComputedStyle(element).position !== "fixed") {
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor === document.body || ancestor === document.documentElement) break;
        const style = getComputedStyle(ancestor);
        const bounds = ancestor.getBoundingClientRect();
        const clipLeft = bounds.left + ancestor.clientLeft;
        const clipTop = bounds.top + ancestor.clientTop;
        if (style.overflowX !== "visible") {
          left = Math.max(left, clipLeft);
          right = Math.min(right, clipLeft + ancestor.clientWidth);
        }
        if (style.overflowY !== "visible") {
          top = Math.max(top, clipTop);
          bottom = Math.min(bottom, clipTop + ancestor.clientHeight);
        }
      }
    }
    return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  function describeRawElement(element) {
    const tag = element.tagName.toLowerCase();
    const id = element.id ? `#${element.id}` : "";
    const classes = element instanceof HTMLElement && typeof element.className === "string"
      ? element.className
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map(name => `.${name}`)
          .join("")
      : "";
    return `${tag}${id}${classes}`;
  }

  function createLabel() {
    const label = document.createElement("div");
    label.style.cssText = "position:fixed;pointer-events:none;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;max-width:280px;padding:2px 6px;border-radius:4px;background:#2563eb;color:#fff;font:11px/1.4 ui-sans-serif,system-ui,sans-serif;box-shadow:0 1px 4px rgba(0,0,0,0.25)";
    return label;
  }

  function updateSelectedVisual(target) {
    if (!target.element.isConnected) {
      target.outline.style.display = "none";
      target.label.style.display = "none";
      return;
    }
    const rect = visibleElementRect(target.element, viewport());
    positionBox(target.outline, rect);
    if (rect.width === 0 || rect.height === 0) {
      target.label.style.display = "none";
      return;
    }
    target.label.textContent = describeRawElement(target.element);
    target.label.style.display = "block";
    target.label.style.transform = `translate(${Math.max(4, rect.x)}px, ${Math.max(4, rect.y - 22)}px)`;
  }

  function removeSelected(target) {
    selected.delete(target.element);
    target.outline.remove();
    target.label.remove();
  }

  function addSelected(element) {
    if (selected.has(element)) return;
    const target = {
      element,
      outline: document.createElement("div"),
      label: createLabel(),
    };
    target.outline.style.cssText = BOX_STYLE;
    selected.set(element, target);
    boxes.append(target.outline, target.label);
    updateSelectedVisual(target);
  }

  function clearSelection() {
    for (const target of selected.values()) {
      target.outline.remove();
      target.label.remove();
    }
    selected = new Map();
    for (const node of regionNodes.values()) node.remove();
    regionNodes.clear();
    regions = [];
    regionViewport = null;
    hoverBox.style.display = "none";
    marqueeBox.style.display = "none";
  }

  function addRegion(rect, view) {
    const region = { id: nextId("region"), rect };
    regions.push(region);
    const node = document.createElement("div");
    node.style.cssText = "position:fixed;top:0;left:0;pointer-events:none;border:2px solid #2563eb;background:#2563eb10;border-radius:3px;box-sizing:border-box;display:none";
    node.dataset.regionId = region.id;
    positionBox(node, clip(rect, view));
    boxes.appendChild(node);
    regionNodes.set(region.id, node);
    regionViewport = view;
  }

  function refreshRegions(view) {
    if (regions.length > 0 && !sameViewport(view, regionViewport)) {
      for (const node of regionNodes.values()) node.remove();
      regionNodes.clear();
      regions = [];
      regionViewport = null;
      return true;
    }
    for (const region of regions) {
      const node = regionNodes.get(region.id);
      if (!node) continue;
      positionBox(node, clip(region.rect, view));
    }
    return false;
  }

  function selectElementsInRect(rect) {
    const candidates = Array.from(document.querySelectorAll("body *"))
      .filter(element => element.localName !== "iframe" && element !== host && !host.contains(element))
      .map(element => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect: candidate }) => {
        if (candidate.width < 2 || candidate.height < 2) return false;
        return !(candidate.right < rect.x || candidate.left > rect.x + rect.width || candidate.bottom < rect.y || candidate.top > rect.y + rect.height);
      })
      .filter(({ element, rect: candidate }) => {
        const centerX = candidate.left + candidate.width / 2;
        const centerY = candidate.top + candidate.height / 2;
        return centerX >= rect.x && centerX <= rect.x + rect.width && centerY >= rect.y
          && centerY <= rect.y + rect.height
          && (element.children.length === 0
            || element instanceof HTMLButtonElement
            || element instanceof HTMLAnchorElement
            || element.getAttribute("role") === "button");
      })
      .sort((left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height)
      .slice(0, 20);
    for (const candidate of candidates) addSelected(candidate.element);
    return candidates.length;
  }

  function pickFromPoint(clientX, clientY) {
    return pickElementAtPoint(
      document,
      clientX,
      clientY,
      element => element === host || element === document.documentElement || element === document.body,
    );
  }

  function hasDrawing() {
    return shapes.length > 0 || activeShape !== null || pendingText !== null;
  }

  function targetName() {
    const drawing = hasDrawing();
    if (selected.size === 0 && regions.length === 0 && drawing) return "drawing";
    if (selected.size === 1 && regions.length === 0 && !drawing) {
      return selected.values().next().value.element.localName;
    }
    if (selected.size === 0 && regions.length === 1 && !drawing) return "region";
    return selected.size > 0 || regions.length > 0 || drawing ? "multi" : null;
  }

  function targetRects() {
    const view = viewport();
    const rects = [];
    for (const target of selected.values()) {
      if (!target.element.isConnected) continue;
      const rect = visibleElementRect(target.element, view);
      if (rect.width > 0 && rect.height > 0) rects.push(rect);
    }
    for (const region of regions) {
      if (sameViewport(view, regionViewport)) {
        const rect = clip(region.rect, view);
        if (rect.width > 0 && rect.height > 0) rects.push(rect);
      }
    }
    for (const shape of shapes) rects.push(shapeBounds(shape));
    if (activeShape) rects.push(shapeBounds(activeShape));
    if (pendingText) rects.push({ x: pendingText.x - 8, y: pendingText.y - 8, width: 16, height: 16 });
    return rects;
  }

  function stamp() {
    const view = viewport();
    const rect = unionRects(targetRects());
    return rect && isUsableRect(rect) ? {
      view,
      rect,
      target: targetName(),
      selectionVersion,
      tool,
      shapeCount: shapes.length + (activeShape ? 1 : 0),
      shapeRevision,
      textRequest: pendingText ? { id: pendingText.id, x: pendingText.x, y: pendingText.y } : null,
    } : null;
  }

  // A clipped target in visual-viewport fractions lets the app place its
  // own editor without adopting the page's zoom, scroll or pixel scale.
  function editorAnchor(current) {
    if (!current) return null;
    const { view, rect } = current;
    return {
      x: (rect.x - view.x) / view.width,
      y: (rect.y - view.y) / view.height,
      w: rect.width / view.width,
      h: rect.height / view.height,
    };
  }

  function exportElements() {
    const view = viewport();
    return Array.from(selected.values(), target => ({
      tag: target.element.localName,
      label: describeRawElement(target.element),
      rect: visibleElementRect(target.element, view),
    }));
  }

  function exportRegions() {
    return regions.map(region => ({ id: region.id, rect: { ...region.rect } }));
  }

  function exportShapes() {
    return shapes.map(shape => JSON.parse(JSON.stringify(shape)));
  }

  function publishTarget(current, flags = {}) {
    const anchor = editorAnchor(current);
    lastAnchor = JSON.stringify(anchor);
    if (!flags.moved) selectionVersion += 1;
    // The rich fields are the handoff for a parent that wants the full model.
    // The current GPUI Selection reads target, anchor and version, so older
    // readers ignore these without a PageNote change.
    publish({
      target: targetName(),
      anchor,
      selectionVersion,
      tool,
      shapeCount: shapes.length,
      shapeRevision,
      textRequest: pendingText ? { id: pendingText.id, x: pendingText.x, y: pendingText.y } : null,
      elements: exportElements(),
      regions: exportRegions(),
      shapes: exportShapes(),
      ...flags,
    });
    updateStatus();
  }

  function renderShapes() {
    svg.replaceChildren();
    for (const shape of shapes) svg.appendChild(shapeNode(shape));
    if (activeShape) svg.appendChild(shapeNode(activeShape));
    updatePendingBox();
    updateStatus();
  }

  function record(before) {
    if (before === shapes) return;
    past.push(before);
    future = [];
    shapeRevision += 1;
  }

  function undo() {
    if (activeShape) {
      activeShape = null;
      dragStart = null;
      renderShapes();
      publishTarget(stamp());
      return;
    }
    if (past.length === 0) return;
    future.unshift(shapes);
    shapes = past.pop();
    shapeRevision += 1;
    renderShapes();
    publishTarget(stamp());
  }

  function redo() {
    if (future.length === 0) return;
    past.push(shapes);
    shapes = future.shift();
    shapeRevision += 1;
    renderShapes();
    publishTarget(stamp());
  }

  function setTool(nextTool) {
    if (tool === nextTool) return;
    if (pendingText) clearPendingText();
    tool = nextTool;
    dragStart = null;
    activeShape = null;
    eraseDrag = null;
    eraseHistory = null;
    hoverBox.style.display = "none";
    marqueeBox.style.display = "none";
    renderShapes();
    refreshToolbar();
    publishTarget(stamp());
  }

  function setColor(nextColor) {
    color = nextColor;
    refreshToolbar();
  }

  function cycleWidth() {
    width = MARKUP_WIDTHS[(MARKUP_WIDTHS.indexOf(width) + 1) % MARKUP_WIDTHS.length];
    refreshToolbar();
  }

  function cycleFontSize() {
    fontSize = MARKUP_FONT_SIZES[(MARKUP_FONT_SIZES.indexOf(fontSize) + 1) % MARKUP_FONT_SIZES.length];
    refreshToolbar();
  }

  function createButton(parent, label, title, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.style.cssText = "height:24px;padding:0 6px;border:0;border-radius:4px;background:transparent;color:#e4e4e7;font:12px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer;white-space:nowrap";
    button.addEventListener("click", event => {
      if (!event.isTrusted) return;
      onClick();
    });
    button.addEventListener("pointerdown", event => event.stopPropagation());
    parent.appendChild(button);
    return button;
  }

  function buildToolbar() {
    const tools = [
      ["select", "Select", "Select elements (V)"],
      ["region", "Area", "Draw an area (R)"],
      ["marquee", "Group", "Select several elements (M)"],
      ["pen", "Draw", "Draw freehand (D)"],
      ["highlight", "Highlight", "Highlight freehand (H)"],
      ["arrow", "Arrow", "Draw an arrow (A)"],
      ["rect", "Box", "Draw a box (B)"],
      ["ellipse", "Oval", "Draw an oval (O)"],
      ["text", "Text", "Place text (T)"],
      ["erase", "Erase", "Remove an annotation (E)"],
    ];
    for (const [candidate, label, title] of tools) {
      toolButtons.set(candidate, createButton(chrome, label, title, () => setTool(candidate)));
    }
    const separator = document.createElement("span");
    separator.style.cssText = "width:1px;height:16px;background:#3f3f46;margin:0 3px";
    chrome.appendChild(separator);
    for (const swatch of MARKUP_COLORS) {
      const button = document.createElement("button");
      button.type = "button";
      button.title = `Use ${swatch}`;
      button.setAttribute("aria-label", `Use ${swatch}`);
      button.style.cssText = `width:16px;height:16px;border-radius:50%;border:1px solid rgba(255,255,255,.6);background:${swatch};cursor:pointer;padding:0`;
      button.addEventListener("click", event => {
        if (event.isTrusted) setColor(swatch);
      });
      button.addEventListener("pointerdown", event => event.stopPropagation());
      chrome.appendChild(button);
    }
    const widthButton = createButton(chrome, `${width}px`, "Change drawing width", cycleWidth);
    widthButton.dataset.role = "width";
    const fontButton = createButton(chrome, `${fontSize}px`, "Change text size", cycleFontSize);
    fontButton.dataset.role = "font";
    const undoButton = createButton(chrome, "Undo", "Undo the last drawing (Ctrl/Cmd+Z)", undo);
    undoButton.dataset.role = "undo";
    const redoButton = createButton(chrome, "Redo", "Redo the last drawing (Ctrl/Cmd+Shift+Z)", redo);
    redoButton.dataset.role = "redo";
    statusText = document.createElement("span");
    statusText.style.cssText = "margin-left:4px;color:#a1a1aa;white-space:nowrap";
    chrome.appendChild(statusText);
  }

  function refreshToolbar() {
    for (const [candidate, button] of toolButtons) {
      const active = candidate === tool;
      button.style.background = active ? "#2563eb" : "transparent";
      button.style.color = active ? "#fff" : "#e4e4e7";
    }
    for (const button of chrome.querySelectorAll("button[data-role]")) {
      if (button.dataset.role === "width") button.textContent = `${width}px`;
      if (button.dataset.role === "font") button.textContent = `${fontSize}px`;
      if (button.dataset.role === "undo") button.disabled = past.length === 0 && !activeShape;
      if (button.dataset.role === "redo") button.disabled = future.length === 0;
    }
    if (statusText) {
      const count = selected.size + regions.length + shapes.length + (activeShape ? 1 : 0) + (pendingText ? 1 : 0);
      statusText.textContent = count === 0 ? "Choose or draw a target" : `${count} target${count === 1 ? "" : "s"}`;
    }
  }

  function updateStatus() {
    refreshToolbar();
  }

  function updatePendingBox() {
    if (!pendingText) {
      positionBox(pendingBox, null);
      return;
    }
    positionBox(pendingBox, { x: pendingText.x - 8, y: pendingText.y - 8, width: 16, height: 16 });
  }

  function clearPendingText() {
    pendingText = null;
    positionBox(pendingBox, null);
  }

  function addText(requestId, x, y, text) {
    if (!pendingText || pendingText.id !== requestId) return false;
    if (typeof text !== "string" || text.length === 0 || text.length > 2000) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const at = { x, y };
    if (Math.abs(at.x - pendingText.x) > 1 || Math.abs(at.y - pendingText.y) > 1) return false;
    clearPendingText();
    record(shapes);
    shapes = [...shapes, { kind: "text", id: nextId("text"), color, at, text, fontSize }];
    renderShapes();
    publishTarget(stamp());
    return true;
  }

  function cancelText(requestId) {
    if (!pendingText || pendingText.id !== requestId) return false;
    clearPendingText();
    renderShapes();
    publishTarget(stamp());
    return true;
  }

  function eraseAt(point) {
    for (const target of [...selected.values()].reverse()) {
      const rect = target.element.getBoundingClientRect();
      if (point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom) {
        removeSelected(target);
        return true;
      }
    }
    const regionIndex = regions.findIndex(region => point.x >= region.rect.x && point.x <= region.rect.x + region.rect.width && point.y >= region.rect.y && point.y <= region.rect.y + region.rect.height);
    if (regionIndex >= 0) {
      const [removed] = regions.splice(regionIndex, 1);
      regionNodes.get(removed.id)?.remove();
      regionNodes.delete(removed.id);
      return true;
    }
    const shape = topmostShapeAt(shapes, point);
    if (shape) {
      if (!eraseHistory) eraseHistory = shapes;
      shapes = shapes.filter(candidate => candidate !== shape);
      renderShapes();
      return true;
    }
    return false;
  }

  function eraseSweep(from, to) {
    const touched = shapesTouchedBySweep(shapes, from, to);
    if (touched.length === 0) return false;
    if (!eraseHistory) eraseHistory = shapes;
    const ids = new Set(touched.map(shape => shape.id));
    shapes = shapes.filter(shape => !ids.has(shape.id));
    renderShapes();
    return true;
  }

  function onPointerDown(event) {
    block(event);
    if (suspended || !event.isPrimary || event.button !== 0) return;
    layer.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    if (pendingText && tool !== "text") clearPendingText();
    if (tool === "select") {
      // Select on release, as the existing picker did: the press gives the
      // page focus, and the app takes the keyboard back only after the pick.
      dragStart = point;
      return;
    }
    if (tool === "erase") {
      eraseHistory = null;
      eraseDrag = { last: point, pointerId: event.pointerId };
      eraseAt(point);
      publishTarget(stamp());
      return;
    }
    if (tool === "text") {
      pendingText = { id: ++textSeq, x: point.x, y: point.y };
      updatePendingBox();
      renderShapes();
      publishTarget(stamp());
      return;
    }
    dragStart = point;
    if (tool === "pen" || tool === "highlight") {
      activeShape = { kind: tool, id: nextId(tool), color, width, points: [point] };
    } else if (tool === "arrow" || tool === "rect" || tool === "ellipse") {
      activeShape = { kind: tool, id: nextId(tool), color, width, from: point, to: point };
    }
    renderShapes();
  }

  function onPointerMove(event) {
    if (suspended || !event.isPrimary) return;
    const point = { x: event.clientX, y: event.clientY };
    if (tool === "select" && dragStart === null) {
      const target = pickFromPoint(point.x, point.y);
      positionBox(hoverBox, target ? visibleElementRect(target, viewport()) : null);
      return;
    }
    hoverBox.style.display = "none";
    if ((tool === "region" || tool === "marquee") && dragStart) {
      positionBox(marqueeBox, clip(normalizeRect(dragStart.x, dragStart.y, point.x, point.y), viewport()));
      return;
    }
    if (tool === "erase" && eraseDrag) {
      eraseSweep(eraseDrag.last, point);
      eraseDrag.last = point;
      return;
    }
    if (!dragStart || !activeShape) return;
    if (activeShape.kind === "pen" || activeShape.kind === "highlight") {
      activeShape.points.push(point);
    } else {
      activeShape.to = point;
    }
    renderShapes();
  }

  function onPointerUp(event) {
    if (suspended) return;
    if (eraseDrag) {
      if (eraseHistory && eraseHistory !== shapes) record(eraseHistory);
      eraseDrag = null;
      eraseHistory = null;
      publishTarget(stamp());
      return;
    }
    if (!dragStart) return;
    block(event);
    const point = { x: event.clientX, y: event.clientY };
    if (tool === "select") {
      const target = pickFromPoint(point.x, point.y);
      if (!target) {
        if (!event.shiftKey) clearSelection();
      } else if (target.localName === "iframe") {
        dragStart = null;
        publishTarget(stamp(), { frame: true });
        return;
      } else if (selected.has(target)) {
        removeSelected(selected.get(target));
      } else {
        if (!event.shiftKey) {
          for (const previous of Array.from(selected.values())) removeSelected(previous);
        }
        addSelected(target);
      }
      dragStart = null;
      renderShapes();
      publishTarget(stamp());
      return;
    }
    if (tool === "region" || tool === "marquee") {
      const rect = clip(normalizeRect(dragStart.x, dragStart.y, point.x, point.y), viewport());
      marqueeBox.style.display = "none";
      if (isUsableRect(rect)) {
        if (tool === "region") addRegion(rect, viewport());
        else if (selectElementsInRect(rect) === 0) addRegion(rect, viewport());
      } else {
        dragStart = null;
        marqueeBox.style.display = "none";
        publishTarget(stamp(), { small: true });
        return;
      }
    } else if (activeShape) {
      if (activeShape.kind === "pen" || activeShape.kind === "highlight") {
        if (activeShape.points.length > 1) {
          record(shapes);
          shapes = [...shapes, activeShape];
        }
      } else {
        const rect = normalizePoints(activeShape.from, activeShape.to);
        if (isUsableRect(rect)) {
          record(shapes);
          shapes = [...shapes, activeShape];
        }
      }
    }
    dragStart = null;
    activeShape = null;
    renderShapes();
    publishTarget(stamp());
  }

  function onPointerCancel() {
    dragStart = null;
    activeShape = null;
    eraseDrag = null;
    eraseHistory = null;
    marqueeBox.style.display = "none";
    renderShapes();
    publishTarget(stamp());
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && !event.isComposing) {
      block(event);
      if (pendingText) {
        clearPendingText();
        renderShapes();
        publishTarget(stamp());
        return;
      }
      stop();
      return;
    }
    const path = event.composedPath?.() ?? [event.target];
    const target = path[0];
    if (target instanceof Element && (target.matches("input, textarea, select") || target.isContentEditable)) return;
    if (event.isComposing || typeof event.key !== "string") return;
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && key === "z") {
      block(event);
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && key === "y") {
      block(event);
      redo();
      return;
    }
    const nextTool = TOOL_KEYS[key];
    if (nextTool) {
      block(event);
      setTool(nextTool);
    }
  }

  function onWheel(event) {
    if (suspended || event.ctrlKey || event.metaKey || event.deltaMode !== 0) return;
    // The overlay catches wheel events too. Preserve scrolling in nested panes.
    for (let node = pickFromPoint(event.clientX, event.clientY); node; node = node.parentElement ?? node.getRootNode().host) {
      const style = getComputedStyle(node);
      const canScroll = (direction, offset, range, overflow) =>
        /auto|scroll/.test(overflow) && (direction < 0 ? offset > 0 : direction > 0 && offset < range);
      if (canScroll(event.deltaY, node.scrollTop, node.scrollHeight - node.clientHeight, style.overflowY) ||
          canScroll(event.deltaX, node.scrollLeft, node.scrollWidth - node.clientWidth, style.overflowX)) {
        block(event);
        node.scrollBy(event.deltaX, event.deltaY);
        return;
      }
    }
  }

  function block(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function raiseOverlay() {
    if (suspended || finished) return;
    const parent = document.activeElement?.closest("dialog:modal") ??
      Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.documentElement;
    if (host.parentElement !== parent) parent.appendChild(host);
    if (!host.matches(":popover-open")) host.showPopover();
  }

  function onPageToggle(event) {
    if (event.target !== host && !suspended) {
      if (host.matches(":popover-open")) host.hidePopover();
      raiseOverlay();
    }
  }

  const controller = new AbortController();
  const listen = { capture: true, passive: false, signal: controller.signal };
  layer.addEventListener("pointerdown", onPointerDown, listen);
  layer.addEventListener("pointermove", onPointerMove, listen);
  layer.addEventListener("pointerup", onPointerUp, listen);
  layer.addEventListener("pointercancel", onPointerCancel, listen);
  for (const name of ["mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "dragstart"]) {
    layer.addEventListener(name, block, listen);
  }
  layer.addEventListener("wheel", onWheel, listen);
  window.addEventListener("keydown", onKeyDown, listen);
  document.addEventListener("toggle", onPageToggle, listen);
  const detachObserver = new MutationObserver(() => {
    if (!host.isConnected || !host.matches(":popover-open")) raiseOverlay();
  });

  function drawnFrame() {
    if (finished) return;
    if (!suspended && !dragStart) {
      const view = viewport();
      let lost = false;
      for (const target of [...selected.values()]) {
        if (!target.element.isConnected) {
          removeSelected(target);
          lost = true;
        } else {
          updateSelectedVisual(target);
        }
      }
      const regionsLost = refreshRegions(view);
      if (lost || regionsLost) publishTarget(stamp(), { lost: true });
      const current = stamp();
      if (current && JSON.stringify(editorAnchor(current)) !== lastAnchor) {
        // The next actual selection or error in the same frame wins.
        publishTarget(current, { moved: true });
      } else if (!current && (selected.size > 0 || regions.length > 0)) {
        // A selected target scrolled or clipped out of view: drop it as the
        // existing picker did, rather than leaving stale lines over the page.
        clearSelection();
        publishTarget(null, { lost: true });
      }
    }
    frame = requestAnimationFrame(drawnFrame);
  }

  function stop() {
    if (finished) return;
    finished = true;
    controller.abort();
    detachObserver.disconnect();
    cancelAnimationFrame(frame);
    host.remove();
    publish(null);
  }

  async function prepare() {
    const before = stamp();
    if (!before) return null;
    suspended = true;
    chrome.style.visibility = "hidden";
    hoverBox.style.display = "none";
    marqueeBox.style.display = "none";
    pendingBox.style.display = "none";
    for (const target of selected.values()) {
      target.outline.style.display = "none";
      target.label.style.display = "none";
    }
    for (const node of regionNodes.values()) node.style.display = "none";
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return before;
  }

  function switchMode(useElement) {
    if (pendingText) clearPendingText();
    tool = useElement ? "select" : "region";
    clearSelection();
    dragStart = null;
    activeShape = null;
    renderShapes();
    refreshToolbar();
    publishTarget(stamp());
  }

  buildToolbar();
  refreshToolbar();
  renderShapes();
  globalThis.threadbearPicker = {
    id, next, stop, stamp, prepare, switchMode, setTool, undo, redo,
    addText, cancelText,
  };
  detachObserver.observe(document.documentElement, { childList: true, subtree: true });
  raiseOverlay();
  frame = requestAnimationFrame(drawnFrame);
  return true;
})
