/* Landing page logic: teacher login/register, student join (JWT), admin login, companion picker. */
(function () {
  "use strict";

  const {
    API_BASE,
    setButtonBusy,
    extractErrorMessage,
    safeJson,
    showBanner,
    hideBanner,
    renderCompanionPicker,
    renderLiteraryQuip,
    clearAuth,
  } = window.DEJ;

  const statusMsg = document.getElementById("statusMsg");

  // --- Reading Companion Picker (localStorage only, zero PII) ---
  renderCompanionPicker(document.getElementById("companionPicker"));
  renderLiteraryQuip(document.getElementById("literaryQuip"));

  // --- Teacher Login / Register subtabs ---
  const subtabs = document.querySelectorAll(".auth-subtab");
  const loginForm = document.getElementById("loginForm");
  const registerForm = document.getElementById("registerForm");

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

  // --- Teacher Login ---
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideBanner(statusMsg);

    const username = document.getElementById("loginUsername").value.trim();
    const password = document.getElementById("loginPassword").value;
    if (!username || !password) {
      showBanner(statusMsg, "Please enter both username and password.", "error");
      return;
    }

    const btn = document.getElementById("loginSubmitBtn");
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

  // --- Teacher Register ---
  registerForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideBanner(statusMsg);

    const username = document.getElementById("regUsername").value.trim();
    const password = document.getElementById("regPassword").value;

    if (!username || !/^[A-Za-z0-9_.-]{1,50}$/.test(username)) {
      showBanner(statusMsg, "Username must be 1–50 characters using letters, numbers, _, -, or .", "error");
      return;
    }
    if (password.length < 8) {
      showBanner(statusMsg, "Password must be at least 8 characters.", "error");
      return;
    }

    const btn = document.getElementById("registerSubmitBtn");
    setButtonBusy(btn, true, "Creating account...");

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

      showBanner(statusMsg, "Teacher account created! Please log in above.", "success");
      registerForm.reset();
      // Switch back to login tab and prefill username
      document.getElementById("loginUsername").value = username;
      subtabs[0].click();
    } catch (err) {
      showBanner(statusMsg, err.message || "Registration failed.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Student Join / Sign In (stores signed student_token JWT) ---
  document.getElementById("studentJoinForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    hideBanner(statusMsg);

    const classCode = document.getElementById("joinClassCode").value.trim().toUpperCase();
    const anonymousId = document.getElementById("joinAnonymousId").value.trim();

    if (!classCode) {
      showBanner(statusMsg, "Please enter your class code.", "error");
      return;
    }

    const btn = document.getElementById("studentJoinBtn");
    setButtonBusy(btn, true, "Opening reading room...");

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
        throw new Error(extractErrorMessage(data, "Invalid class code or anonymous ID."));
      }
      if (!data || !data.student_token || !data.anonymous_id) {
        throw new Error("Server did not issue a student session token. Please try again.");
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
        ? `Welcome back to "${data.class_name}" (${data.anonymous_id}). Entering reading room...`
        : `Joined "${data.class_name}"! Save your anonymous ID: ${data.anonymous_id}`;
      showBanner(statusMsg, msg, "success");

      document.getElementById("joinClassCode").value = "";
      document.getElementById("joinAnonymousId").value = "";

      setTimeout(() => {
        window.location.href = "student.html";
      }, data.existing ? 700 : 1800);
    } catch (err) {
      showBanner(statusMsg, err.message || "Could not join class.", "error");
      setButtonBusy(btn, false);
    }
  });

  // --- Admin Login ---
  document.getElementById("adminLoginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    hideBanner(statusMsg);

    const username = document.getElementById("adminUsername").value.trim();
    const password = document.getElementById("adminPassword").value;
    if (!username || !password) {
      showBanner(statusMsg, "Please enter admin username and password.", "error");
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
        throw new Error(extractErrorMessage(data, "Invalid admin credentials."));
      }
      if (!data || data.role !== "admin") {
        throw new Error("This account does not have admin privileges.");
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
      showBanner(statusMsg, err.message || "Admin login failed.", "error");
      setButtonBusy(btn, false);
    }
  });
})();
