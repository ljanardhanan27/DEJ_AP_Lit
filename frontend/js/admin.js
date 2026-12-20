/* Admin Archive logic — strictly XSS-safe DOM builders, 401 redirect, chart lifecycle cleanup. */
(function () {
  "use strict";

  const {
    API_BASE,
    el,
    setButtonBusy,
    extractErrorMessage,
    safeJson,
    showBanner,
    toast,
    renderCompanionBadge,
    renderLiteraryQuip,
    portalUrl,
    clearAuth,
    formatDate,
    statusLabel,
  } = window.DEJ;

  const token = localStorage.getItem("token");
  const role = localStorage.getItem("role");

  if (!token || role !== "admin") {
    clearAuth(true);
    window.location.href = portalUrl("dev");
    return;
  }

  const storedName = localStorage.getItem("username") || "admin";
  document.getElementById("adminWelcome").textContent = `Welcome, ${storedName} • Metadata-only archive oversight`;
  renderCompanionBadge(document.getElementById("companionBadge"), "Admin");
  renderLiteraryQuip(document.getElementById("literaryQuip"), 3);

  document.getElementById("logoutBtn").addEventListener("click", () => {
    clearAuth(true);
    window.location.href = portalUrl("dev");
  });

  const adminStatus = document.getElementById("adminStatus");
  let statusChartInstance = null;
  const PROVIDER_LABELS = {
    openrouter: "OpenRouter",
    groq: "Groq",
    gemini: "Gemini",
    huggingface: "HuggingFace",
  };

  function authHeaders() {
    return { Authorization: `Bearer ${token}` };
  }

  async function adminFetch(path, options) {
    const opts = Object.assign({}, options);
    opts.headers = Object.assign({}, authHeaders(), opts.headers || {});
    const res = await fetch(`${API_BASE}${path}`, opts);

    if (res.status === 401 || res.status === 403) {
      clearAuth(true);
      window.location.href = "index.html";
      throw new Error("Admin session expired. Redirecting to login...");
    }

    const data = await safeJson(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(data, `Request failed (${res.status})`));
    }
    return data;
  }

  function activateTab(tabName) {
    document.querySelectorAll(".tab").forEach((t) => {
      const active = t.dataset.tab === tabName;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    const panel = document.getElementById(`tab-${tabName}`);
    if (panel) panel.classList.add("active");
  }

  // --- Tab switching ---
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const tabName = tab.dataset.tab;
      activateTab(tabName);
      if (tabName === "dashboard") loadDashboard();
      if (tabName === "teachers") loadTeachers();
      if (tabName === "students") loadStudents();
      if (tabName === "submissions") loadSubmissions();
      if (tabName === "disputes") loadDisputes();
    });
  });

  // --- Dashboard ---
  async function loadDashboard() {
    try {
      const [teachers, students, assignments, submissions, disputes, health] = await Promise.all([
        adminFetch("/api/admin/teachers"),
        adminFetch("/api/admin/students"),
        adminFetch("/api/teacher/assignments"),
        adminFetch("/api/admin/submissions"),
        adminFetch("/api/admin/disputes"),
        adminFetch("/api/admin/health"),
      ]);

      const tList = Array.isArray(teachers) ? teachers : [];
      const stList = Array.isArray(students) ? students : [];
      const aList = Array.isArray(assignments) ? assignments : [];
      const subList = Array.isArray(submissions) ? submissions : [];
      const dList = Array.isArray(disputes) ? disputes : [];

      document.getElementById("statTotalTeachers").textContent = String(tList.length);
      document.getElementById("statTotalStudents").textContent = String(stList.length);
      document.getElementById("statTotalAssignments").textContent = String(aList.length);
      document.getElementById("statTotalSubmissions").textContent = String(subList.length);
      document.getElementById("statOpenDisputes").textContent = String(dList.filter((d) => d.status === "open").length);

      const scored = subList.filter((s) => s.ai_confidence_score != null);
      const avgConfidence = scored.length > 0
        ? (scored.reduce((sum, s) => sum + Number(s.ai_confidence_score || 0), 0) / scored.length).toFixed(1)
        : "—";
      document.getElementById("statAvgConfidence").textContent = avgConfidence;

      // AI provider status (booleans only)
      const providerContainer = document.getElementById("aiProviderStatus");
      providerContainer.innerHTML = "";
      const keys = (health && health.ai_keys_configured) || {};
      const entries = Object.entries(keys);
      if (entries.length === 0) {
        providerContainer.appendChild(el("div", { class: "empty-state", text: "No provider status reported." }));
      } else {
        entries.forEach(([provider, configured]) => {
          const isSet = Boolean(configured);
          const niceName = PROVIDER_LABELS[provider.toLowerCase()] || (provider.charAt(0).toUpperCase() + provider.slice(1));
          providerContainer.appendChild(
            el("div", { class: "ai-provider" }, [
              el("h4", { text: niceName }),
              el("span", {
                class: `ai-status-badge ${isSet ? "configured" : "missing"}`,
                text: isSet ? "Configured" : "Not configured",
              }),
            ])
          );
        });
      }

      // Doughnut chart (destroy old instance to prevent canvas reuse errors)
      const ctx = document.getElementById("statusChart");
      if (ctx && typeof window.Chart === "function") {
        if (statusChartInstance) {
          statusChartInstance.destroy();
          statusChartInstance = null;
        }
        const statusCounts = {};
        subList.forEach((s) => {
          const key = statusLabel(s.status);
          statusCounts[key] = (statusCounts[key] || 0) + 1;
        });

        const labels = Object.keys(statusCounts);
        const values = Object.values(statusCounts);

        statusChartInstance = new window.Chart(ctx, {
          type: "doughnut",
          data: {
            labels: labels.length ? labels : ["No submissions"],
            datasets: [{
              data: values.length ? values : [1],
              backgroundColor: values.length
                ? ["#7a1f32", "#1f4e3d", "#d4a644", "#56463d", "#9a2b42"]
                : ["#e5d8c5"],
              borderColor: "#fffdf9",
              borderWidth: 2,
            }],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: {
                position: "bottom",
                labels: { color: "#241914", font: { family: "Inter, sans-serif" } },
              },
            },
          },
        });
      }
    } catch (err) {
      showBanner(adminStatus, err.message || "Failed to load system dashboard.", "error");
    }
  }

  // --- Teachers ---
  async function loadTeachers() {
    const container = document.getElementById("teachersList");
    try {
      const teachers = await adminFetch("/api/admin/teachers");
      const list = Array.isArray(teachers) ? teachers : [];
      container.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No teachers found." }));
        return;
      }

      list.forEach((t) => {
        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, [
              el("h3", { text: t.username }),
              el("p", { text: `ID: ${t.id} • Email: ${t.email || "—"}` }),
            ]),
            el("div", { class: "list-item-meta" }, [
              el("span", { class: `role-badge ${t.role === "admin" ? "admin" : "teacher"}`, text: t.role }),
              el("span", { text: formatDate(t.created_at) }),
            ]),
          ])
        );
      });
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load teachers." }));
    }
  }

  // --- Students ---
  async function loadStudents() {
    const container = document.getElementById("studentsList");
    try {
      const students = await adminFetch("/api/admin/students");
      const list = Array.isArray(students) ? students : [];
      container.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No students found." }));
        return;
      }

      list.forEach((s) => {
        const viewBtn = el("button", {
          type: "button",
          class: "btn-small primary",
          text: "View Submissions",
          onClick: () => viewStudentSubmissions(s.id),
        });

        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, [
              el("h3", { text: s.anonymous_id }),
              el("p", { text: `${s.class_name || "—"} • Teacher: ${s.teacher_name || "—"}` }),
              el("p", { text: `Submissions: ${s.completed_submissions ?? 0}/${s.total_submissions ?? 0} completed` }),
            ]),
            el("div", { class: "list-item-meta" }, [
              el("span", { text: formatDate(s.created_at) }),
              viewBtn,
            ]),
          ])
        );
      });
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load students." }));
    }
  }

  // --- Submissions ---
  async function loadSubmissions() {
    const container = document.getElementById("submissionsList");
    try {
      const submissions = await adminFetch("/api/admin/submissions");
      const list = Array.isArray(submissions) ? submissions : [];
      container.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No submissions found." }));
        return;
      }

      list.forEach((s) => {
        const contentNodes = [
          el("h3", { text: s.student_anonymous_id }),
          el("p", { text: s.assignment_title || "—" }),
          el("p", { text: `${s.class_name || "—"} • Teacher: ${s.teacher_name || "—"}` }),
          el("p", {}, [
            "Status: ",
            el("strong", { text: statusLabel(s.status) }),
            " • Confidence: ",
            el("strong", { text: s.ai_confidence_score ?? "—" }),
            "/10 • Grade: ",
            el("strong", { text: s.final_grade ?? "—" }),
            "/10",
          ]),
        ];
        if (s.dispute_message) {
          contentNodes.push(el("p", { class: "dispute-note", text: `Dispute: ${s.dispute_message}` }));
        }

        const badge = s.dispute_message
          ? el("span", {
              class: `role-badge ${s.dispute_resolved ? "resolved" : "open"}`,
              text: s.dispute_resolved ? "Resolved" : "Dispute Open",
            })
          : el("span", { class: `status-badge ${s.status || "started"}`, text: statusLabel(s.status) });

        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, contentNodes),
            el("div", { class: "list-item-meta" }, [
              badge,
              el("span", { text: formatDate(s.created_at) }),
            ]),
          ])
        );
      });
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load submissions." }));
    }
  }

  // --- View single student submissions ---
  async function viewStudentSubmissions(studentId) {
    try {
      const data = await adminFetch(`/api/admin/students/${encodeURIComponent(studentId)}/submissions`);
      const container = document.getElementById("submissionsList");
      container.innerHTML = "";

      const anonId = (data && data.student && data.student.anonymous_id) || `Student #${studentId}`;
      container.appendChild(el("h3", { style: "margin-bottom:12px;", text: `Submissions for ${anonId}` }));

      const subs = (data && Array.isArray(data.submissions)) ? data.submissions : [];
      if (subs.length === 0) {
        container.appendChild(el("div", { class: "empty-state", style: "margin-bottom:12px;", text: "No submissions yet." }));
      } else {
        subs.forEach((s) => {
          const contentNodes = [
            el("h3", { text: s.assignment_title || "—" }),
            el("p", {}, [
              "Status: ",
              el("strong", { text: statusLabel(s.status) }),
              " • Confidence: ",
              el("strong", { text: s.ai_confidence_score ?? "—" }),
              "/10 • Grade: ",
              el("strong", { text: s.final_grade ?? "—" }),
              "/10",
            ]),
          ];
          if (s.dispute_message) {
            contentNodes.push(el("p", { class: "dispute-note", text: `Dispute: ${s.dispute_message}` }));
          }

          container.appendChild(
            el("div", { class: "list-item" }, [
              el("div", { class: "list-item-content" }, contentNodes),
              el("div", { class: "list-item-meta" }, [
                el("span", { text: formatDate(s.created_at) }),
              ]),
            ])
          );
        });
      }

      container.appendChild(
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-auto",
          style: "margin-top:8px;",
          text: "Back to All Submissions",
          onClick: loadSubmissions,
        })
      );
      activateTab("submissions");
    } catch (err) {
      toast(err.message || "Could not load student submissions.", "error");
    }
  }

  // --- Disputes ---
  async function loadDisputes() {
    const container = document.getElementById("disputesList");
    try {
      const disputes = await adminFetch("/api/admin/disputes");
      const list = Array.isArray(disputes) ? disputes : [];
      container.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No disputes found." }));
        return;
      }

      list.forEach((d) => {
        const contentNodes = [
          el("h3", { text: d.student_anonymous_id }),
          el("p", { text: d.message }),
        ];
        if (d.teacher_response) {
          contentNodes.push(el("p", { class: "teacher-reply-note", text: `Teacher: ${d.teacher_response}` }));
        }

        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, contentNodes),
            el("div", { class: "list-item-meta" }, [
              el("span", { class: `role-badge ${d.status === "resolved" ? "resolved" : "open"}`, text: statusLabel(d.status) }),
              el("span", { text: formatDate(d.created_at) }),
            ]),
          ])
        );
      });
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load disputes." }));
    }
  }

  // --- Add teacher ---
  document.getElementById("addTeacherForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("addTeacherStatus");
    const username = document.getElementById("newTeacherUsername").value.trim();
    const password = document.getElementById("newTeacherPassword").value;
    const email = document.getElementById("newTeacherEmail").value.trim();

    if (!username || password.length < 6) {
      showBanner(statusEl, "Username required and password must be at least 6 characters.", "error");
      return;
    }

    const btn = document.getElementById("addTeacherBtn");
    setButtonBusy(btn, true, "Creating...");

    try {
      const formData = new FormData();
      formData.append("username", username);
      formData.append("password", password);
      if (email) formData.append("email", email);

      const data = await adminFetch("/api/admin/teachers", { method: "POST", body: formData });
      showBanner(statusEl, `Teacher "${data.username}" created.`, "success");
      document.getElementById("addTeacherForm").reset();
      await Promise.all([loadTeachers(), loadDashboard()]);
    } catch (err) {
      showBanner(statusEl, err.message || "Failed to create teacher.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Purge unit ---
  document.getElementById("purgeBtn").addEventListener("click", async () => {
    const resultEl = document.getElementById("purgeResult");
    const unitId = document.getElementById("purgeUnitId").value.trim();
    if (!unitId) {
      showBanner(resultEl, "Please enter a Unit ID.", "error");
      return;
    }
    if (!window.confirm(`Permanently delete ALL data for unit "${unitId}" across ALL teachers? This cannot be undone.`)) {
      return;
    }

    const btn = document.getElementById("purgeBtn");
    setButtonBusy(btn, true, "Purging...");

    try {
      const data = await adminFetch(`/api/admin/units/${encodeURIComponent(unitId)}/purge`, {
        method: "POST",
      });
      showBanner(
        resultEl,
        `Purged unit "${data.purged_unit || unitId}" across all teachers (${data.purged_assignments ?? 0} assignment(s), ${data.purged_submissions ?? 0} submission(s), ${data.purged_disputes ?? 0} dispute(s)).`,
        "success"
      );
      document.getElementById("purgeUnitId").value = "";
      await loadDashboard();
    } catch (err) {
      showBanner(resultEl, err.message || "Purge failed.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Initial load (wait for deferred Chart.js) ---
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", loadDashboard);
  } else {
    loadDashboard();
  }
})();
