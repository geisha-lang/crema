// Crema Web Host (`host/web/crema.js`)
// Zero-dependency ES Module executing Crema's 8-byte word-aligned binary `DrawList`
// from Geisha's native WebAssembly GC (`wasm-gc`) module onto HiDPI HTML5 Canvas2D,
// with transparent `<input>` CJK IME proxy and native WasmGC memory management.

const DEFAULT_FONTS = {
  sans: 'system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif',
  serif: 'Georgia, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", serif',
  mono: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
};

const COLOR_CACHE = new Map();

function unpackCssColor(col) {
  const u = col >>> 0;
  if (u === 0) return "";
  let cached = COLOR_CACHE.get(u);
  if (cached !== undefined) return cached;
  const r = (u >>> 24) & 255;
  const g = (u >>> 16) & 255;
  const b = (u >>> 8) & 255;
  const a = u & 255;
  cached = a === 255 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`;
  if (COLOR_CACHE.size < 4096) COLOR_CACHE.set(u, cached);
  return cached;
}

const TEXT_ENCODER = new TextEncoder();

function resolveAssetUrl(url) {
  if (!url || typeof url !== "string") return "";
  try {
    const base =
      (typeof document !== "undefined" && document && document.baseURI) ||
      (typeof location !== "undefined" && location && location.href) ||
      import.meta.url;
    return new URL(url, base).href;
  } catch (_) {
    return url;
  }
}

function deriveGlueUrl(resolvedWasmUrl) {
  if (!resolvedWasmUrl) return "";
  try {
    const u = new URL(resolvedWasmUrl);
    u.pathname = u.pathname.replace(/\.wasm$/, ".mjs");
    return u.href;
  } catch (_) {
    return resolvedWasmUrl.replace(/\.wasm(\?[^#]*)?(#.*)?$/, ".mjs$1$2");
  }
}

function wrapInstanceExports(rawExports) {
  const wrapped = Object.assign(Object.create(null), rawExports);
  const toWasmStr =
    typeof rawExports.__geisha_str_new === "function" &&
    typeof rawExports.__geisha_str_set === "function"
      ? (s) => {
          const u = TEXT_ENCODER.encode(s == null ? "" : String(s));
          const ref = rawExports.__geisha_str_new(u.length);
          for (let i = 0; i < u.length; i++) rawExports.__geisha_str_set(ref, i, u[i]);
          return ref;
        }
      : (s) => (s == null ? "" : String(s));

  if (typeof rawExports.crema_step_frame === "function") {
    wrapped.crema_step_frame = (dt, w, h) => rawExports.crema_step_frame(dt, w, h) !== 0;
  }
  if (typeof rawExports.crema_text_input === "function") {
    wrapped.crema_text_input = (id, val) =>
      rawExports.crema_text_input(toWasmStr(id), toWasmStr(val));
  }
  if (typeof rawExports.crema_text_submit === "function") {
    wrapped.crema_text_submit = (id) => rawExports.crema_text_submit(toWasmStr(id));
  }
  if (typeof rawExports.crema_key_down === "function") {
    wrapped.crema_key_down = (key) => rawExports.crema_key_down(toWasmStr(key));
  }
  return wrapped;
}

export async function mountCremaApp(options = {}) {
  const canvas = options.canvas || document.getElementById("crema-canvas");
  const imeInput =
    "imeInput" in options
      ? options.imeInput
      : typeof document !== "undefined" && typeof document.getElementById === "function"
        ? document.getElementById("crema-ime")
        : null;
  const wasmUrl = options.wasmUrl || "./app.wasm";
  const assetsPrefix = options.assetsPrefix || "";
  const fitVisualViewport = options.fitVisualViewport !== false;
  const captureWheel = options.captureWheel !== false;
  const onClearBg = typeof options.onClearBg === "function" ? options.onClearBg : null;
  const fonts = {
    sans: options.fonts?.sans || DEFAULT_FONTS.sans,
    serif: options.fonts?.serif || DEFAULT_FONTS.serif,
    mono: options.fonts?.mono || DEFAULT_FONTS.mono,
  };

  const ctx = canvas.getContext("2d", { alpha: false });

  let cssW = Math.max(320, canvas.clientWidth || window.innerWidth);
  let cssH = Math.max(220, canvas.clientHeight || window.innerHeight);
  let layoutH = cssH;
  let dpr = Math.min(2.0, window.devicePixelRatio || 1);
  let lastDrawSnap = null;
  let snapWordBuf = new ArrayBuffer(0);
  let snapImeId = "";
  const fontCache = new Map();
  function resolveFontStr(famCode, weight, sz) {
    const key = `${famCode}:${weight}:${sz}`;
    let s = fontCache.get(key);
    if (s === undefined) {
      const fam = famCode === 1 ? fonts.serif : famCode === 2 ? fonts.mono : fonts.sans;
      s = `${weight} ${sz}px ${fam}`;
      if (fontCache.size < 512) fontCache.set(key, s);
    }
    return s;
  }

  function syncCanvasSize() {
    cssW = Math.max(320, canvas.clientWidth || window.innerWidth);
    cssH = Math.max(220, canvas.clientHeight || window.innerHeight);
    const vv = window.visualViewport;
    layoutH = fitVisualViewport && vv
      ? Math.max(220, Math.min(cssH, Math.round(vv.height)))
      : cssH;
    dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(cssH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
      if (lastDrawSnap) repaintCachedFrame();
    }
  }
  function syncVisualViewport() {
    const vv = window.visualViewport;
    if (!vv || !fitVisualViewport) return;
    layoutH = Math.max(220, Math.min(cssH, Math.round(vv.height)));
    if (window.scrollY !== 0) window.scrollTo(0, 0);
  }
  window.addEventListener("resize", syncCanvasSize);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncVisualViewport);
    window.visualViewport.addEventListener("scroll", syncVisualViewport);
  }
  syncCanvasSize();

  // Cached image pool for OP_IMAGE
  const imageCache = new Map();
  function getImage(key) {
    let img = imageCache.get(key);
    if (!img) {
      img = new Image();
      img.decoding = "async";
      img.src = key.startsWith("/") || key.startsWith("http") || key.startsWith("data:")
        ? key
        : `${assetsPrefix}${key}`;
      imageCache.set(key, img);
    }
    return img;
  }

  let wasmExports = null;
  let activeImeId = "";
  let lastImeKey = "none";
  let lastCaretActivityMs = 0;
  let lastRenderedBlinkOn = true;
  let lastImeRender = null;
  let pendingClickX = null;
  let pendingFocusClick = null;
  let blurringFromHost = false;
  let isComposing = false;
  let lastDispatchedImeVal = "";
  let frameCount = 0;
  let presentCount = 0;

  const computeBlinkOn = (now) => (now - lastCaretActivityMs < 480) || (Math.floor(now / 530) % 2 === 0);

  function readStr(val) {
    return val == null ? "" : String(val);
  }

  function writeStr(str) {
    return str == null ? "" : String(str);
  }

  function invokeWasm(fn) {
    return fn();
  }

  function syncImeBox(info) {
    if (!imeInput) return;
    if (!info) {
      if (lastImeKey !== "none") {
        lastImeKey = "none";
        imeInput.style.left = "-9999px";
        imeInput.style.top = "0px";
        imeInput.style.width = "1px";
        imeInput.style.height = "1px";
        imeInput.style.pointerEvents = "none";
      }
      return;
    }
    const padPx = Math.max(0, Math.round(info.padX || 0));
    const key = `${info.id}:${Math.round(info.x)},${Math.round(info.y)},${Math.round(info.w)},${Math.round(info.h)},${padPx}`;
    if (key !== lastImeKey) {
      lastImeKey = key;
      imeInput.style.left = `${info.x}px`;
      imeInput.style.top = `${info.y}px`;
      imeInput.style.width = `${info.w}px`;
      imeInput.style.height = `${info.h}px`;
      imeInput.style.paddingLeft = `${padPx}px`;
      imeInput.style.paddingRight = `${padPx}px`;
      imeInput.style.pointerEvents = "auto";
    }
    if (document.activeElement !== imeInput && imeInput.value !== info.val) {
      imeInput.value = info.val;
    }
  }

  function caretIndexFromX(text, clickX, boxX, padX, scrollX, fontStr) {
    if (!text || text.length === 0) return 0;
    const ix = boxX + padX;
    const relX = clickX - ix + (scrollX || 0);
    if (relX <= 0) return 0;
    ctx.save();
    if (fontStr) ctx.font = fontStr;
    let prevW = 0;
    let i = 0;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      const cpLen = (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) ? 2 : 1;
      const nextW = ctx.measureText(text.slice(0, i + cpLen)).width;
      if (relX < (prevW + nextW) * 0.5) {
        ctx.restore();
        return i;
      }
      prevW = nextW;
      i += cpLen;
    }
    ctx.restore();
    return text.length;
  }

  function renderDrawListArrays(i32, f64, wordCount, getStr, isCachedRepaint = false, imeClip = null) {
    let frameIme = null;
    let seenImeId = "";
    const hasClipBox = imeClip !== null;
    const cL = hasClipBox ? imeClip.bx - 2 : 0;
    const cT = hasClipBox ? imeClip.by - 2 : 0;
    const cR = hasClipBox ? imeClip.bx + imeClip.bw + 2 : 0;
    const cB = hasClipBox ? imeClip.by + imeClip.bh + 2 : 0;

    ctx.save();
    ctx.scale(dpr, dpr);
    if (hasClipBox) {
      ctx.beginPath();
      ctx.rect(cL, cT, cR - cL, cB - cT);
      ctx.clip();
    }

    let curFill = "";
    let curStroke = "";
    let curFont = "";
    let curAlign = "";
    let curLineW = -1;
    let curLineCap = "";
    let curLineJoin = "";
    const resetTracked = () => {
      curFill = "";
      curStroke = "";
      curFont = "";
      curAlign = "";
      curLineW = -1;
      curLineCap = "";
      curLineJoin = "";
    };
    const setFill = (c) => {
      if (curFill !== c) {
        ctx.fillStyle = c;
        curFill = c;
      }
    };
    const setStroke = (c) => {
      if (curStroke !== c) {
        ctx.strokeStyle = c;
        curStroke = c;
      }
    };
    const setLineW = (lw) => {
      if (curLineW !== lw) {
        ctx.lineWidth = lw;
        curLineW = lw;
      }
    };
    const setLineJoinCap = () => {
      if (curLineJoin !== "round") {
        ctx.lineJoin = "round";
        curLineJoin = "round";
      }
      if (curLineCap !== "round") {
        ctx.lineCap = "round";
        curLineCap = "round";
      }
    };

    let w = 0;
    while (w < wordCount) {
      const op = i32[w * 2];
      const aux = i32[w * 2 + 1];
      switch (op) {
        case 1: { // OP_CLEAR_BG (3 words)
          const topCol = unpackCssColor(i32[(w + 1) * 2]);
          const midCol = unpackCssColor(i32[(w + 1) * 2 + 1]);
          const botCol = unpackCssColor(i32[(w + 2) * 2]);
          const grad = ctx.createLinearGradient(0, 0, 0, cssH);
          grad.addColorStop(0, topCol || "#f8fafc");
          grad.addColorStop(0.55, midCol || topCol || "#f1f5f9");
          grad.addColorStop(1, botCol || midCol || "#e2e8f0");
          ctx.fillStyle = grad;
          curFill = "";
          if (hasClipBox) ctx.fillRect(cL, cT, cR - cL, cB - cT);
          else ctx.fillRect(0, 0, cssW, cssH);
          if (onClearBg) {
            ctx.save();
            onClearBg(ctx, cssW, cssH);
            ctx.restore();
            resetTracked();
          }
          w += 3;
          break;
        }
        case 2: { // OP_RECT (11 words)
          const x = f64[w + 1], y = f64[w + 2], rw = f64[w + 3], rh = f64[w + 4], rad = f64[w + 5];
          const fillTop = i32[(w + 6) * 2], fillBot = i32[(w + 6) * 2 + 1];
          const bdCol = i32[(w + 7) * 2], shCol = i32[(w + 7) * 2 + 1];
          const lw = f64[w + 8], shY = f64[w + 9], shBlur = f64[w + 10];
          if (rw > 0 && rh > 0 && (!hasClipBox || (x + rw + shBlur >= cL && x - shBlur <= cR && y + rh + shBlur + Math.max(0, shY) >= cT && y - shBlur <= cB))) {
            const hasShadow = shCol !== 0 && shBlur > 0;
            if (hasShadow) {
              ctx.shadowColor = unpackCssColor(shCol);
              ctx.shadowBlur = shBlur;
              ctx.shadowOffsetX = 0;
              ctx.shadowOffsetY = shY;
            }
            const hasSolidFill = (fillTop !== 0 || fillBot !== 0) && (fillTop === fillBot || fillBot === 0);
            const hasGradFill = fillTop !== 0 && fillBot !== 0 && fillTop !== fillBot;
            const hasBorder = bdCol !== 0 && lw > 0;
            if (rad <= 0.1 && !hasGradFill) {
              if (hasSolidFill) {
                setFill(unpackCssColor(fillTop || fillBot));
                ctx.fillRect(x, y, rw, rh);
              }
              if (hasShadow) {
                ctx.shadowColor = "transparent";
                ctx.shadowBlur = 0;
                ctx.shadowOffsetY = 0;
              }
              if (hasBorder) {
                setStroke(unpackCssColor(bdCol));
                setLineW(lw);
                ctx.beginPath();
                ctx.rect(x, y, rw, rh);
                ctx.stroke();
              }
            } else {
              ctx.beginPath();
              ctx.roundRect(x, y, rw, rh, rad);
              if (hasSolidFill || hasGradFill) {
                if (hasSolidFill) {
                  setFill(unpackCssColor(fillTop || fillBot));
                } else {
                  const g = ctx.createLinearGradient(x, y, x, y + rh);
                  g.addColorStop(0, unpackCssColor(fillTop));
                  g.addColorStop(1, unpackCssColor(fillBot));
                  ctx.fillStyle = g;
                  curFill = "";
                }
                ctx.fill();
              }
              if (hasShadow) {
                ctx.shadowColor = "transparent";
                ctx.shadowBlur = 0;
                ctx.shadowOffsetY = 0;
              }
              if (hasBorder) {
                setStroke(unpackCssColor(bdCol));
                setLineW(lw);
                ctx.stroke();
              }
            }
          }
          w += 11;
          break;
        }
        case 3: { // OP_PROGRESS_BAR (10 words)
          const x = f64[w + 1], y = f64[w + 2], rw = f64[w + 3], rh = f64[w + 4], rad = f64[w + 5];
          const ratio = f64[w + 6], trail = f64[w + 7];
          const cStart = i32[(w + 8) * 2], cEnd = i32[(w + 8) * 2 + 1];
          const cTrail = i32[(w + 9) * 2], cTrack = i32[(w + 9) * 2 + 1];
          if (rw > 0 && rh > 0 && (!hasClipBox || (x + rw >= cL && x <= cR && y + rh >= cT && y <= cB))) {
            if (cTrack !== 0) {
              ctx.beginPath();
              ctx.roundRect(x, y, rw, rh, rad);
              setFill(unpackCssColor(cTrack));
              ctx.fill();
            }
            if (trail > ratio + 0.004 && cTrail !== 0) {
              ctx.beginPath();
              ctx.roundRect(x, y, rw * trail, rh, rad);
              setFill(unpackCssColor(cTrail));
              ctx.fill();
            }
            if (ratio > 0.003 && cStart !== 0) {
              const fw = Math.max(rh, rw * ratio);
              const g = ctx.createLinearGradient(x, y, x + fw, y);
              g.addColorStop(0, unpackCssColor(cStart));
              g.addColorStop(1, unpackCssColor(cEnd || cStart));
              ctx.beginPath();
              ctx.roundRect(x, y, fw, rh, rad);
              ctx.fillStyle = g;
              curFill = "";
              ctx.fill();
            }
          }
          w += 10;
          break;
        }
        case 4: { // OP_ELLIPSE (7 words)
          const cx = f64[w + 1], cy = f64[w + 2], rx = f64[w + 3], ry = f64[w + 4];
          const fillCol = i32[(w + 5) * 2], strokeCol = i32[(w + 5) * 2 + 1];
          const lw = f64[w + 6];
          if (!hasClipBox || (cx + rx + lw >= cL && cx - rx - lw <= cR && cy + ry + lw >= cT && cy - ry - lw <= cB)) {
            ctx.beginPath();
            ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
            if (fillCol !== 0) { setFill(unpackCssColor(fillCol)); ctx.fill(); }
            if (strokeCol !== 0 && lw > 0) { setStroke(unpackCssColor(strokeCol)); setLineW(lw); ctx.stroke(); }
          }
          w += 7;
          break;
        }
        case 5: { // OP_LINE (7 words)
          const x1 = f64[w + 1], y1 = f64[w + 2], x2 = f64[w + 3], y2 = f64[w + 4], lw = f64[w + 5];
          const col = i32[(w + 6) * 2];
          if (col !== 0 && lw > 0 && (!hasClipBox || (Math.max(x1, x2) + lw >= cL && Math.min(x1, x2) - lw <= cR && Math.max(y1, y2) + lw >= cT && Math.min(y1, y2) - lw <= cB))) {
            setStroke(unpackCssColor(col));
            setLineW(lw);
            if (curLineCap !== "round") { ctx.lineCap = "round"; curLineCap = "round"; }
            const dashed = (aux & 1) !== 0;
            if (dashed) ctx.setLineDash([5, 5]);
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
            if (dashed) ctx.setLineDash([]);
          }
          w += 7;
          break;
        }
        case 6: { // OP_POLYGON (3 + 2*N words)
          const nPts = aux;
          const fillCol = i32[(w + 1) * 2], strokeCol = i32[(w + 1) * 2 + 1];
          const lw = f64[w + 2];
          if (nPts >= 2 && !hasClipBox) {
            setLineJoinCap();
            ctx.beginPath();
            ctx.moveTo(f64[w + 3], f64[w + 4]);
            for (let i = 1; i < nPts; i++) {
              ctx.lineTo(f64[w + 3 + i * 2], f64[w + 4 + i * 2]);
            }
            ctx.closePath();
            if (fillCol !== 0) { setFill(unpackCssColor(fillCol)); ctx.fill(); }
            if (strokeCol !== 0 && lw > 0) { setStroke(unpackCssColor(strokeCol)); setLineW(lw); ctx.stroke(); }
          }
          w += 3 + nPts * 2;
          break;
        }
        case 7: { // OP_RIBBON (3 + 3*N words) — smooth tapered gradient ribbon polygon
          const nPts = aux;
          const rawCol = i32[(w + 1) * 2] >>> 0;
          const baseAlpha = f64[w + 2];
          if (nPts >= 2 && rawCol !== 0 && !hasClipBox) {
            const r = (rawCol >>> 24) & 255, g = (rawCol >>> 16) & 255, b = (rawCol >>> 8) & 255;
            const a0 = ((rawCol & 255) / 255) * baseAlpha;
            const lx = new Float64Array(nPts), ly = new Float64Array(nPts);
            const rx = new Float64Array(nPts), ry = new Float64Array(nPts);
            for (let i = 0; i < nPts; i++) {
              const prev = w + 3 + Math.max(0, i - 1) * 3;
              const curr = w + 3 + i * 3;
              const next = w + 3 + Math.min(nPts - 1, i + 1) * 3;
              let tx = f64[next] - f64[prev], ty = f64[next + 1] - f64[prev + 1];
              const len = Math.hypot(tx, ty) || 1;
              tx /= len; ty /= len;
              const nx = -ty, ny = tx;
              const taper = 0.18 + 0.82 * (i / (nPts - 1));
              const hw = Math.max(0.4, f64[curr + 2] * 0.5 * taper);
              lx[i] = f64[curr] + nx * hw; ly[i] = f64[curr + 1] + ny * hw;
              rx[i] = f64[curr] - nx * hw; ry[i] = f64[curr + 1] - ny * hw;
            }
            const pStart = w + 3, pEnd = w + 3 + (nPts - 1) * 3;
            const grad = ctx.createLinearGradient(f64[pStart], f64[pStart + 1], f64[pEnd], f64[pEnd + 1]);
            grad.addColorStop(0, `rgba(${r},${g},${b},${(a0 * 0.06).toFixed(3)})`);
            grad.addColorStop(0.55, `rgba(${r},${g},${b},${(a0 * 0.55).toFixed(3)})`);
            grad.addColorStop(1, `rgba(${r},${g},${b},${a0.toFixed(3)})`);
            ctx.fillStyle = grad;
            curFill = "";
            ctx.beginPath();
            ctx.moveTo(lx[0], ly[0]);
            for (let i = 1; i < nPts; i++) ctx.lineTo(lx[i], ly[i]);
            for (let i = nPts - 1; i >= 0; i--) ctx.lineTo(rx[i], ry[i]);
            ctx.closePath();
            ctx.fill();
          }
          w += 3 + nPts * 3;
          break;
        }
        case 8: { // OP_TEXT (5 words)
          const x = f64[w + 1], y = f64[w + 2], sz = f64[w + 3];
          if (!hasClipBox || (y + sz >= cT && y - sz * 1.5 <= cB && x + sz * 40 >= cL && x - sz * 40 <= cR)) {
            const txt = getStr(aux);
            const styleBits = i32[(w + 4) * 2], col = i32[(w + 4) * 2 + 1];
            const famCode = (styleBits >>> 16) & 255;
            const alignCode = (styleBits >>> 8) & 255;
            const weight = Math.max(100, Math.min(900, (styleBits & 255) * 100));
            const fontStr = resolveFontStr(famCode, weight, sz);
            const alignStr = alignCode === 1 ? "center" : alignCode === 2 ? "right" : "left";
            setFill(unpackCssColor(col));
            if (curFont !== fontStr) { ctx.font = fontStr; curFont = fontStr; }
            if (curAlign !== alignStr) { ctx.textAlign = alignStr; curAlign = alignStr; }
            ctx.fillText(txt, x, y);
          }
          w += 5;
          break;
        }
        case 9: { // OP_IMAGE (7 words)
          const key = getStr(aux);
          const x = f64[w + 1], y = f64[w + 2], rw = f64[w + 3], rh = f64[w + 4], rad = f64[w + 5], al = f64[w + 6];
          if (!hasClipBox || (x + rw >= cL && x <= cR && y + rh >= cT && y <= cB)) {
            const img = getImage(key);
            ctx.save();
            ctx.globalAlpha = al;
            ctx.beginPath();
            ctx.roundRect(x, y, rw, rh, rad);
            ctx.clip();
            if (img.complete && img.naturalWidth > 0) {
              ctx.drawImage(img, x, y, rw, rh);
            } else {
              ctx.fillStyle = "rgba(128,128,128,0.14)";
              ctx.fillRect(x, y, rw, rh);
            }
            ctx.restore();
            resetTracked();
          }
          w += 7;
          break;
        }
        case 10: { // OP_PUSH_CLIP (5 words)
          ctx.save();
          ctx.beginPath();
          ctx.rect(f64[w + 1], f64[w + 2], f64[w + 3], f64[w + 4]);
          ctx.clip();
          w += 5;
          break;
        }
        case 11: { // OP_POP_CLIP (1 word)
          ctx.restore();
          resetTracked();
          w += 1;
          break;
        }
        case 12: { // OP_PUSH_TRANSFORM (6 words)
          ctx.save();
          ctx.translate(f64[w + 1], f64[w + 2]);
          if (f64[w + 5] !== 0) ctx.rotate((f64[w + 5] * Math.PI) / 180);
          ctx.scale(f64[w + 3], f64[w + 4]);
          w += 6;
          break;
        }
        case 13: { // OP_POP_TRANSFORM (1 word)
          ctx.restore();
          resetTracked();
          w += 1;
          break;
        }
        case 14: { // OP_IME_INPUT (10 words): host-measured text + sub-pixel selectionStart caret
          const id = getStr(aux);
          const val = getStr(i32[(w + 1) * 2]);
          const ph = getStr(i32[(w + 1) * 2 + 1]);
          const bx = f64[w + 2], by = f64[w + 3], bw = f64[w + 4], bh = f64[w + 5];
          const padX = f64[w + 6], sz = f64[w + 7];
          const styleBits = i32[(w + 8) * 2], textCol = i32[(w + 8) * 2 + 1];
          const phCol = i32[(w + 9) * 2], caretCol = i32[(w + 9) * 2 + 1];
          const famCode = (styleBits >>> 16) & 255;
          const weight = Math.max(100, Math.min(900, (styleBits & 255) * 100));

          seenImeId = id;
          const hasDomFocus = !!(imeInput && document.activeElement === imeInput && activeImeId === id);
          let liveVal = val;
          if (hasDomFocus && imeInput.value !== undefined) {
            if (!isCachedRepaint && !isComposing && val !== lastDispatchedImeVal) {
              const prevLen = imeInput.value.length;
              const prevEnd = typeof imeInput.selectionEnd === "number" ? imeInput.selectionEnd : prevLen;
              const nextPos = prevEnd >= prevLen ? val.length : Math.min(val.length, prevEnd);
              imeInput.value = val;
              lastDispatchedImeVal = val;
              try { imeInput.setSelectionRange(nextPos, nextPos); } catch (_) {}
            }
            liveVal = imeInput.value;
          }
          let selStart = liveVal.length;
          let selEnd = liveVal.length;
          let caretIdx = liveVal.length;
          if (hasDomFocus && typeof imeInput.selectionStart === "number") {
            selStart = Math.max(0, Math.min(liveVal.length, imeInput.selectionStart));
            selEnd = typeof imeInput.selectionEnd === "number"
              ? Math.max(selStart, Math.min(liveVal.length, imeInput.selectionEnd))
              : selStart;
            caretIdx = imeInput.selectionDirection === "backward" ? selStart : selEnd;
          }

          const fontStr = resolveFontStr(famCode, weight, sz);
          if (pendingFocusClick && pendingFocusClick.id === id && hasDomFocus) {
            if (selStart === selEnd) {
              const snapped = caretIndexFromX(liveVal, pendingFocusClick.x, bx, padX, pendingFocusClick.scrollX || 0, fontStr);
              try { imeInput.setSelectionRange(snapped, snapped); } catch (_) {}
              selStart = snapped;
              selEnd = snapped;
              caretIdx = snapped;
            }
            pendingFocusClick = null;
          }

          const ix = bx + padX;
          const iw = Math.max(4, bw - padX * 2);
          const ty = by + bh * 0.5 + sz * 0.36;

          ctx.save();
          ctx.beginPath();
          ctx.rect(ix - 1, by + 2, iw + 2, Math.max(0, bh - 4));
          ctx.clip();
          ctx.font = fontStr;
          ctx.textAlign = "left";

          const prefixW = caretIdx > 0 ? ctx.measureText(liveVal.slice(0, caretIdx)).width : 0;
          const scrollX = prefixW > iw - 4 ? prefixW - (iw - 4) : 0;

          if (selEnd > selStart && liveVal.length > 0) {
            const selStartW = selStart > 0 ? ctx.measureText(liveVal.slice(0, selStart)).width : 0;
            const selEndW = selEnd > 0 ? ctx.measureText(liveVal.slice(0, selEnd)).width : 0;
            const sx = ix + selStartW - scrollX;
            const sw = Math.max(2, selEndW - selStartW);
            const sh = sz * 1.24;
            const sy = by + (bh - sh) * 0.5;
            ctx.fillStyle = "rgba(59, 130, 246, 0.28)";
            ctx.fillRect(sx, sy, sw, sh);
          }

          if (liveVal.length === 0) {
            if (ph) {
              ctx.fillStyle = unpackCssColor(phCol);
              ctx.fillText(ph, ix, ty);
            }
          } else {
            ctx.fillStyle = unpackCssColor(textCol);
            ctx.fillText(liveVal, ix - scrollX, ty);
          }

          const now = performance.now();
          const blinkOn = computeBlinkOn(now);
          lastRenderedBlinkOn = blinkOn;
          if (blinkOn && caretCol !== 0 && selStart === selEnd) {
            const padAfter = caretIdx >= liveVal.length && liveVal.length > 0 ? 1.0 : 0.0;
            const cx = ix + prefixW - scrollX + padAfter;
            const ch = sz * 1.18;
            const cy = by + (bh - ch) * 0.5;
            ctx.fillStyle = unpackCssColor(caretCol);
            ctx.beginPath();
            ctx.roundRect(cx, cy, 1.6, ch, 0.8);
            ctx.fill();
          }
          ctx.restore();
          resetTracked();

          lastImeRender = { id, val: liveVal, bx, by, bw, bh, padX, scrollX, font: fontStr };
          frameIme = { id, val: liveVal, x: bx, y: by, w: bw, h: bh, padX };
          w += 10;
          break;
        }
        case 15: { // OP_IME_CLEAR (1 word)
          frameIme = null;
          seenImeId = "";
          w += 1;
          break;
        }
        case 16: { // OP_PUSH_CIRCLE_CLIP (4 words)
          const cx = f64[w + 1], cy = f64[w + 2], r = Math.max(0, f64[w + 3]);
          ctx.save();
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.clip();
          w += 4;
          break;
        }
        default:
          w = wordCount;
          break;
      }
    }

    ctx.restore();
    syncImeBox(frameIme);
    return seenImeId;
  }

  function executeBinaryDrawList(words, wordCount, strs, strCount) {
    presentCount++;
    const wc = Number(wordCount) | 0;
    const sc = Number(strCount) | 0;
    const rawBuf = words.buffer;
    const rawOff = words.byteOffset || 0;
    const i32View = new Int32Array(rawBuf, rawOff, wc * 2);
    const f64View = new Float64Array(rawBuf, rawOff, wc);
    const strList = new Array(sc);
    for (let i = 0; i < sc; i++) strList[i] = readStr(strs[i]);

    const needBytes = wc * 8;
    if (snapWordBuf.byteLength < needBytes) {
      snapWordBuf = new ArrayBuffer(Math.max(needBytes, snapWordBuf.byteLength ? snapWordBuf.byteLength * 2 : 4096));
    }
    new Float64Array(snapWordBuf, 0, wc).set(f64View);
    lastDrawSnap = {
      i32: new Int32Array(snapWordBuf, 0, wc * 2),
      f64: new Float64Array(snapWordBuf, 0, wc),
      wordCount: wc,
      strs: strList,
    };
    snapImeId = renderDrawListArrays(i32View, f64View, wc, (idx) => (idx >= 0 && idx < sc ? strList[idx] : ""), false, null);
  }

  function repaintCachedFrame(imeOnly = false) {
    if (!lastDrawSnap) return;
    if (activeImeId && snapImeId !== activeImeId) return;
    const imeClip = imeOnly && lastImeRender && lastImeRender.id === activeImeId ? lastImeRender : null;
    renderDrawListArrays(
      lastDrawSnap.i32,
      lastDrawSnap.f64,
      lastDrawSnap.wordCount,
      (idx) => (idx >= 0 && idx < lastDrawSnap.strs.length ? lastDrawSnap.strs[idx] : ""),
      true,
      imeClip
    );
  }

  const resolvedWasmUrl = resolveAssetUrl(wasmUrl);
  const resolvedGlueUrl = options.glueUrl
    ? resolveAssetUrl(options.glueUrl)
    : deriveGlueUrl(resolvedWasmUrl);
  const wasmMod = options.module || (await import(resolvedGlueUrl));
  const wasmBytes =
    options.wasmBytes ||
    (resolvedWasmUrl ? new Uint8Array(await (await fetch(resolvedWasmUrl)).arrayBuffer()) : null);
  const envImports = {
    crema_host_present: executeBinaryDrawList,
    crema_host_set_cursor: (cur) => {
      const nextCur = readStr(cur) || "default";
      if (canvas.style.cursor !== nextCur) canvas.style.cursor = nextCur;
    },
    crema_host_focus_ime: (rawId, rawVal, x, y, w, h, padX) => {
      const id = readStr(rawId);
      const val = readStr(rawVal);
      const effPadX = Number.isFinite(padX) ? padX : 8;
      activeImeId = id;
      lastDispatchedImeVal = val;
      lastCaretActivityMs = performance.now();
      syncImeBox({ id, val, x, y, w, h, padX: effPadX });
      if (imeInput) {
        imeInput.value = val;
        imeInput.focus({ preventScroll: true });
        let caretPos = val.length;
        if (pendingClickX !== null) {
          const fontStr = (lastImeRender && lastImeRender.id === id)
            ? lastImeRender.font
            : `400 14px ${fonts.sans}`;
          const scrollX = (lastImeRender && lastImeRender.id === id) ? lastImeRender.scrollX : 0;
          caretPos = caretIndexFromX(val, pendingClickX, x, effPadX, scrollX, fontStr);
          pendingFocusClick = { id, x: pendingClickX, scrollX };
        }
        try { imeInput.setSelectionRange(caretPos, caretPos); } catch (_) {}
      }
    },
    crema_host_blur_ime: () => {
      const wasFocused = !!(imeInput && document.activeElement === imeInput);
      activeImeId = "";
      isComposing = false;
      lastDispatchedImeVal = "";
      pendingClickX = null;
      pendingFocusClick = null;
      lastImeRender = null;
      syncImeBox(null);
      if (imeInput) {
        try { imeInput.setSelectionRange(0, 0); } catch (_) {}
        if (wasFocused) {
          blurringFromHost = true;
          try { imeInput.blur(); } finally { blurringFromHost = false; }
        }
      }
    },
    ...(options.extraImports ? options.extraImports({ readStr, writeStr, invokeWasm, getExports: () => wasmExports }) : {}),
  };
  const wasmInstance = await wasmMod.instantiate(wasmBytes, { env: envImports });

  wasmExports =
    wasmInstance && wasmInstance.exports
      ? wrapInstanceExports(wasmInstance.exports)
      : wasmMod;
  if (options.beforeInit) {
    await options.beforeInit({ exports: wasmExports, readStr, writeStr, invokeWasm, cssW, cssH: layoutH });
  }
  invokeWasm(() => wasmExports.crema_init(cssW, layoutH));

  // Event listeners (unified pointer tap + touch/mouse drag + wheel + IME + keyboard)
  const rectOffset = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  let dragging = false, dragMoved = false, startX = 0, startY = 0, lastX = 0, lastY = 0;

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    const { x, y } = rectOffset(e);
    dragging = true;
    dragMoved = false;
    startX = x;
    startY = y;
    lastX = x;
    lastY = y;
  });

  canvas.addEventListener("pointermove", (e) => {
    const { x, y } = rectOffset(e);
    if (dragging) {
      if (!dragMoved && Math.hypot(x - startX, y - startY) > 8) {
        dragMoved = true;
      }
      if (dragMoved) {
        const dx = x - lastX;
        const dy = y - lastY;
        lastX = x;
        lastY = y;
        if (wasmExports.crema_pointer_drag) {
          invokeWasm(() => wasmExports.crema_pointer_drag(startX, startY, x, y, dx, dy));
        }
        return;
      }
    }
    if (wasmExports.crema_pointer_move) invokeWasm(() => wasmExports.crema_pointer_move(x, y));
  });

  canvas.addEventListener("pointerup", (e) => {
    const wasTap = dragging && !dragMoved;
    dragging = false;
    dragMoved = false;
    if (wasTap && e.button <= 0) {
      const { x, y } = rectOffset(e);
      pendingClickX = x;
      try {
        if (wasmExports.crema_pointer_click) invokeWasm(() => wasmExports.crema_pointer_click(x, y));
      } finally {
        pendingClickX = null;
      }
      if (activeImeId && imeInput) {
        imeInput.focus({ preventScroll: true });
      }
    }
  });
  window.addEventListener("pointerup", () => { dragging = false; dragMoved = false; });
  window.addEventListener("pointercancel", () => { dragging = false; dragMoved = false; });

  canvas.addEventListener("wheel", (e) => {
    if (!captureWheel) return;
    e.preventDefault();
    const { x, y } = rectOffset(e);
    if (wasmExports.crema_scroll_wheel) invokeWasm(() => wasmExports.crema_scroll_wheel(x, y, e.deltaY));
  }, { passive: false });

  window.addEventListener("keydown", (e) => {
    if (imeInput && document.activeElement === imeInput) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (wasmExports.crema_key_down) invokeWasm(() => wasmExports.crema_key_down(writeStr(e.key)));
  });

  if (imeInput) {
    const syncText = () => {
      pendingFocusClick = null;
      lastCaretActivityMs = performance.now();
      lastDispatchedImeVal = imeInput.value;
      if (activeImeId && wasmExports.crema_text_input) {
        invokeWasm(() => wasmExports.crema_text_input(writeStr(activeImeId), writeStr(imeInput.value)));
      }
      repaintCachedFrame(true);
    };
    const syncSelectionOnly = () => {
      if (activeImeId && document.activeElement === imeInput) {
        lastCaretActivityMs = performance.now();
        repaintCachedFrame(true);
      }
    };
    imeInput.addEventListener("input", syncText);
    imeInput.addEventListener("compositionstart", () => {
      isComposing = true;
      pendingFocusClick = null;
    });
    imeInput.addEventListener("compositionupdate", syncText);
    imeInput.addEventListener("compositionend", () => {
      isComposing = false;
      syncText();
    });
    imeInput.addEventListener("keyup", syncSelectionOnly);
    let imeDownX = 0, imeDownY = 0;
    imeInput.addEventListener("pointerdown", (ev) => {
      imeDownX = ev.clientX;
      imeDownY = ev.clientY;
    });
    imeInput.addEventListener("mouseup", (ev) => {
      if (
        !isComposing &&
        activeImeId &&
        document.activeElement === imeInput &&
        lastImeRender &&
        lastImeRender.id === activeImeId &&
        (ev.detail || 1) <= 1 &&
        Math.hypot(ev.clientX - imeDownX, ev.clientY - imeDownY) <= 4
      ) {
        const r = canvas.getBoundingClientRect();
        const clickX = ev.clientX - r.left;
        const idx = caretIndexFromX(
          imeInput.value,
          clickX,
          lastImeRender.bx,
          lastImeRender.padX,
          lastImeRender.scrollX,
          lastImeRender.font
        );
        try { imeInput.setSelectionRange(idx, idx); } catch (_) {}
      }
      syncSelectionOnly();
    });
    imeInput.addEventListener("touchend", syncSelectionOnly);
    document.addEventListener("selectionchange", syncSelectionOnly);
    imeInput.addEventListener("keydown", (ev) => {
      const composing = isComposing || ev.isComposing || ev.keyCode === 229;
      if (
        !composing &&
        !ev.metaKey &&
        !ev.ctrlKey &&
        !ev.altKey &&
        (ev.key.length === 1 ||
          ev.key === "Backspace" ||
          ev.key === "Delete" ||
          ev.key === "ArrowLeft" ||
          ev.key === "ArrowRight" ||
          ev.key === "Home" ||
          ev.key === "End")
      ) {
        pendingFocusClick = null;
      }
      if (ev.key === "Enter" && !composing && activeImeId && wasmExports.crema_text_submit) {
        ev.preventDefault();
        invokeWasm(() => wasmExports.crema_text_submit(writeStr(activeImeId)));
      } else if (ev.key === "Escape" && !composing) {
        ev.preventDefault();
        imeInput.blur();
      }
    });
    imeInput.addEventListener("blur", () => {
      activeImeId = "";
      isComposing = false;
      lastDispatchedImeVal = "";
      pendingClickX = null;
      pendingFocusClick = null;
      lastImeRender = null;
      syncImeBox(null);
      try { imeInput.setSelectionRange(0, 0); } catch (_) {}
      if (!blurringFromHost && wasmExports.crema_blur_input) {
        invokeWasm(() => wasmExports.crema_blur_input());
      }
    });
  }

  let lastTs = performance.now();
  const loop = (ts) => {
    const dt = Math.min(200, Math.max(1, ts - lastTs));
    lastTs = ts;
    if (!document.hidden && wasmExports.crema_step_frame) {
      frameCount++;
      const rendered = invokeWasm(() => wasmExports.crema_step_frame(dt, cssW, layoutH));
      if (!rendered && activeImeId && imeInput && document.activeElement === imeInput && lastDrawSnap) {
        const blinkOn = computeBlinkOn(performance.now());
        if (blinkOn !== lastRenderedBlinkOn) {
          repaintCachedFrame(true);
        }
      }
      if (options.onAfterFrame) options.onAfterFrame(!!rendered);
    }
    requestAnimationFrame(loop);
  };
  // Render initial frame synchronously before starting rAF
  if (wasmExports.crema_step_frame) {
    frameCount++;
    const rendered = invokeWasm(() => wasmExports.crema_step_frame(16.6, cssW, layoutH));
    if (options.onAfterFrame) options.onAfterFrame(!!rendered);
  }
  requestAnimationFrame(loop);

  const api = {
    exports: wasmExports,
    readStr,
    writeStr,
    invokeWasm,
    syncSize: syncCanvasSize,
    stats: () => ({
      frameCount,
      presentCount,
      heapLiveBytes: 0,
      heapUsedBytes: 0,
    }),
    click: (x, y) => invokeWasm(() => wasmExports.crema_pointer_click(x, y)),
    move: (x, y) => invokeWasm(() => wasmExports.crema_pointer_move(x, y)),
    drag: (sx, sy, cx, cy, dx, dy) =>
      wasmExports.crema_pointer_drag && invokeWasm(() => wasmExports.crema_pointer_drag(sx, sy, cx, cy, dx, dy)),
    wheel: (x, y, dy) => invokeWasm(() => wasmExports.crema_scroll_wheel(x, y, dy)),
    key: (k) => invokeWasm(() => wasmExports.crema_key_down(writeStr(k))),
    step: (dt = 16.6) => invokeWasm(() => wasmExports.crema_step_frame(dt, cssW, layoutH)),
  };
  window.__crema = api;
  if (options.onReady) options.onReady(api);
  return api;
}
