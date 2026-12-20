const API_BASE = window.API_BASE || (["localhost", "127.0.0.1"].includes(window.location.hostname) ? "http://localhost:8001" : "https://dej-ap-lit-backend.onrender.com");

// --- Auth check ---
const token = localStorage.getItem("token");
const role = localStorage.getItem("role");

if (!token || role !== "admin") {
  window.location.href = "index.html";
}

document.getElementById("adminWelcome").textContent = `Welcome, admin`;
document.getElementById("logoutBtn").addEventListener("click", () => {
  localStorage.clear();
  window.location.href = "index.html";
});

// --- Tab switching ---
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add("active");
  });
});

// --- Auth headers ---
function authHeaders() {
  return { Authorization: `Bearer ${token}` };
}

// --- Load system dashboard ---
async function loadDashboard() {
  try {
    // Load stats
    const [teachersRes, studentsRes, assignmentsRes, submissionsRes, disputesRes, healthRes] = await Promise.all([
      fetch(`${API_BASE}/api/admin/teachers`, { headers: authHeaders() }),
      fetch(`${API_BASE}/api/admin/students`, { headers: authHeaders() }),
      fetch(`${API_BASE}/api/teacher/assignments`, { headers: authHeaders() }),
      fetch(`${API_BASE}/api/admin/submissions`, { headers: authHeaders() }),
      fetch(`${API_BASE}/api/admin/disputes`, { headers: authHeaders() }),
      fetch(`${API_BASE}/api/admin/health`, { headers: authHeaders() }),
    ]);

    const teachers = await teachersRes.json();
    const students = await studentsRes.json();
    const assignments = await assignmentsRes.json();
    const submissions = await submissionsRes.json();
    const disputes = await disputesRes.json();
    const health = await healthRes.json();

    // Update stat cards
    document.getElementById("statTotalTeachers").textContent = teachers.length;
    document.getElementById("statTotalStudents").textContent = students.length;
    document.getElementById("statTotalAssignments").textContent = assignments.length;
    document.getElementById("statTotalSubmissions").textContent = submissions.length;
    document.getElementById("statOpenDisputes").textContent = disputes.length;

    const completed = submissions.filter(s => s.status === "completed");
    const avgConfidence = completed.length > 0
      ? (completed.reduce((sum, s) => sum + (s.ai_confidence_score || 0), 0) / completed.length).toFixed(1)
      : "—";
    document.getElementById("statAvgConfidence").textContent = avgConfidence;

    // AI provider status
    const providerStatus = document.getElementById("aiProviderStatus");
    const keys = health.ai_keys_configured || {};
    providerStatus.innerHTML = Object.entries(keys).map(([provider, configured]) => `
      <div class="ai-provider">
        <h4>${provider.charAt(0).toUpperCase() + provider.slice(1)}</h4>
        <span class="ai-status-badge ${configured ? 'configured' : 'missing'}">
          ${configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
    `).join("");

    // Status chart
    const statusCounts = {};
    submissions.forEach(s => {
      statusCounts[s.status] = (statusCounts[s.status] || 0) + 1;
    });
    const ctx = document.getElementById("statusChart");
    if (ctx) {
      new Chart(ctx, {
        type: "doughnut",
        data: {
          labels: Object.keys(statusCounts),
          datasets: [{
            data: Object.values(statusCounts),
            backgroundColor: ["#2563eb", "#10b981", "#f59e0b", "#ef4444", "#6366f1"],
          }]
        },
        options: {
          responsive: true,
          plugins: {
            title: { display: true, text: "Submissions by Status" }
          }
        }
      });
    }

  } catch (err) {
    console.error(err);
  }
}

// --- Load teachers ---
async function loadTeachers() {
  try {
    const res = await fetch(`${API_BASE}/api/admin/teachers`, { headers: authHeaders() });
    const teachers = await res.json();
    const container = document.getElementById("teachersList");
    container.innerHTML = "";

    if (teachers.length === 0) {
      container.innerHTML = '<div class="empty-state">No teachers found.</div>';
      return;
    }

    teachers.forEach(t => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${t.username}</h3>
          <p>ID: ${t.id} • Email: ${t.email || "—"}</p>
        </div>
        <div class="list-item-meta">
          <span class="role-badge ${t.role}">${t.role}</span>
          <br>
          ${t.created_at ? t.created_at.slice(0, 10) : ""}
        </div>
      `;
      container.appendChild(el);
    });
  } catch (err) {
    console.error(err);
  }
}

// --- Load students ---
async function loadStudents() {
  try {
    const res = await fetch(`${API_BASE}/api/admin/students`, { headers: authHeaders() });
    const students = await res.json();
    const container = document.getElementById("studentsList");
    container.innerHTML = "";

    if (students.length === 0) {
      container.innerHTML = '<div class="empty-state">No students found.</div>';
      return;
    }

    students.forEach(s => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${s.anonymous_id}</h3>
          <p>${s.class_name} • ${s.teacher_name}</p>
          <p>Submissions: ${s.completed_submissions}/${s.total_submissions} completed</p>
        </div>
        <div class="list-item-meta">
          ${s.created_at ? s.created_at.slice(0, 10) : ""}
          <br>
          <button class="btn-small primary" onclick="viewStudentSubmissions(${s.id})">View Submissions</button>
        </div>
      `;
      container.appendChild(el);
    });
  } catch (err) {
    console.error(err);
  }
}

// --- Load all submissions ---
async function loadSubmissions() {
  try {
    const res = await fetch(`${API_BASE}/api/admin/submissions`, { headers: authHeaders() });
    const submissions = await res.json();
    const container = document.getElementById("submissionsList");
    container.innerHTML = "";

    if (submissions.length === 0) {
      container.innerHTML = '<div class="empty-state">No submissions found.</div>';
      return;
    }

    submissions.forEach(s => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${s.student_anonymous_id}</h3>
          <p>${s.assignment_title}</p>
          <p>${s.class_name} • ${s.teacher_name}</p>
          <p>Status: <strong>${s.status}</strong> • Confidence: <strong>${s.ai_confidence_score || "—"}</strong>/10 • Grade: <strong>${s.final_grade || "—"}</strong>/10</p>
          ${s.dispute_message ? `<p style="color:#92400e;">Dispute: ${s.dispute_message}</p>` : ""}
        </div>
        <div class="list-item-meta">
          ${s.created_at ? s.created_at.slice(0, 10) : ""}
          <br>
          ${s.dispute_resolved ? 'Resolved' : 'Open'}
        </div>
      `;
      container.appendChild(el);
    });
  } catch (err) {
    console.error(err);
  }
}

// --- Load disputes ---
async function loadDisputes() {
  try {
    const res = await fetch(`${API_BASE}/api/admin/disputes`, { headers: authHeaders() });
    const disputes = await res.json();
    const container = document.getElementById("disputesList");
    container.innerHTML = "";

    if (disputes.length === 0) {
      container.innerHTML = '<div class="empty-state">No disputes found.</div>';
      return;
    }

    disputes.forEach(d => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${d.student_anonymous_id}</h3>
          <p>${d.message}</p>
          ${d.teacher_response ? `<p style="color:#16653d;">Teacher: ${d.teacher_response}</p>` : ""}
        </div>
        <div class="list-item-meta">
          <span class="role-badge">${d.status}</span>
          <br>
          ${d.created_at ? d.created_at.slice(0, 10) : ""}
        </div>
      `;
      container.appendChild(el);
    });
  } catch (err) {
    console.error(err);
  }
}

// --- View student submissions ---
window.viewStudentSubmissions = async (studentId) => {
  try {
    const res = await fetch(`${API_BASE}/api/admin/students/${studentId}/submissions`, { headers: authHeaders() });
    const data = await res.json();

    let html = `<h3>Submissions for ${data.student.anonymous_id}</h3>`;
    if (data.submissions.length === 0) {
      html += '<div class="empty-state">No submissions.</div>';
    } else {
      data.submissions.forEach(s => {
        html += `
          <div class="list-item">
            <div class="list-item-content">
              <h3>${s.assignment_title}</h3>
              <p>Status: <strong>${s.status}</strong></p>
              <p>Confidence: <strong>${s.ai_confidence_score || "—"}</strong>/10 • Grade: <strong>${s.final_grade || "—"}</strong>/10</p>
              ${s.dispute_message ? `<p style="color:#92400e;">Dispute: ${s.dispute_message}</p>` : ""}
            </div>
            <div class="list-item-meta">${s.created_at ? s.created_at.slice(0, 10) : ""}</div>
          </div>
        `;
      });
    }

    const container = document.getElementById("submissionsList");
    container.innerHTML = html + `<button class="btn btn-secondary" onclick="loadSubmissions()">Back</button>`;

    // Switch to submissions tab
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    document.querySelector('[data-tab="submissions"]').classList.add("active");
    document.getElementById("tab-submissions").classList.add("active");
  } catch (err) {
    alert(err.message);
  }
};

// --- Add teacher ---
document.getElementById("addTeacherForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const statusEl = document.getElementById("addTeacherStatus");
  const username = document.getElementById("newTeacherUsername").value.trim();
  const password = document.getElementById("newTeacherPassword").value;
  const email = document.getElementById("newTeacherEmail").value.trim();

  const formData = new FormData();
  formData.append("username", username);
  formData.append("password", password);
  if (email) formData.append("email", email);

  try {
    const res = await fetch(`${API_BASE}/api/admin/teachers`, {
      method: "POST",
      headers: authHeaders(),
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Failed to create teacher");

    statusEl.textContent = `Teacher "${data.username}" created.`;
    statusEl.className = "status success";
    statusEl.classList.remove("hidden");
    document.getElementById("addTeacherForm").reset();
    loadTeachers();
    loadDashboard();
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = "status error";
    statusEl.classList.remove("hidden");
  }
});

// --- Purge unit ---
document.getElementById("purgeBtn").addEventListener("click", async () => {
  const unitId = document.getElementById("purgeUnitId").value.trim();
  if (!unitId) {
    alert("Enter a unit ID");
    return;
  }
  if (!confirm(`Are you sure you want to purge ALL data for unit ${unitId} across ALL teachers? This cannot be undone.`)) {
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/admin/units/${unitId}/purge`, {
      method: "POST",
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error("Purge failed");
    document.getElementById("purgeResult").textContent = `Unit ${unitId} purged across all teachers.`;
    document.getElementById("purgeResult").className = "status success";
    document.getElementById("purgeResult").classList.remove("hidden");
    document.getElementById("purgeUnitId").value = "";
    loadDashboard();
  } catch (err) {
    document.getElementById("purgeResult").textContent = err.message;
    document.getElementById("purgeResult").className = "status error";
    document.getElementById("purgeResult").classList.remove("hidden");
  }
});

// --- Initial load based on active tab ---
function init() {
  const activeTab = document.querySelector(".tab.active");
  if (activeTab) {
    const tabName = activeTab.dataset.tab;
    if (tabName === "dashboard") loadDashboard();
    if (tabName === "teachers") loadTeachers();
    if (tabName === "students") loadStudents();
    if (tabName === "submissions") loadSubmissions();
    if (tabName === "disputes") loadDisputes();
  }
}

// Re-init on tab switch
document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    setTimeout(init, 100);
  });
});

init();