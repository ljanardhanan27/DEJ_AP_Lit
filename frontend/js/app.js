const API_BASE = window.API_BASE || (["localhost", "127.0.0.1"].includes(window.location.hostname) ? "http://localhost:8001" : "https://dej-ap-lit-backend.onrender.com");

const statusMsg = document.getElementById("statusMsg");

function showStatus(message, type = "error") {
  statusMsg.textContent = message;
  statusMsg.className = `status ${type}`;
  statusMsg.classList.remove("hidden");
}

function hideStatus() {
  statusMsg.classList.add("hidden");
}

// --- Teacher Login ---
document.getElementById("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  hideStatus();
  const username = document.getElementById("loginUsername").value;
  const password = document.getElementById("loginPassword").value;

  try {
    const formData = new FormData();
    formData.append("username", username);
    formData.append("password", password);

    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: "POST",
      body: formData,
    });

    if (!res.ok) throw new Error("Invalid username or password");

    const data = await res.json();
    localStorage.setItem("token", data.access_token);
    localStorage.setItem("userType", "teacher");
    window.location.href = "teacher.html";
  } catch (err) {
    showStatus(err.message, "error");
  }
});

// --- Teacher Register ---
document.getElementById("registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  hideStatus();
  const username = document.getElementById("regUsername").value;
  const password = document.getElementById("regPassword").value;

  try {
    const formData = new FormData();
    formData.append("username", username);
    formData.append("password", password);

    const res = await fetch(`${API_BASE}/api/auth/register`, {
      method: "POST",
      body: formData,
    });

    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || "Registration failed");
    }

    showStatus("Account created. Please log in.", "success");
    document.getElementById("regUsername").value = "";
    document.getElementById("regPassword").value = "";
  } catch (err) {
    showStatus(err.message, "error");
  }
});

// --- Student Join / Sign In ---
document.getElementById("studentJoinForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  hideStatus();
  const classCode = document.getElementById("joinClassCode").value.trim();
  const anonymousId = document.getElementById("joinAnonymousId").value.trim();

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

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Invalid class code");

    localStorage.setItem("anonymous_id", data.anonymous_id);
    localStorage.setItem("class_id", data.class_id);
    localStorage.setItem("class_name", data.class_name);
    localStorage.setItem("userType", "student");

    const msg = data.existing
      ? `Welcome back to "${data.class_name}" (${data.anonymous_id}).`
      : `Joined "${data.class_name}". Save your ID: ${data.anonymous_id}`;
    showStatus(msg, "success");
    document.getElementById("joinClassCode").value = "";
    document.getElementById("joinAnonymousId").value = "";

    setTimeout(() => {
      window.location.href = "student.html";
    }, 1500);
  } catch (err) {
    showStatus(err.message, "error");
  }
});

// --- Admin Login ---
document.getElementById("adminLoginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  hideStatus();
  const username = document.getElementById("adminUsername").value;
  const password = document.getElementById("adminPassword").value;

  try {
    const formData = new FormData();
    formData.append("username", username);
    formData.append("password", password);

    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: "POST",
      body: formData,
    });

    if (!res.ok) throw new Error("Invalid admin credentials");

    const data = await res.json();
    if (data.role !== "admin") {
      throw new Error("This account is not an admin account");
    }

    localStorage.setItem("token", data.access_token);
    localStorage.setItem("role", data.role);
    localStorage.setItem("userType", "admin");
    localStorage.setItem("userId", data.user_id);

    window.location.href = "admin.html";
  } catch (err) {
    showStatus(err.message, "error");
  }
});