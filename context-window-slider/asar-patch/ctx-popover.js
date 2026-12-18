/* Context Window floating picker — injected into the ZCode renderer.
 * Anchored to the composer status chip; talks to the extension's local server.
 * Uses plain level buttons (no drag) for robustness in a foreign renderer.
 * Defensive: if anything is missing it stays out of the way. */
(function () {
  "use strict";
  if (window.__ctxPopoverLoaded) return;
  window.__ctxPopoverLoaded = true;

  var PORT = 52318;
  var TOKEN = "ctxw-9f3k7pq2x5";
  var BASE = "http://127.0.0.1:" + PORT;
  var LEVELS = [
    { value: 64000, label: "64K" },
    { value: 128000, label: "128K" },
    { value: 256000, label: "256K" },
    { value: 512000, label: "512K" },
    { value: 1000000, label: "1M" },
  ];
  var CHIP_SELECTOR = '[data-extension-item="ctx-status"],[data-testid="extension-composer-status"]';

  var card = null;
  var anchorEl = null;
  var state = null;
  var pollTimer = null;

  function api(path, init) {
    init = init || {};
    init.headers = Object.assign({ "X-Ctx-Token": TOKEN, "Content-Type": "application/json" }, init.headers || {});
    return fetch(BASE + path, init).then(function (r) { return r.json(); });
  }

  function fmt(n) {
    if (!n) return "";
    if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + "M";
    if (n >= 1000) return Math.round(n / 1000) + "K";
    return String(n);
  }

  function nearestLevelIndex(v) {
    var best = 0, bd = Infinity;
    for (var i = 0; i < LEVELS.length; i++) {
      var d = Math.abs(LEVELS[i].value - v);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  function buildCard() {
    var el = document.createElement("div");
    el.setAttribute("data-ctx-popover", "1");
    el.style.cssText = [
      "position:fixed", "z-index:2147483646", "width:264px",
      "border-radius:14px", "padding:14px 14px 12px",
      "font:12px/1.5 -apple-system,'PingFang SC','Segoe UI',sans-serif",
      "box-shadow:0 12px 32px rgba(0,0,0,.28)",
      "border:1px solid rgba(127,127,127,.24)",
      "background:rgba(24,26,28,.92)", "color:#e8e8e8",
      "backdrop-filter:blur(20px)", "-webkit-backdrop-filter:blur(20px)",
      "user-select:none",
    ].join(";");
    el.innerHTML =
      '<div data-role="head" style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:4px">' +
        '<span data-role="model" style="font-size:11px;color:#9a9a9a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>' +
        '<span data-role="badge" style="font-size:10px;color:#6ee7a0;white-space:nowrap"></span>' +
      "</div>" +
      '<div data-role="value" style="font-size:20px;font-weight:600;letter-spacing:.2px;margin-bottom:12px"></div>' +
      '<div data-role="btns" style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center"></div>' +
      '<div data-role="foot" style="display:flex;align-items:center;justify-content:space-between;margin-top:12px;gap:8px">' +
        '<span data-role="hint" style="font-size:10px;color:#8a8a8a;flex:1">仅当前会话临时生效</span>' +
        '<button data-role="reset" style="font:inherit;font-size:11px;color:#e8e8e8;background:rgba(255,255,255,.1);border:0;border-radius:8px;padding:5px 10px;cursor:pointer">恢复原配置</button>' +
      "</div>" +
      '<div data-role="err" style="display:none;margin-top:8px;font-size:11px;color:#ff8a8a"></div>';
    return el;
  }

  function renderButtons() {
    var box = card.querySelector('[data-role="btns"]');
    box.innerHTML = "";
    LEVELS.forEach(function (lv, i) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = lv.label;
      b.setAttribute("data-idx", String(i));
      b.style.cssText = [
        "font:inherit", "font-size:12px",
        "min-width:64px", "padding:8px 0", "border:0", "border-radius:10px",
        "cursor:pointer", "color:#e8e8e8", "background:rgba(255,255,255,.08)",
        "transition:background .12s,color .12s",
      ].join(";");
      box.appendChild(b);
    });
  }

  function paint(idx) {
    var lv = LEVELS[idx];
    card.querySelector('[data-role="value"]').textContent = fmt(lv.value);
    var btns = card.querySelectorAll('[data-role="btns"] [data-idx]');
    btns.forEach(function (b, i) {
      if (i === idx) {
        b.style.background = "#34c759";
        b.style.color = "#062812";
        b.style.fontWeight = "600";
      } else {
        b.style.background = "rgba(255,255,255,.08)";
        b.style.color = "#e8e8e8";
        b.style.fontWeight = "400";
      }
    });
  }

  function idxFromState() {
    if (!state) return 3;
    var v = state.currentValue || state.configuredContextWindow || LEVELS[3].value;
    return nearestLevelIndex(v);
  }

  function refreshHead() {
    if (!state) return;
    var modelEl = card.querySelector('[data-role="model"]');
    var badgeEl = card.querySelector('[data-role="badge"]');
    var resetEl = card.querySelector('[data-role="reset"]');
    var errEl = card.querySelector('[data-role="err"]');
    modelEl.textContent = state.model ? (state.model.label || state.model.modelId) : "";
    badgeEl.textContent = state.isTemporary ? "临时" : "";
    resetEl.style.display = state.canReset ? "" : "none";
    if (state.configError) {
      errEl.style.display = "";
      errEl.textContent = "配置读取失败：" + state.configError;
    } else {
      errEl.style.display = "none";
    }
  }

  function commit(idx) {
    var lv = LEVELS[idx];
    paint(idx);
    api("/api/set", { method: "POST", body: JSON.stringify({ value: lv.value }) })
      .then(function (s) { state = s; refreshHead(); paint(idxFromState()); })
      .catch(function () { /* keep UI as-is */ });
  }

  function bindButtons() {
    card.querySelector('[data-role="btns"]').addEventListener("click", function (e) {
      var t = e.target.getAttribute && e.target.getAttribute("data-idx");
      if (t != null) commit(Number(t));
    });
    card.querySelector('[data-role="reset"]').addEventListener("click", function () {
      api("/api/reset", { method: "POST" }).then(function (s) {
        state = s; refreshHead(); paint(idxFromState());
      }).catch(function () {});
    });
  }

  function position() {
    if (!card || !anchorEl) return;
    var r = anchorEl.getBoundingClientRect();
    var w = 264;
    var h = card.offsetHeight || card.getBoundingClientRect().height;
    var gap = 8;
    var pad = 8;
    var left = r.left + r.width / 2 - w / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - w - pad));
    // The chip sits at the bottom of the composer, so prefer opening upward.
    var top;
    if (r.top - h - gap >= pad) {
      top = r.top - h - gap;
    } else if (r.bottom + gap + h <= window.innerHeight - pad) {
      top = r.bottom + gap;
    } else {
      top = Math.max(pad, Math.min(r.top - h - gap, window.innerHeight - h - pad));
    }
    card.style.left = left + "px";
    card.style.top = top + "px";
  }

  function poll() {
    api("/api/state").then(function (s) {
      state = s;
      if (card && card.isConnected) { refreshHead(); paint(idxFromState()); }
    }).catch(function () {});
    pollTimer = setTimeout(poll, 2500);
  }

  function open(anchor) {
    close();
    anchorEl = anchor;
    card = buildCard();
    renderButtons();
    bindButtons();
    document.body.appendChild(card);
    position();
    paint(idxFromState());
    refreshHead();
    api("/api/state").then(function (s) { state = s; refreshHead(); paint(idxFromState()); }).catch(function () {});
    poll();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
  }

  function close() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (card) { card.remove(); card = null; }
    anchorEl = null;
    window.removeEventListener("resize", position);
    window.removeEventListener("scroll", position, true);
  }

  function toggle(anchor) {
    if (card && anchorEl === anchor) close();
    else open(anchor);
  }

  // Intercept the chip click before React's delegated handler runs.
  document.addEventListener("click", function (e) {
    var chip = e.target.closest && e.target.closest(CHIP_SELECTOR);
    if (!chip) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation && e.stopImmediatePropagation();
    toggle(chip);
  }, true);

  // Close on outside click / Escape.
  document.addEventListener("click", function (e) {
    if (!card) return;
    if (card.contains(e.target)) return;
    if (e.target.closest && e.target.closest(CHIP_SELECTOR)) return;
    close();
  }, true);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") close();
  }, true);
})();