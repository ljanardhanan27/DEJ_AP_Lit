const API_BASE = window.API_BASE || (["localhost", "127.0.0.1"].includes(window.location.hostname) ? "http://localhost:8001" : "https://dej-ap-lit-backend.onrender.com");

const token = localStorage.getItem("token");
if (!token) {
  window.location.href = "index.html";
}

// --- Auth helpers ---

function authHeaders() {
  return { Authorization: `Bearer ${token}` };
}

document.getElementById("logoutBtn").addEventListener("click", () => {
  localStorage.removeItem("token");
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

// --- Load classes ---

async function loadClasses() {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/classes`, { headers: authHeaders() });
    const classes = await res.json();
    const container = document.getElementById("classesList");
    container.innerHTML = "";

    if (classes.length === 0) {
      container.innerHTML = '<div class="empty-state">No classes yet. Create one in the dashboard.</div>';
      return;
    }

    classes.forEach((cls) => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${cls.name}</h3>
          <p>Class Code: <code>${cls.class_code}</code></p>
        </div>
        <div class="list-item-meta">
          <span class="stat-badge">ID: ${cls.id}</span>
        </div>
      `;
      container.appendChild(el);
    });

    // Populate class select
    const select = document.getElementById("assignClass");
    select.innerHTML = classes.map(c => `<option value="${c.id}">${c.name}</option>`).join("");
  } catch (err) {
    console.error(err);
  }
}

// --- Load texts ---

async function loadTexts() {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/texts`, { headers: authHeaders() });
    const texts = await res.json();
    const container = document.getElementById("textsList");
    container.innerHTML = "";

    if (texts.length === 0) {
      container.innerHTML = '<div class="empty-state">No texts uploaded yet.</div>';
      return;
    }

    texts.forEach((t) => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${t.title}</h3>
          <p>${t.author || "Unknown author"} • ID: ${t.id}</p>
        </div>
        <div class="list-item-meta"></div>
      `;
      container.appendChild(el);
    });

    // Populate text select
    const select = document.getElementById("assignText");
    select.innerHTML = texts.map(t => `<option value="${t.id}">${t.title}</option>`).join("");
  } catch (err) {
    console.error(err);
  }
}

// --- Upload text ---
document.getElementById("uploadTextForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = document.getElementById("textTitle").value;
  const author = document.getElementById("textAuthor").value;
  const file = document.getElementById("textFile").files[0];
  const content = document.getElementById("textContent").value;

  const formData = new FormData();
  formData.append("title", title);
  if (author) formData.append("author", author);
  if (file) formData.append("file", file);
  if (content) formData.append("content", content);

  try {
    const res = await fetch(`${API_BASE}/api/teacher/texts`, {
      method: "POST",
      headers: authHeaders(),
      body: formData,
    });
    if (!res.ok) throw new Error("Upload failed");
    document.getElementById("uploadTextForm").reset();
    loadTexts();
  } catch (err) {
    alert(err.message);
  }
});

// --- Load assignments ---

async function loadAssignments() {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/assignments`, { headers: authHeaders() });
    const assignments = await res.json();
    const container = document.getElementById("assignmentsList");
    container.innerHTML = "";

    if (assignments.length === 0) {
      container.innerHTML = '<div class="empty-state">No assignments yet.</div>';
      return;
    }

    assignments.forEach((a) => {
      const el = document.createElement("div");
      el.className = "list-item";
      const pct = a.total_students > 0 ? Math.round((a.completed_count / a.total_students) * 100) : 0;
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${a.title}</h3>
          <p>${a.class_name} • ${a.text_title}</p>
          <p>Unit: <code>${a.unit_id}</code> • ${a.completed_count}/${a.total_students} completed</p>
        </div>
        <div class="list-item-meta">
          <span class="stat-badge ${a.completed_count > 0 ? 'completed' : 'pending'}">${pct}% done</span>
          <br>
          <button class="btn-small primary" onclick="viewSubmissions(${a.id})">View Submissions</button>
          <button class="btn-small secondary" onclick="exportCSV(${a.id})">Export CSV</button>
        </div>
      `;
      container.appendChild(el);
    });

    // Populate recent assignments on dashboard
    const recent = document.getElementById("recentAssignments");
    recent.innerHTML = "";
    assignments.slice(0, 5).forEach((a) => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${a.title}</h3>
          <p>${a.class_name} • ${a.text_title}</p>
        </div>
        <div class="list-item-meta">${a.completed_count}/${a.total_students}</div>
      `;
      recent.appendChild(el);
    });
  } catch (err) {
    console.error(err);
  }
}

// --- Create assignment ---
document.getElementById("createAssignmentForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = document.getElementById("assignTitle").value;
  const class_id = parseInt(document.getElementById("assignClass").value);
  const text_id = parseInt(document.getElementById("assignText").value);
  const unit_id = document.getElementById("assignUnitId").value.trim();
  const socratic = document.getElementById("socraticQuestions").value || "[]";
  const reading = document.getElementById("readingCheckQuestions").value || "[]";

  const formData = new FormData();
  formData.append("title", title);
  formData.append("text_id", text_id);
  formData.append("class_id", class_id);
  if (unit_id) {
    formData.append("unit_id", unit_id);
  }
  formData.append("socratic_questions", socratic);
  formData.append("reading_check_questions", reading);

  try {
    const res = await fetch(`${API_BASE}/api/teacher/assignments`, {
      method: "POST",
      headers: authHeaders(),
      body: formData,
    });
    if (!res.ok) throw new Error("Failed to create assignment");
    document.getElementById("createAssignmentForm").reset();
    loadAssignments();
  } catch (err) {
    alert(err.message);
  }
});

// --- Generate questions ("Do a call") ---
document.getElementById("generateQuestionsBtn").addEventListener("click", async () => {
  const text_id = parseInt(document.getElementById("assignText").value);
  if (!text_id) {
    alert("Please select a text first");
    return;
  }

  const btn = document.getElementById("generateQuestionsBtn");
  const originalText = btn.textContent;
  btn.textContent = "Calling AI...";
  btn.disabled = true;

  try {
    const res = await fetch(`${API_BASE}/api/teacher/texts/${text_id}/generate-questions`, {
      method: "POST",
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error("AI generation failed");
    const data = await res.json();

    document.getElementById("socraticQuestions").value = JSON.stringify(data.socratic_questions || [], null, 2);
    document.getElementById("readingCheckQuestions").value = JSON.stringify(data.reading_check_questions || [], null, 2);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.textContent = originalText;
    btn.disabled = false;
  }
});

// --- View submissions ---
window.viewSubmissions = async (assignmentId) => {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/assignments/${assignmentId}/submissions`, {
      headers: authHeaders(),
    });
    const submissions = await res.json();

    let html = "<h3>Submissions</h3>";
    if (submissions.length === 0) {
      html += '<div class="empty-state">No submissions yet.</div>';
    } else {
      submissions.forEach((s) => {
        html += `
          <div class="list-item">
            <div class="list-item-content">
              <h3>${s.student_anonymous_id}</h3>
              <p>Status: <strong>${s.status}</strong></p>
              <p>AI Confidence: <strong>${s.ai_confidence_score || "—"}</strong>/10</p>
              <p>Final Grade: <strong>${s.final_grade || "—"}</strong>/10</p>
              ${s.dispute_message ? `<p style="color:#991b1b;">Dispute: ${s.dispute_message}</p>` : ""}
            </div>
            <div class="list-item-meta">${s.created_at ? s.created_at.slice(0,10) : ""}</div>
          </div>
        `;
      });
    }

    // Show in a modal-like way — replace assignments list temporarily
    const container = document.getElementById("assignmentsList");
    container.innerHTML = html + `<button class="btn btn-secondary" onclick="loadAssignments()">Back</button>`;
  } catch (err) {
    alert(err.message);
  }
};

// --- Export CSV ---
window.exportCSV = async (assignmentId) => {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/assignments/${assignmentId}/export-csv`, {
      headers: authHeaders(),
    });
    const data = await res.json();
    const blob = new Blob([data.csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `assignment_${assignmentId}_grades.csv`;
    a.click();
  } catch (err) {
    alert(err.message);
  }
};

// --- Load disputes ---
async function loadDisputes() {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/disputes`, { headers: authHeaders() });
    const disputes = await res.json();
    const container = document.getElementById("disputesList");
    container.innerHTML = "";

    if (disputes.length === 0) {
      container.innerHTML = '<div class="empty-state">No open disputes.</div>';
      return;
    }

    disputes.forEach((d) => {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        <div class="list-item-content">
          <h3>${d.student_anonymous_id}</h3>
          <p>${d.message}</p>
        </div>
        <div class="list-item-meta">
          ${d.created_at ? d.created_at.slice(0,10) : ""}
          <br>
          <textarea id="dispResp_${d.id}" rows="2" placeholder="Your response..."></textarea>
          <br>
          <button class="btn-small primary" onclick="resolveDispute(${d.id})">Resolve</button>
        </div>
      `;
      container.appendChild(el);
    });
  } catch (err) {
    console.error(err);
  }
};

window.resolveDispute = async (disputeId) => {
  const textarea = document.getElementById(`dispResp_${disputeId}`);
  const response = textarea.value;
  if (!response) {
    alert("Please write a response first");
    return;
  }

  try {
    const formData = new FormData();
    formData.append("response", response);
    const res = await fetch(`${API_BASE}/api/teacher/disputes/${disputeId}/resolve`, {
      method: "POST",
      headers: authHeaders(),
      body: formData,
    });
    if (!res.ok) throw new Error("Failed to resolve");
    textarea.value = "";
    loadDisputes();
  } catch (err) {
    alert(err.message);
  }
};

// --- Purge unit ---
document.getElementById("purgeBtn").addEventListener("click", async () => {
  const unitId = document.getElementById("purgeUnitId").value;
  if (!unitId) {
    alert("Enter a unit ID");
    return;
  }
  if (!confirm(`Are you sure you want to purge all data for unit ${unitId}? This cannot be undone.`)) {
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/teacher/units/${unitId}/purge`, {
      method: "POST",
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error("Purge failed");
    document.getElementById("purgeResult").textContent = `Unit ${unitId} purged.`;
    document.getElementById("purgeResult").className = "status success";
    document.getElementById("purgeResult").classList.remove("hidden");
    document.getElementById("purgeUnitId").value = "";
  } catch (err) {
    document.getElementById("purgeResult").textContent = err.message;
    document.getElementById("purgeResult").className = "status error";
    document.getElementById("purgeResult").classList.remove("hidden");
  }
});

// --- Initial load ---
loadClasses();
loadTexts();
loadAssignments();
loadDisputes();