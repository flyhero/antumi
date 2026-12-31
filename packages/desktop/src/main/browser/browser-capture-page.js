// Runs inside the inspected page; kept separate from Electron main’s Node types.
const captureBrowserPage = async (_root, { mode, key, accent }) => {
  const part = (element) => {
    if (element.id) return `${CSS.escape(element.localName)}#${CSS.escape(element.id)}`;
    const names = [...element.classList].filter((name) => /^[a-z_][\w-]*$/i.test(name)).slice(0, 2);
    return CSS.escape(element.localName) + names.map((name) => `.${name}`).join("");
  };
  // The shortest path up from the element that finds it alone.
  const pathTo = (element) => {
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      const own = part(node);
      const alike = [...node.parentElement?.children ?? []].filter((each) => each.localName === node.localName);
      const twin = alike.some((each) => each !== node && each.matches(own));
      parts.unshift(twin ? `${own}:nth-of-type(${alike.indexOf(node) + 1})` : own);
      if (document.querySelectorAll(parts.join(" > ")).length === 1) break;
    }
    return parts.join(" > ");
  };
  const describe = (element, text) => {
    const clone = element?.cloneNode(true);
    if (clone instanceof Element) {
      for (const node of [clone, ...clone.querySelectorAll("input,textarea,script,style")]) {
        node.removeAttribute("value");
        if (node.matches("textarea,script,style")) node.textContent = "";
      }
    }
    const css = element ? getComputedStyle(element) : null;
    const properties = ["display", "position", "width", "height", "margin", "padding", "gap", "font-family", "font-size", "font-weight", "line-height", "color", "background-color", "border", "border-radius", "align-items", "justify-content"];
    const selector = element ? pathTo(element) : null;
    return { url: location.href.slice(0, 4096), title: document.title.slice(0, 500), text: text.slice(0, 16e3), selector: selector?.slice(0, 2e3) ?? null, html: clone instanceof Element ? clone.outerHTML.slice(0, 16e3) : "", styles: Object.fromEntries(css ? properties.map((name) => [name, css.getPropertyValue(name)]) : []) };
  };
  if (mode === "page") return { context: describe(null, ""), clip: null };
  if (mode === "selection") {
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    if (!text) return null;
    const node = selection?.anchorNode;
    return { context: describe(node instanceof Element ? node : node?.parentElement ?? null, text), clip: null };
  }
  return await new Promise((resolve) => {
    const glass = document.createElement("div");
    const box = document.createElement("div");
    Object.assign(glass.style, { position: "fixed", inset: "0", zIndex: "2147483647", cursor: mode === "region" ? "crosshair" : "default", touchAction: "none" });
    Object.assign(box.style, { position: "fixed", pointerEvents: "none", border: `2px solid ${accent}`, boxSizing: "border-box" });
    glass.append(box);
    document.documentElement.append(glass);
    let target = null;
    let start = null;
    let timer;
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(null), 6e4);
    };
    const finish = (result) => {
      clearTimeout(timer);
      window.removeEventListener("keydown", escape, true);
      document.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
      glass.remove();
      Reflect.deleteProperty(window, key);
      resolve(result);
    };
    const rect = (x, y, width, height) => Object.assign(box.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
    const follow = () => {
      if (!target) return;
      const b = target.getBoundingClientRect();
      rect(b.x, b.y, b.width, b.height);
    };
    const finishElement = () => {
      const b = target.getBoundingClientRect();
      const x = Math.max(0, b.x), y = Math.max(0, b.y);
      const width = Math.min(innerWidth, b.right) - x, height = Math.min(innerHeight, b.bottom) - y;
      finish({ context: describe(target, (target.innerText ?? target.textContent ?? "").trim()), clip: width > 0 && height > 0 ? { x, y, width, height } : null });
    };
    const escape = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(null);
    };
    window.addEventListener("keydown", escape, true);
    document.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    Reflect.set(window, key, () => finish(null));
    idle();
    const elementAt = (event) => {
      glass.style.pointerEvents = "none";
      const found = document.elementFromPoint(event.clientX, event.clientY);
      glass.style.pointerEvents = "auto";
      return found;
    };
    glass.addEventListener("pointermove", (event) => {
      if (mode === "region") {
        if (start) rect(Math.min(start.x, event.clientX), Math.min(start.y, event.clientY), Math.abs(start.x - event.clientX), Math.abs(start.y - event.clientY));
        return;
      }
      idle();
      target = elementAt(event);
      follow();
    });
    glass.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      start = { x: event.clientX, y: event.clientY };
      glass.setPointerCapture(event.pointerId);
    });
    glass.addEventListener("pointerup", (event) => {
      if (!start) return;
      event.preventDefault();
      event.stopPropagation();
      if (mode === "element") {
        start = null;
        target = elementAt(event) ?? target;
        if (!target) return finish(null);
        finishElement();
      } else {
        const x = Math.max(0, Math.min(start.x, event.clientX)), y = Math.max(0, Math.min(start.y, event.clientY));
        const width = Math.min(innerWidth - x, Math.abs(start.x - event.clientX)), height = Math.min(innerHeight - y, Math.abs(start.y - event.clientY));
        finish(width >= 3 && height >= 3 ? { context: describe(null, ""), clip: { x, y, width, height } } : null);
      }
    });
  });
};
export {
  captureBrowserPage
};
