/* Shared AP Lit Literary UI utilities & XSS-safe helpers.
 * No secrets, no API keys, zero backend PII. Companion choice lives in localStorage only.
 */
(function (global) {
  "use strict";

  const API_BASE =
    global.API_BASE ||
    (["localhost", "127.0.0.1"].includes(global.location.hostname)
      ? "http://localhost:8001"
      : "https://dej-ap-lit-backend.onrender.com");

  const COMPANION_KEY = "dej_companion";

  const COMPANIONS = [
    {
      id: "cardigan",
      name: "The Cardigan Poet",
      badge: "All Too Well-Read",
      motto: "Dear Reader: cite the line number.",
      greeting: "Cozy cardigan on, fountain pen uncapped.",
      svg: "assets/companion-cardigan.svg",
      accent: "#1f4e3d",
      softBg: "#e6f2ec",
    },
    {
      id: "victor",
      name: "Victor's Spark",
      badge: "Shelley Edition",
      motto: "Beware; for I am fearless, and therefore annotating.",
      greeting: "Lightning strikes. The margins are alive.",
      svg: "assets/companion-frankenstein.svg",
      accent: "#4a3128",
      softBg: "#efe9df",
    },
    {
      id: "hummingbird",
      name: "Silko's Hummingbird",
      badge: "Ceremony Motif",
      motto: "Every thread connects back to the story.",
      greeting: "Woven sunrise, steady close reading.",
      svg: "assets/companion-hummingbird.svg",
      accent: "#b8892a",
      softBg: "#fbf3df",
    },
    {
      id: "wings",
      name: "Milkman's Wings",
      badge: "Song of Solomon",
      motto: "If you surrender to the text, you can ride it.",
      greeting: "Follow the compass toward the best evidence.",
      svg: "assets/companion-wings.svg",
      accent: "#7a1f32",
      softBg: "#f9eaee",
    },
    {
      id: "albatross",
      name: "The Albatross",
      badge: "Long Story Short",
      motto: "This is me annotating — tide, moon, and motif.",
      greeting: "Smooth sailing through close analysis.",
      svg: "assets/companion-albatross.svg",
      accent: "#1f4e3d",
      softBg: "#e6f0ef",
    },
  ];

  const LITERARY_QUIPS = [
    "The Tortured AP Lit Department • Close Reading Division",
    "All Too Well-Read — I left my red scarf on page 42.",
    "Dear Reader: bend when you can, cite when you must.",
    "Long story short, I survived the Socratic dialogue.",
    "This is me annotating (yes, even the stage directions).",
    "Frankenstein reminder: ambitious theses require stitched-in evidence.",
    "Ceremony note: stories aren't just entertainment — they hold the world together.",
    "Song of Solomon compass: names carry history; notice who names whom.",
    "Mirrorball check: still reflecting the author's tone shift.",
    "Willow cabin hours: quiet reading, loud marginalia.",
  ];

  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;")
      .replace(/\//g, "&#x2F;");
  }

  /**
   * Safe DOM element builder. Strings in children are always inserted as text nodes.
   */
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs && typeof attrs === "object") {
      Object.entries(attrs).forEach(([key, val]) => {
        if (val === null || val === undefined || val === false) return;
        if (key === "class") {
          node.className = String(val);
        } else if (key === "text") {
          node.textContent = String(val);
        } else if (key === "dataset" && typeof val === "object") {
          Object.entries(val).forEach(([dk, dv]) => {
            node.dataset[dk] = String(dv);
          });
        } else if (key.startsWith("on") && typeof val === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (val === true) {
          node.setAttribute(key, "");
        } else {
          node.setAttribute(key, String(val));
        }
      });
    }
    const list = Array.isArray(children) ? children : children !== undefined && children !== null ? [children] : [];
    list.forEach((child) => {
      if (child === null || child === undefined || child === false) return;
      if (typeof child === "string" || typeof child === "number") {
        node.appendChild(document.createTextNode(String(child)));
      } else if (child instanceof Node) {
        node.appendChild(child);
      }
    });
    return node;
  }

  function safeParseArray(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === "string" && value.trim()) {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    }
    return [];
  }

  function setButtonBusy(btn, isBusy, busyLabel) {
    if (!btn) return;
    if (isBusy) {
      if (!btn.dataset.originalLabel) {
        btn.dataset.originalLabel = btn.textContent;
      }
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
      if (busyLabel) btn.textContent = busyLabel;
    } else {
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      if (btn.dataset.originalLabel) {
        btn.textContent = btn.dataset.originalLabel;
        delete btn.dataset.originalLabel;
      }
    }
  }

  function extractErrorMessage(data, fallback) {
    if (!data) return fallback || "Something went wrong.";
    if (typeof data === "string") return data;
    if (typeof data.detail === "string") return data.detail;
    if (Array.isArray(data.detail) && data.detail.length > 0) {
      return data.detail.map((d) => (d && d.msg ? d.msg : String(d))).join("; ");
    }
    return fallback || "Something went wrong.";
  }

  async function safeJson(res) {
    try {
      return await res.json();
    } catch (_) {
      return null;
    }
  }

  function showBanner(container, message, type) {
    if (!container) return;
    container.textContent = message;
    container.className = `status ${type || "info"}`;
    container.classList.remove("hidden");
  }

  function hideBanner(container) {
    if (!container) return;
    container.classList.add("hidden");
  }

  let toastTimer = null;
  function toast(message, type) {
    let region = document.getElementById("dejToast");
    if (!region) {
      region = el("div", { id: "dejToast", class: "dej-toast hidden", role: "status", "aria-live": "polite" });
      document.body.appendChild(region);
    }
    region.textContent = message;
    region.className = `dej-toast ${type || "info"}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      region.classList.add("hidden");
    }, 4200);
  }

  function getCompanion() {
    let saved = null;
    try {
      saved = localStorage.getItem(COMPANION_KEY);
    } catch (_) {
      saved = null;
    }
    return COMPANIONS.find((c) => c.id === saved) || COMPANIONS[0];
  }

  function setCompanion(id) {
    const match = COMPANIONS.find((c) => c.id === id) || COMPANIONS[0];
    try {
      localStorage.setItem(COMPANION_KEY, match.id);
    } catch (_) {
      // Ignore storage quota errors
    }
    return match;
  }

  function portalUrl(name) {
    const isLocal = ["localhost", "127.0.0.1"].includes(global.location.hostname);
    if (name === "home") return isLocal ? "index.html" : "/";
    const map = { stu: "stu", edu: "edu", dev: "dev" };
    const slug = map[name] || "home";
    if (slug === "home") return isLocal ? "index.html" : "/";
    return isLocal ? `${slug}.html` : `/${slug}`;
  }

  function renderCompanionPicker(container, onChange) {
    if (!container) return;
    container.innerHTML = "";
    const active = getCompanion();
    const isCompact = !!container.closest(".compact");
    const grid = el("div", { class: "companion-grid", role: "radiogroup", "aria-label": "Choose your reading companion" });

    COMPANIONS.forEach((comp) => {
      const isSelected = comp.id === active.id;
      const children = [
        el("img", { src: comp.svg, alt: "", class: "companion-avatar", width: isCompact ? 42 : 52, height: isCompact ? 42 : 52 }),
        el("span", { class: "companion-name", text: comp.name }),
      ];
      if (!isCompact) {
        children.push(el("span", { class: "companion-badge", text: comp.badge }));
      }
      const btn = el(
        "button",
        {
          type: "button",
          class: `companion-option${isSelected ? " selected" : ""}`,
          role: "radio",
          title: `${comp.badge} — ${comp.motto}`,
          "aria-checked": isSelected ? "true" : "false",
          dataset: { companionId: comp.id },
          style: `--comp-accent: ${comp.accent}; --comp-soft: ${comp.softBg};`,
          onClick: () => {
            setCompanion(comp.id);
            renderCompanionPicker(container, onChange);
            if (typeof onChange === "function") onChange(comp);
          },
        },
        children
      );
      grid.appendChild(btn);
    });

    container.appendChild(grid);
    if (!isCompact) {
      container.appendChild(el("p", { class: "companion-motto", text: `“${active.motto}”` }));
    }
  }

  function renderCompanionBadge(container, prefixLabel) {
    if (!container) return;
    const comp = getCompanion();
    container.innerHTML = "";
    container.style.setProperty("--comp-accent", comp.accent);
    container.style.setProperty("--comp-soft", comp.softBg);

    const img = el("img", { src: comp.svg, alt: comp.name, class: "header-companion-img", width: 42, height: 42 });
    const textWrap = el("div", { class: "header-companion-text" }, [
      el("span", { class: "header-companion-title", text: prefixLabel ? `${prefixLabel} • ${comp.name}` : comp.name }),
      el("span", { class: "header-companion-quip", text: comp.greeting }),
    ]);
    container.appendChild(img);
    container.appendChild(textWrap);
  }

  function renderLiteraryQuip(container, indexOffset) {
    if (!container) return;
    const daySeed = Math.floor(Date.now() / 86400000) + (indexOffset || 0);
    const quip = LITERARY_QUIPS[Math.abs(daySeed) % LITERARY_QUIPS.length];
    container.textContent = quip;
  }

  function clearAuth(keepCompanion) {
    const savedComp = keepCompanion !== false ? localStorage.getItem(COMPANION_KEY) : null;
    [
      "token",
      "role",
      "userType",
      "userId",
      "username",
      "student_token",
      "student_id",
      "anonymous_id",
      "class_id",
      "class_name",
    ].forEach((k) => localStorage.removeItem(k));
    if (savedComp) {
      localStorage.setItem(COMPANION_KEY, savedComp);
    }
  }

  function formatDate(iso) {
    if (!iso || typeof iso !== "string") return "";
    return iso.slice(0, 10);
  }

  function isValidFilenameExt(file, allowedExts) {
    if (!file || !file.name) return false;
    const lower = file.name.toLowerCase();
    return allowedExts.some((ext) => lower.endsWith(ext));
  }

  function statusLabel(status) {
    const map = {
      started: "Reading Check",
      reading_check: "Reading Check Done",
      dialogue: "Socratic Dialogue",
      completed: "Completed",
      open: "Open",
      resolved: "Resolved",
    };
    return map[status] || status || "Not started";
  }

  function sanitizeFilename(name) {
    return String(name || "journal")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "journal";
  }

  global.DEJ = {
    API_BASE,
    COMPANIONS,
    LITERARY_QUIPS,
    escapeHtml,
    el,
    safeParseArray,
    setButtonBusy,
    extractErrorMessage,
    safeJson,
    showBanner,
    hideBanner,
    toast,
    getCompanion,
    setCompanion,
    renderCompanionPicker,
    renderCompanionBadge,
    renderLiteraryQuip,
    portalUrl,
    clearAuth,
    formatDate,
    isValidFilenameExt,
    statusLabel,
    sanitizeFilename,
  };
})(window);
