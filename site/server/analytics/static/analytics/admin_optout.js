(function () {
  "use strict";

  var OPTOUT_KEY = "wjh.analytics.optout";

  function readOptout() {
    try {
      return window.localStorage && window.localStorage.getItem(OPTOUT_KEY) === "1";
    } catch (_err) {
      return false;
    }
  }

  function initOptoutButton() {
    var btn = document.getElementById("wjh-admin-optout-btn");
    var statusEl = document.getElementById("wjh-admin-optout-status");
    if (!btn || !statusEl) {
      return;
    }

    function syncUi(errorText) {
      if (errorText) {
        statusEl.textContent = errorText;
        return;
      }
      var optedOut = readOptout();
      btn.textContent = optedOut ? "取消排除本浏览器" : "排除本浏览器";
      btn.setAttribute("aria-pressed", optedOut ? "true" : "false");
      statusEl.textContent = optedOut
        ? "当前状态：已排除本浏览器（本地标记 wjh.analytics.optout=1）"
        : "当前状态：未设置本地排除标记（已登录 staff 账号本身在服务端自动忽略）";
    }

    btn.addEventListener("click", function () {
      try {
        if (!window.localStorage) {
          syncUi("当前浏览器禁用了 localStorage，请改用 ?wjh_optout=1 或 GPC/DNT。");
          return;
        }
        if (readOptout()) {
          window.localStorage.removeItem(OPTOUT_KEY);
        } else {
          window.localStorage.setItem(OPTOUT_KEY, "1");
        }
        syncUi();
      } catch (_err) {
        syncUi("写入 localStorage 失败，请改用 ?wjh_optout=1 或浏览器 GPC/DNT。");
      }
    });

    window.addEventListener("storage", function (ev) {
      if (!ev || ev.key === OPTOUT_KEY || ev.key === null) {
        syncUi();
      }
    });

    syncUi();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initOptoutButton);
  } else {
    initOptoutButton();
  }
})();
