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
      container.innerHTML = '<div class="empty-state">No classes yet. Use Create Class above to get started.</div>';
      document.getElementById("assignClass").innerHTML = "";
      document.getElementById("importClass").innerHTML = "";
      return;
    }

    classes.forEach((cls) => {
      const el = document.createElement("div");
      el.className = "list-item";

      const content = document.createElement("div");
      content.className = "list-item-content";
      const h3 = document.createElement("h3");
      h3.textContent = cls.name;
      const p = document.createElement("p");
      p.innerHTML = `Class Code: <code></code> • Students: ${cls.student_count ?? 0}`;
      p.querySelector("code").textContent = cls.class_code;
      content.appendChild(h3);
      content.appendChild(p);

      const meta = document.createElement("div");
      meta.className = "list-item-meta";
      const badge = document.createElement("span");
      badge.className = "stat-badge";
      badge.textContent = `ID: ${cls.id}`;
      const viewBtn = document.createElement("button");
      viewBtn.className = "btn-small secondary";
      viewBtn.style.marginTop = "6px";
      viewBtn.textContent = "View Roster IDs";
      viewBtn.addEventListener("click", () => viewClassStudents(cls.id, cls.name, cls.class_code));
      meta.appendChild(badge);
      meta.appendChild(document.createElement("br"));
      meta.appendChild(viewBtn);

      el.appendChild(content);
      el.appendChild(meta);
      container.appendChild(el);
    });

    // Populate class selects
    const assignSelect = document.getElementById("assignClass");
    const importSelect = document.getElementById("importClass");
    const fillSelect = (sel) => {
      sel.innerHTML = "";
      classes.forEach((c) => {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = `${c.name} (${c.class_code})`;
        sel.appendChild(opt);
      });
    };
    fillSelect(assignSelect);
    fillSelect(importSelect);
  } catch (err) {
    console.error(err);
  }
}

// --- Create class ---
document.getElementById("createClassForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const statusEl = document.getElementById("createClassStatus");
  const name = document.getElementById("className").value.trim();
  if (!name) return;

  const formData = new FormData();
  formData.append("name", name);

  try {
    const res = await fetch(`${API_BASE}/api/teacher/classes`, {
      method: "POST",
      headers: authHeaders(),
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Failed to create class");

    statusEl.textContent = `Created "${data.name}" — Class Code: ${data.class_code}`;
    statusEl.className = "status success";
    statusEl.classList.remove("hidden");
    document.getElementById("createClassForm").reset();
    loadClasses();
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = "status error";
    statusEl.classList.remove("hidden");
  }
});

// --- View roster anonymous IDs ---
async function viewClassStudents(classId, className, classCode) {
  try {
    const res = await fetch(`${API_BASE}/api/teacher/classes/${classId}/students`, {
      headers: authHeaders(),
    });
    const students = await res.json();
    if (!res.ok) throw new Error(students.detail || "Failed to load students");

    const container = document.getElementById("classesList");
    container.innerHTML = "";

    const header = document.createElement("h3");
    header.textContent = `${className} (${classCode}) — ${students.length} student(s)`;
    container.appendChild(header);

    if (students.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No students in this class yet.";
      container.appendChild(empty);
    } else {
      const list = document.createElement("ul");
      list.style.margin = "10px 0";
      list.style.paddingLeft = "20px";
      students.forEach((s) => {
        const li = document.createElement("li");
        const code = document.createElement("code");
        code.textContent = s.anonymous_id;
        li.appendChild(code);
        list.appendChild(li);
      });
      container.appendChild(list);
    }

    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-secondary";
    backBtn.textContent = "Back to Classes";
    backBtn.addEventListener("click", loadClasses);
    container.appendChild(backBtn);
  } catch (err) {
    alert(err.message);
  }
}

// --- Mass import students (.csv / .xlsx) ---
document.getElementById("importStudentsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const classId = document.getElementById("importClass").value;
  const mode = document.getElementById("importMode").value;
  const fileInput = document.getElementById("studentsFile");
  const resultEl = document.getElementById("importResult");
  const file = fileInput.files[0];

  if (!classId) {
    alert("Create and select a class first.");
    return;
  }
  if (!file) {
    alert("Choose a .csv or .xlsx file.");
    return;
  }

  const formData = new FormData();
  formData.append("file", file);
  formData.append("mode", mode);

  resultEl.className = "";
  resultEl.textContent = "Importing students...";

  try {
    const res = await fetch(`${API_BASE}/api/teacher/classes/${classId}/import-students`, {
      method: "POST",
      headers: authHeaders(),
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Import failed");

    resultEl.innerHTML = "";

    const summary = document.createElement("p");
    summary.className = "status success";
    summary.textContent = `Imported ${data.created_count} student(s) into "${data.class_name}" (skipped: ${data.skipped_count}).`;
    resultEl.appendChild(summary);

    if (data.mode === "auto") {
      const reminder = document.createElement("p");
      reminder.className = "small";
      reminder.style.marginTop = "8px";
      reminder.textContent = "Save this CSV now — student names are NOT stored in the database.";
      resultEl.appendChild(reminder);
    }

    if (data.created_count > 0 && data.csv) {
      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "btn btn-secondary";
      dlBtn.style.margin = "8px 0";
      dlBtn.textContent = "Download Roster CSV";
      dlBtn.addEventListener("click", () => {
        const blob = new Blob([data.csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `class_${data.class_code}_roster.csv`;
        a.click();
        URL.revokeObjectURL(url);
      });
      resultEl.appendChild(dlBtn);

      const table = document.createElement("table");
      table.style.width = "100%";
      table.style.borderCollapse = "collapse";
      table.style.marginTop = "8px";
      const thead = document.createElement("thead");
      const hRow = document.createElement("tr");
      ["Label", "Anonymous ID", "Class Code"].forEach((col) => {
        const th = document.createElement("th");
        th.textContent = col;
        th.style.textAlign = "left";
        th.style.borderBottom = "1px solid #d1d5db";
        th.style.padding = "6px 4px";
        hRow.appendChild(th);
      });
      thead.appendChild(hRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      (data.students || []).forEach((s) => {
        const tr = document.createElement("tr");
        [s.label, s.anonymous_id, data.class_code].forEach((val, idx) => {
          const td = document.createElement("td");
          td.style.padding = "4px";
          td.style.borderBottom = "1px solid #f3f4f6";
          if (idx >= 1) {
            const code = document.createElement("code");
            code.textContent = val;
            td.appendChild(code);
          } else {
            td.textContent = val;
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      resultEl.appendChild(table);
    }

    if ((data.skipped || []).length > 0) {
      const skipNote = document.createElement("p");
      skipNote.className = "small";
      skipNote.style.marginTop = "8px";
      skipNote.textContent = "Skipped: " + data.skipped.map((x) => `${x.label} (${x.reason})`).join(", ");
      resultEl.appendChild(skipNote);
    }

    fileInput.value = "";
    loadClasses();
  } catch (err) {
    resultEl.innerHTML = "";
    const errP = document.createElement("p");
    errP.className = "status error";
    errP.textContent = err.message;
    resultEl.appendChild(errP);
  }
});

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