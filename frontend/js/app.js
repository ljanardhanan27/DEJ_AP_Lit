/* Portal auth logic for /, /stu, /edu, and /dev (isolated role screens). */
(function () {
  "use strict";

  const {
    API_BASE,
    el,
    setButtonBusy,
    extractErrorMessage,
    safeJson,
    showBanner,
    hideBanner,
    renderCompanionPicker,
    renderCompanionBadge,
    portalUrl,
    clearAuth,
  } = window.DEJ;

  const statusMsg = document.getElementById("statusMsg");

  // Resolve clean portal links (/stu, /edu, /dev locally vs Vercel)
  document.querySelectorAll("a[data-portal]").forEach((a) => {
    a.setAttribute("href", portalUrl(a.dataset.portal));
  });

  // Companion picker & badge
  const headerBadge = document.getElementById("headerCompanionSlot");
  if (headerBadge) {
    renderCompanionBadge(headerBadge);
  }
  const pickerEl = document.getElementById("companionPicker");
  if (pickerEl) {
    renderCompanionPicker(pickerEl, () => {
      if (headerBadge) renderCompanionBadge(headerBadge);
    });
  }

  // Optional quick resume button if user already has an active session for this portal
  const resumeSlot = document.getElementById("resumeSessionSlot");
  if (resumeSlot) {
    const stuToken = localStorage.getItem("student_token");
    const anonId = localStorage.getItem("anonymous_id");
    const staffToken = localStorage.getItem("token");
    const staffRole = localStorage.getItem("role");

    let targetHref = null;
    let label = null;
    if (document.getElementById("studentJoinForm") && stuToken && anonId) {
      targetHref = "student.html";
      label = `Continue as ${anonId} →`;
    } else if (document.getElementById("loginForm") && staffToken && (staffRole === "teacher" || staffRole === "admin")) {
      targetHref = "teacher.html";
      label = `Continue to Teacher Desk →`;
    } else if (document.getElementById("adminLoginForm") && staffToken && staffRole === "admin") {
      targetHref = "admin.html";
      label = `Continue to Admin Archive →`;
    }

    if (targetHref && label) {
      resumeSlot.innerHTML = "";
      resumeSlot.appendChild(
        el("a", { href: targetHref, class: "btn btn-secondary resume-link", text: label })
      );
      resumeSlot.classList.remove("hidden");
    }
  }

  // --- Teacher Login / Register subtabs (/edu) ---
  const subtabs = document.querySelectorAll(".auth-subtab");
  const loginForm = document.getElementById("loginForm");
  const registerForm = document.getElementById("registerForm");

  if (subtabs.length && loginForm && registerForm) {
    subtabs.forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.teacherTab;
        subtabs.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", active ? "true" : "false");
        });
        loginForm.classList.toggle("hidden", target !== "login");
        registerForm.classList.toggle("hidden", target !== "register");
        hideBanner(statusMsg);
      });
    });
  }

  // --- Teacher Login (/edu) ---
  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      hideBanner(statusMsg);

      const username = document.getElementById("loginUsername").value.trim();
      const password = document.getElementById("loginPassword").value;
      if (!username || !password) {
        showBanner(statusMsg, "Enter username and password.", "error");
        return;
      }

      const btn = document.getElementById("loginBtn") || document.getElementById("loginSubmitBtn");
      setButtonBusy(btn, true, "Signing in...");

      try {
        const formData = new FormData();
        formData.append("username", username);
        formData.append("password", password);

        const res = await fetch(`${API_BASE}/api/auth/login`, {
          method: "POST",
          body: formData,
        });

        const data = await safeJson(res);
        if (!res.ok) {
          throw new Error(extractErrorMessage(data, "Invalid username or password."));
        }
        if (!data || !data.access_token) {
          throw new Error("Unexpected response from server.");
        }

        clearAuth(true);
        localStorage.setItem("token", data.access_token);
        localStorage.setItem("role", data.role || "teacher");
        localStorage.setItem("userType", data.role === "admin" ? "admin" : "teacher");
        if (data.user_id !== undefined && data.user_id !== null) {
          localStorage.setItem("userId", String(data.user_id));
        }
        localStorage.setItem("username", username);

        window.location.href = data.role === "admin" ? "admin.html" : "teacher.html";
      } catch (err) {
        showBanner(statusMsg, err.message || "Unable to log in.", "error");
        setButtonBusy(btn, false);
      }
    });
  }

  // --- Teacher Register (/edu) ---
  if (registerForm) {
    registerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      hideBanner(statusMsg);

      const username = document.getElementById("regUsername").value.trim();
      const password = document.getElementById("regPassword").value;

      if (!username || !/^[A-Za-z0-9_.-]{1,50}$/.test(username)) {
        showBanner(statusMsg, "Username: 1–50 letters, numbers, _, -, or .", "error");
        return;
      }
      if (password.length < 8) {
        showBanner(statusMsg, "Password must be at least 8 characters.", "error");
        return;
      }

      const btn = document.getElementById("registerBtn") || document.getElementById("registerSubmitBtn");
      setButtonBusy(btn, true, "Creating...");

      try {
        const formData = new FormData();
        formData.append("username", username);
        formData.append("password", password);

        const res = await fetch(`${API_BASE}/api/auth/register`, {
          method: "POST",
          body: formData,
        });

        const data = await safeJson(res);
        if (!res.ok) {
          throw new Error(extractErrorMessage(data, "Registration failed."));
        }

        showBanner(statusMsg, "Account created — log in below.", "success");
        registerForm.reset();
        document.getElementById("loginUsername").value = username;
        if (subtabs[0]) subtabs[0].click();
      } catch (err) {
        showBanner(statusMsg, err.message || "Registration failed.", "error");
      } finally {
        setButtonBusy(btn, false);
      }
    });
  }

  // --- Student Join / Sign In (/stu) ---
  const studentJoinForm = document.getElementById("studentJoinForm");
  if (studentJoinForm) {
    studentJoinForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      hideBanner(statusMsg);

      const classCode = document.getElementById("joinClassCode").value.trim().toUpperCase();
      const anonymousId = document.getElementById("joinAnonymousId").value.trim();

      if (!classCode) {
        showBanner(statusMsg, "Enter your class code.", "error");
        return;
      }

      const btn = document.getElementById("studentJoinBtn");
      setButtonBusy(btn, true, "Entering...");

      try {
        const formData = new FormData();
        formData.append("class_code", classCode);
        if (anonymousId) {
          formData.append("anonymous_id", anonymousId);
        }

        const res = await fetch(`${API_BASE}/api/student/join`, {
          method: "POST",
          body: formData,
        });

        const data = await safeJson(res);
        if (!res.ok) {
          throw new Error(extractErrorMessage(data, "Invalid class code or student ID."));
        }
        if (!data || !data.student_token || !data.anonymous_id) {
          throw new Error("Server did not issue a student session token.");
        }

        clearAuth(true);
        localStorage.setItem("student_token", data.student_token);
        if (data.student_id !== undefined && data.student_id !== null) {
          localStorage.setItem("student_id", String(data.student_id));
        }
        localStorage.setItem("anonymous_id", data.anonymous_id);
        localStorage.setItem("class_id", String(data.class_id));
        localStorage.setItem("class_name", data.class_name || "");
        localStorage.setItem("userType", "student");

        const msg = data.existing
          ? `Welcome back (${data.anonymous_id})!`
          : `Joined "${data.class_name}" — ID: ${data.anonymous_id}`;
        showBanner(statusMsg, msg, "success");

        document.getElementById("joinClassCode").value = "";
        document.getElementById("joinAnonymousId").value = "";

        setTimeout(() => {
          window.location.href = "student.html";
        }, data.existing ? 600 : 1600);
      } catch (err) {
        showBanner(statusMsg, err.message || "Could not join class.", "error");
        setButtonBusy(btn, false);
      }
    });
  }

  // --- Admin Login (/dev) ---
  const adminLoginForm = document.getElementById("adminLoginForm");
  if (adminLoginForm) {
    adminLoginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      hideBanner(statusMsg);

      const username = document.getElementById("adminUsername").value.trim();
      const password = document.getElementById("adminPassword").value;
      if (!username || !password) {
        showBanner(statusMsg, "Enter username and password.", "error");
        return;
      }

      const btn = document.getElementById("adminLoginBtn");
      setButtonBusy(btn, true, "Verifying...");

      try {
        const formData = new FormData();
        formData.append("username", username);
        formData.append("password", password);

        const res = await fetch(`${API_BASE}/api/auth/login`, {
          method: "POST",
          body: formData,
        });

        const data = await safeJson(res);
        if (!res.ok) {
          throw new Error(extractErrorMessage(data, "Invalid credentials."));
        }
        if (!data || data.role !== "admin") {
          throw new Error("Admin privileges required.");
        }

        clearAuth(true);
        localStorage.setItem("token", data.access_token);
        localStorage.setItem("role", data.role);
        localStorage.setItem("userType", "admin");
        if (data.user_id !== undefined && data.user_id !== null) {
          localStorage.setItem("userId", String(data.user_id));
        }
        localStorage.setItem("username", username);

        window.location.href = "admin.html";
      } catch (err) {
        showBanner(statusMsg, err.message || "Login failed.", "error");
        setButtonBusy(btn, false);
      }
    });
  }
})();
