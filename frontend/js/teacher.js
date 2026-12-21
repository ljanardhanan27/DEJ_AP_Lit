/* Teacher Desk logic — strictly XSS-safe DOM builders, 401 redirect, button busy states, file validation. */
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
    toast,
    renderCompanionBadge,
    renderLiteraryQuip,
    portalUrl,
    clearAuth,
    formatDate,
    isValidFilenameExt,
    statusLabel,
    escapeHtml,
  } = window.DEJ;

  const token = localStorage.getItem("token");
  const userType = localStorage.getItem("userType");
  if (!token || (userType && userType === "student")) {
    clearAuth(true);
    window.location.href = portalUrl("edu");
    return;
  }

  const storedName = localStorage.getItem("username");
  if (storedName) {
    document.getElementById("teacherWelcome").textContent = `Welcome back, ${storedName} — Dear Reader, let's build close readers.`;
  }
  renderCompanionBadge(document.getElementById("companionBadge"), "Teacher");
  renderLiteraryQuip(document.getElementById("literaryQuip"), 1);

  document.getElementById("logoutBtn").addEventListener("click", () => {
    clearAuth(true);
    window.location.href = portalUrl("edu");
  });

  function authHeaders() {
    return { Authorization: `Bearer ${token}` };
  }

  function handleUnauthorized(res) {
    if (res && res.status === 401) {
      clearAuth(true);
      window.location.href = "index.html";
      return true;
    }
    return false;
  }

  async function apiFetch(path, options) {
    const opts = Object.assign({}, options);
    opts.headers = Object.assign({}, authHeaders(), opts.headers || {});
    const res = await fetch(`${API_BASE}${path}`, opts);
    if (handleUnauthorized(res)) {
      throw new Error("Session expired. Redirecting to login...");
    }
    const data = await safeJson(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(data, `Request failed (${res.status})`));
    }
    return data;
  }

  // --- Tabs ---
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => {
        const active = t === tab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      const panel = document.getElementById(`tab-${tab.dataset.tab}`);
      if (panel) panel.classList.add("active");
    });
  });

  // --- Load classes ---
  async function loadClasses() {
    const container = document.getElementById("classesList");
    try {
      const classes = await apiFetch("/api/teacher/classes");
      const list = Array.isArray(classes) ? classes : [];
      document.getElementById("countClasses").textContent = String(list.length);
      container.innerHTML = "";

      const assignSelect = document.getElementById("assignClass");
      const importSelect = document.getElementById("importClass");

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No classes yet. Use Create Class above to open your first reading room." }));
        assignSelect.innerHTML = "";
        importSelect.innerHTML = "";
        assignSelect.appendChild(el("option", { value: "", text: "Create a class first..." }));
        importSelect.appendChild(el("option", { value: "", text: "Create a class first..." }));
        return;
      }

      list.forEach((cls) => {
        const copyBtn = el("button", {
          type: "button",
          class: "btn-small secondary copy-code-btn",
          text: "Copy Code",
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(String(cls.class_code || ""));
              toast(`Copied class code ${cls.class_code}`, "success");
            } catch (_) {
              toast(`Class code: ${cls.class_code}`, "info");
            }
          },
        });

        const viewBtn = el("button", {
          type: "button",
          class: "btn-small secondary",
          text: "View Roster IDs",
          onClick: () => viewClassStudents(cls.id, cls.name, cls.class_code),
        });

        const item = el("div", { class: "list-item" }, [
          el("div", { class: "list-item-content" }, [
            el("h3", { text: cls.name }),
            el("p", {}, [
              "Class Code: ",
              el("code", { text: cls.class_code }),
              copyBtn,
            ]),
            el("p", { text: `Students enrolled: ${cls.student_count ?? 0}` }),
          ]),
          el("div", { class: "list-item-meta" }, [
            el("span", { class: "stat-badge pending", text: `ID: ${cls.id}` }),
            viewBtn,
          ]),
        ]);
        container.appendChild(item);
      });

      const fillSelect = (sel) => {
        sel.innerHTML = "";
        list.forEach((c) => {
          sel.appendChild(el("option", { value: c.id, text: `${c.name} (${c.class_code})` }));
        });
      };
      fillSelect(assignSelect);
      fillSelect(importSelect);
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load classes." }));
    }
  }

  // --- Create class ---
  document.getElementById("createClassForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("createClassStatus");
    const name = document.getElementById("className").value.trim();
    if (!name) {
      showBanner(statusEl, "Please enter a class name.", "error");
      return;
    }

    const btn = document.getElementById("createClassBtn");
    setButtonBusy(btn, true, "Creating...");

    try {
      const formData = new FormData();
      formData.append("name", name);
      const data = await apiFetch("/api/teacher/classes", { method: "POST", body: formData });
      showBanner(statusEl, `Created "${data.name}" — Class Code: ${data.class_code}`, "success");
      document.getElementById("createClassForm").reset();
      await loadClasses();
    } catch (err) {
      showBanner(statusEl, err.message, "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- View roster anonymous IDs ---
  async function viewClassStudents(classId, className, classCode) {
    const container = document.getElementById("classesList");
    try {
      const students = await apiFetch(`/api/teacher/classes/${encodeURIComponent(classId)}/students`);
      const list = Array.isArray(students) ? students : [];
      container.innerHTML = "";

      container.appendChild(
        el("h3", { text: `${className} (${classCode}) — ${list.length} student(s)` })
      );

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", style: "margin:12px 0;", text: "No students in this class yet." }));
      } else {
        const grid = el("div", { class: "roster-grid" });
        list.forEach((s) => {
          grid.appendChild(el("span", { class: "roster-chip", text: s.anonymous_id }));
        });
        container.appendChild(grid);
      }

      container.appendChild(
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-auto",
          text: "Back to Classes",
          onClick: loadClasses,
        })
      );
    } catch (err) {
      toast(err.message || "Could not load roster.", "error");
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

    resultEl.classList.remove("hidden");
    resultEl.innerHTML = "";

    if (!classId) {
      resultEl.appendChild(el("p", { class: "status error", text: "Create and select a class first." }));
      return;
    }
    if (!file) {
      resultEl.appendChild(el("p", { class: "status error", text: "Choose a .csv or .xlsx file." }));
      return;
    }
    if (!isValidFilenameExt(file, [".csv", ".xlsx"])) {
      resultEl.appendChild(el("p", { class: "status error", text: "Only .csv and .xlsx roster files are allowed." }));
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      resultEl.appendChild(el("p", { class: "status error", text: "Roster file must be 2 MB or smaller." }));
      return;
    }

    const btn = document.getElementById("importStudentsBtn");
    setButtonBusy(btn, true, "Importing...");

    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("mode", mode);

      const data = await apiFetch(`/api/teacher/classes/${encodeURIComponent(classId)}/import-students`, {
        method: "POST",
        body: formData,
      });

      resultEl.appendChild(
        el("p", {
          class: "status success",
          text: `Imported ${data.created_count} student(s) into "${data.class_name}" (skipped: ${data.skipped_count}).`,
        })
      );

      if (data.mode === "auto") {
        resultEl.appendChild(
          el("p", {
            class: "small",
            style: "margin-top:8px;",
            text: "Download this CSV now — student names are NEVER stored in the database.",
          })
        );
      }

      if (data.created_count > 0 && data.csv) {
        const dlBtn = el("button", {
          type: "button",
          class: "btn btn-secondary btn-auto",
          style: "margin:8px 0;",
          text: "Download Roster CSV",
          onClick: () => {
            const blob = new Blob([data.csv], { type: "text/csv;charset=utf-8;" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `class_${String(data.class_code || "roster").replace(/[^A-Za-z0-9_-]/g, "")}_roster.csv`;
            a.click();
            URL.revokeObjectURL(url);
          },
        });
        resultEl.appendChild(dlBtn);

        const tbody = el("tbody");
        (Array.isArray(data.students) ? data.students : []).forEach((s) => {
          tbody.appendChild(
            el("tr", {}, [
              el("td", { text: s.label }),
              el("td", {}, [el("code", { text: s.anonymous_id })]),
              el("td", {}, [el("code", { text: data.class_code })]),
            ])
          );
        });

        resultEl.appendChild(
          el("div", { class: "table-wrap" }, [
            el("table", { class: "dej-table" }, [
              el("thead", {}, [
                el("tr", {}, [
                  el("th", { text: "Label" }),
                  el("th", { text: "Anonymous ID" }),
                  el("th", { text: "Class Code" }),
                ]),
              ]),
              tbody,
            ]),
          ])
        );
      }

      if (Array.isArray(data.skipped) && data.skipped.length > 0) {
        const details = data.skipped.map((x) => `${x.label} (${x.reason})`).join(", ");
        resultEl.appendChild(
          el("p", { class: "small", style: "margin-top:8px;", text: `Skipped: ${details}` })
        );
      }

      fileInput.value = "";
      await loadClasses();
    } catch (err) {
      resultEl.appendChild(el("p", { class: "status error", text: err.message || "Import failed." }));
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Load texts ---
  async function loadTexts() {
    const container = document.getElementById("textsList");
    const select = document.getElementById("assignText");
    try {
      const texts = await apiFetch("/api/teacher/texts");
      const list = Array.isArray(texts) ? texts : [];
      document.getElementById("countTexts").textContent = String(list.length);
      container.innerHTML = "";
      select.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No texts uploaded yet. Add a passage above!" }));
        select.appendChild(el("option", { value: "", text: "Upload a text first..." }));
        return;
      }

      list.forEach((t) => {
        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, [
              el("h3", { text: t.title }),
              el("p", { text: `${t.author || "Unknown author"} • Text ID: ${t.id}` }),
            ]),
            el("div", { class: "list-item-meta" }, [
              el("span", { class: "stat-badge pending", text: "Encrypted" }),
            ]),
          ])
        );
        select.appendChild(el("option", { value: t.id, text: t.title }));
      });
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load texts." }));
    }
  }

  // --- Upload text ---
  document.getElementById("uploadTextForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("uploadTextStatus");
    hideBanner(statusEl);

    const title = document.getElementById("textTitle").value.trim();
    const author = document.getElementById("textAuthor").value.trim();
    const file = document.getElementById("textFile").files[0];
    const content = document.getElementById("textContent").value.trim();

    if (!title) {
      showBanner(statusEl, "Please enter a title for the passage.", "error");
      return;
    }
    if (!file && !content) {
      showBanner(statusEl, "Please upload a .txt/.md file or paste passage content.", "error");
      return;
    }
    if (file) {
      if (!isValidFilenameExt(file, [".pdf", ".txt", ".md"])) {
        showBanner(statusEl, "Only .pdf, .txt, and .md text files are supported.", "error");
        return;
      }
      const isPdf = file.name.toLowerCase().endsWith(".pdf");
      const maxBytes = isPdf ? 5 * 1024 * 1024 : 500 * 1024;
      if (file.size > maxBytes) {
        showBanner(statusEl, isPdf ? "PDF file must be 5 MB or smaller." : "Text file must be 500 KB or smaller.", "error");
        return;
      }
    }

    const btn = document.getElementById("uploadTextBtn");
    setButtonBusy(btn, true, "Uploading...");

    try {
      const formData = new FormData();
      formData.append("title", title);
      if (author) formData.append("author", author);
      if (file) formData.append("file", file);
      if (content) formData.append("content", content);

      const data = await apiFetch("/api/teacher/texts", { method: "POST", body: formData });
      const countParts = [
        `chars: ${data.char_count ?? 0}`,
        data.page_count ? `pages: ${data.page_count}` : null,
      ].filter(Boolean).join(" • ");
      showBanner(statusEl, `Uploaded "${data.title}" (ID: ${data.id}) — ${countParts}.`, "success");
      document.getElementById("uploadTextForm").reset();
      await loadTexts();
    } catch (err) {
      showBanner(statusEl, err.message || "Upload failed.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Load assignments ---
  async function loadAssignments() {
    const container = document.getElementById("assignmentsList");
    const recent = document.getElementById("recentAssignments");
    try {
      const assignments = await apiFetch("/api/teacher/assignments");
      const list = Array.isArray(assignments) ? assignments : [];
      document.getElementById("countAssignments").textContent = String(list.length);
      container.innerHTML = "";
      recent.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No assignments yet. Create one above to begin!" }));
        recent.appendChild(el("div", { class: "empty-state", text: "No recent assignments yet." }));
        return;
      }

      list.forEach((a) => {
        const total = Number(a.total_students || 0);
        const completed = Number(a.completed_count || 0);
        const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

        const viewBtn = el("button", {
          type: "button",
          class: "btn-small primary",
          text: "View Submissions",
          onClick: () => viewSubmissions(a.id, a.title),
        });
        const exportBtn = el("button", {
          type: "button",
          class: "btn-small secondary",
          text: "Export CSV",
          onClick: () => exportCSV(a.id, exportBtn),
        });

        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, [
              el("h3", { text: a.title }),
              el("p", { text: `${a.class_name} • ${a.text_title}` }),
              el("p", {}, [
                "Unit: ",
                el("code", { text: a.unit_id }),
                ` • ${completed}/${total} completed`,
              ]),
            ]),
            el("div", { class: "list-item-meta" }, [
              el("span", { class: `stat-badge ${completed > 0 ? "completed" : "pending"}`, text: `${pct}% done` }),
              el("div", { class: "action-group" }, [viewBtn, exportBtn]),
            ]),
          ])
        );
      });

      list.slice(0, 5).forEach((a) => {
        recent.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, [
              el("h3", { text: a.title }),
              el("p", { text: `${a.class_name} • ${a.text_title}` }),
            ]),
            el("div", { class: "list-item-meta" }, [
              el("span", { class: "stat-badge pending", text: `${a.completed_count}/${a.total_students}` }),
            ]),
          ])
        );
      });
    } catch (err) {
      container.innerHTML = "";
      container.appendChild(el("div", { class: "status error", text: err.message || "Failed to load assignments." }));
    }
  }

  // --- Create assignment ---
  document.getElementById("createAssignmentForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("createAssignmentStatus");
    hideBanner(statusEl);

    const title = document.getElementById("assignTitle").value.trim();
    const classId = document.getElementById("assignClass").value;
    const textId = document.getElementById("assignText").value;
    const unitId = document.getElementById("assignUnitId").value.trim();
    const socraticRaw = document.getElementById("socraticQuestions").value.trim() || "[]";
    const readingRaw = document.getElementById("readingCheckQuestions").value.trim() || "[]";

    if (!title || !classId || !textId) {
      showBanner(statusEl, "Please fill in title, class, and text.", "error");
      return;
    }

    try {
      const sParsed = JSON.parse(socraticRaw);
      const rParsed = JSON.parse(readingRaw);
      if (!Array.isArray(sParsed) || !Array.isArray(rParsed)) {
        throw new Error("Questions must be JSON arrays.");
      }
    } catch (err) {
      showBanner(statusEl, `Invalid questions JSON: ${err.message}`, "error");
      return;
    }

    const btn = document.getElementById("createAssignmentBtn");
    setButtonBusy(btn, true, "Creating...");

    try {
      const formData = new FormData();
      formData.append("title", title);
      formData.append("text_id", textId);
      formData.append("class_id", classId);
      if (unitId) formData.append("unit_id", unitId);
      formData.append("socratic_questions", socraticRaw);
      formData.append("reading_check_questions", readingRaw);

      const data = await apiFetch("/api/teacher/assignments", { method: "POST", body: formData });
      showBanner(statusEl, `Created "${data.title}" (Unit ID: ${data.unit_id}).`, "success");
      document.getElementById("createAssignmentForm").reset();
      await loadAssignments();
    } catch (err) {
      showBanner(statusEl, err.message || "Failed to create assignment.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Generate questions ("Do a call") ---
  document.getElementById("generateQuestionsBtn").addEventListener("click", async () => {
    const statusEl = document.getElementById("createAssignmentStatus");
    const textId = document.getElementById("assignText").value;
    if (!textId) {
      showBanner(statusEl, "Please upload and select a text first.", "error");
      return;
    }

    const btn = document.getElementById("generateQuestionsBtn");
    setButtonBusy(btn, true, "Calling AI...");

    try {
      const data = await apiFetch(`/api/teacher/texts/${encodeURIComponent(textId)}/generate-questions`, {
        method: "POST",
      });
      document.getElementById("socraticQuestions").value = JSON.stringify(data.socratic_questions || [], null, 2);
      document.getElementById("readingCheckQuestions").value = JSON.stringify(data.reading_check_questions || [], null, 2);
      const mcqCount = Array.isArray(data.reading_check_questions) ? data.reading_check_questions.length : 0;
      const openCount = Array.isArray(data.socratic_questions) ? data.socratic_questions.length : 0;
      const badge = document.getElementById("questionBankBadge");
      badge.textContent = `${mcqCount} MCQs • ${openCount} Open-Ended ready`;
      badge.classList.remove("hidden");
      showBanner(statusEl, "Drafted Socratic & reading-check questions! Feel free to edit before saving.", "success");
    } catch (err) {
      showBanner(statusEl, err.message || "AI generation failed.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- View submissions ---
  async function viewSubmissions(assignmentId, assignmentTitle) {
    const container = document.getElementById("assignmentsList");
    try {
      const submissions = await apiFetch(`/api/teacher/assignments/${encodeURIComponent(assignmentId)}/submissions`);
      const list = Array.isArray(submissions) ? submissions : [];
      container.innerHTML = "";

      container.appendChild(
        el("div", { style: "display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:12px;" }, [
          el("h3", { style: "margin:0;", text: `Submissions — ${assignmentTitle || `Assignment #${assignmentId}`}` }),
          el("button", {
            type: "button",
            class: "btn btn-secondary btn-auto",
            text: "Copy All Seminar Questions",
            onClick: () => copyAllSeminarQuestions(assignmentId),
          }),
        ])
      );

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", style: "margin-bottom:12px;", text: "No submissions yet." }));
      } else {
        const rows = list.map((s) => {
          const flags = s.flags || {};
          const flagEls = [];
          if (flags.paste) flagEls.push(el("span", { class: "flag paste", title: "Long pasted text detected", text: "Paste" }));
          if (flags.edit) flagEls.push(el("span", { class: "flag edit", title: "Revised / multiple dialogue turns", text: "Edit" }));
          if (flagEls.length === 0) {
            flagEls.push(el("span", { class: "flag", text: "—" }));
          }

          const elapsed = s.elapsed_seconds ? formatElapsed(s.elapsed_seconds) : "—";
          const mcq = s.mcq_score != null ? String(s.mcq_score) : "—";
          const voice = s.voice_turn_count != null ? String(s.voice_turn_count) : "—";
          const quotes = s.verified_quote_count != null ? String(s.verified_quote_count) : "—";
          const path = s.chosen_path || "—";
          const grade = s.final_grade != null ? String(s.final_grade) : "—";

          const readDejBtn = el("button", {
            type: "button",
            class: "btn-small secondary",
            text: "Read DEJ",
            onClick: () => openDejModal(s.id),
          });
          const overrideBtn = el("button", {
            type: "button",
            class: "btn-small secondary",
            text: "Grade Override",
            onClick: () => openGradeOverrideModal(s.id, grade, () => viewSubmissions(assignmentId, assignmentTitle)),
          });
          const copyBtn = el("button", {
            type: "button",
            class: "btn-small secondary",
            text: "Copy Seminar Questions",
            onClick: () => copySeminarQuestions(s.seminar_question),
          });

          return el("tr", {}, [
            el("td", {}, [el("code", { text: path })]),
            el("td", {}, [el("code", { text: mcq })]),
            el("td", {}, [el("code", { text: voice })]),
            el("td", {}, [el("code", { text: quotes })]),
            el("td", {}, [el("code", { text: elapsed })]),
            el("td", {}, [el("div", { class: "flags-chip" }, flagEls)]),
            el("td", {}, [el("strong", { text: grade })]),
            el("td", {}, [el("div", { class: "action-group" }, [readDejBtn, overrideBtn, copyBtn])]),
          ]);
        });

        const thead = el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Path" }),
            el("th", { text: "MCQ" }),
            el("th", { text: "Voice" }),
            el("th", { text: "Quotes" }),
            el("th", { text: "Time" }),
            el("th", { text: "Flags" }),
            el("th", { text: "Grade" }),
            el("th", { text: "Actions" }),
          ]),
        ]);

        container.appendChild(
          el("div", { class: "table-wrap" }, [
            el("table", { class: "submissions-table" }, [
              thead,
              el("tbody", {}, rows),
            ]),
          ])
        );
      }

      container.appendChild(
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-auto",
          style: "margin-top:8px;",
          text: "Back to Assignments",
          onClick: loadAssignments,
        })
      );
    } catch (err) {
      toast(err.message || "Could not load submissions.", "error");
    }
  }

  // --- Format elapsed seconds as mm:ss ---
  function formatElapsed(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  // --- Open DEJ detail modal ---
  async function openDejModal(submissionId) {
    const modal = document.getElementById("modal-dej");
    const body = document.getElementById("dejModalBody");
    const footer = document.getElementById("dejModalFooter");
    const backdrop = document.getElementById("dejModalBackdrop");
    const closeBtn = document.getElementById("dejModalClose");

    body.innerHTML = "<p class=\"small muted\">Loading DEJ content...</p>";
    footer.innerHTML = "";
    modal.classList.remove("hidden");

    const closeModal = () => {
      modal.classList.add("hidden");
    };

    closeBtn.onclick = closeModal;
    backdrop.onclick = closeModal;

    try {
      const data = await apiFetch(`/api/teacher/submissions/${encodeURIComponent(submissionId)}/dej`);

      const quotesHtml = (Array.isArray(data.dej.quotes) ? data.dej.quotes : []).map((q, i) =>
        el("div", { class: "quote-item" }, [
          el("p", { class: "mono", text: `"${String(q.quote || "")}"` }),
          el("div", { class: "quote-page", text: `Page ${q.page ?? "—"} • Quote ${i + 1}` }),
        ])
      );

      const annotationsHtml = (Array.isArray(data.dej.annotations) ? data.dej.annotations : []).map((a) =>
        el("p", { class: "mono", text: String(a.annotation || "") })
      );

      const dialogueHtml = (Array.isArray(data.dej.dialogue_turns) ? data.dej.dialogue_turns : []).map((t) =>
        el("p", {}, [
          el("strong", { text: String(t.speaker || "student") + ": " }),
          String(t.question || t.response || ""),
        ])
      );

      const readingCheckHtml = (Array.isArray(data.dej.reading_check_answers) ? data.dej.reading_check_answers : []).map((a) =>
        el("p", { class: "mono", text: `Q: ${String(a.question || "")} — A: ${String(a.answer || "")}` })
      );

      const breakdown = data.breakdown || {};
      const quiz = data.quiz || null;

      body.innerHTML = "";
      body.appendChild(el("div", { class: "dej-detail" }, [
        el("h3", { text: `Student: ${data.student_anonymous_id || "—"}` }),
        el("div", { class: "chips" }, [
          el("span", { class: "chip", text: `DEJ Score: ${breakdown.dej_score ?? 0}/9` }),
          el("span", { class: "chip", text: `MCQ: ${data.mcq_score ?? "—"}` }),
          el("span", { class: "chip", text: `Path: ${data.chosen_path || "—"}` }),
          el("span", { class: "chip", text: `Voice Turns: ${data.voice_turn_count ?? "—"}` }),
          el("span", { class: "chip", text: `Verified Quotes: ${data.verified_quote_count ?? "—"}` }),
          el("span", { class: "chip", text: `Time: ${formatElapsed(data.elapsed_seconds)}` }),
        ]),
        el("h3", { text: "Quotes" }),
        ...quotesHtml,
        el("h3", { text: "Annotations" }),
        ...annotationsHtml,
        el("h3", { text: "Dialogue Turns" }),
        ...dialogueHtml,
        el("h3", { text: "Reading Check Answers" }),
        ...readingCheckHtml,
        quiz ? el("div", {}, [
          el("h3", { text: "Quiz" }),
          el("p", { class: "mono", text: `Points awarded: ${quiz.points_awarded ?? "—"}` }),
        ]) : null,
      ]));

      footer.appendChild(el("button", {
        type: "button",
        class: "btn btn-secondary btn-auto",
        text: "Close",
        onClick: closeModal,
      }));
    } catch (err) {
      body.innerHTML = "";
      body.appendChild(el("p", { class: "status error", text: err.message || "Failed to load DEJ detail." }));
      footer.appendChild(el("button", {
        type: "button",
        class: "btn btn-secondary btn-auto",
        text: "Close",
        onClick: closeModal,
      }));
    }
  }

  // --- Open Grade Override modal ---
  async function openGradeOverrideModal(submissionId, currentGrade, onSaved) {
    const modal = document.getElementById("modal-grade-override");
    const body = document.getElementById("gradeModalBody");
    const backdrop = document.getElementById("gradeModalBackdrop");
    const closeBtn = document.getElementById("gradeModalClose");
    const cancelBtn = document.getElementById("gradeModalCancelBtn");
    const form = document.getElementById("gradeOverrideForm");
    const input = document.getElementById("gradeOverrideValue");
    const submitBtn = document.getElementById("gradeOverrideSubmitBtn");

    input.value = currentGrade === "—" ? "" : currentGrade;
    body.innerHTML = "";
    body.appendChild(el("p", { class: "small muted" }, [
      "Override the final grade for submission ",
      el("strong", { text: String(submissionId) }),
      ".",
    ]));
    modal.classList.remove("hidden");

    const closeModal = () => {
      modal.classList.add("hidden");
      form.removeEventListener("submit", handleSubmit);
    };

    const handleSubmit = async (e) => {
      e.preventDefault();
      const gradeVal = input.value.trim();
      if (!gradeVal) {
        toast("Please enter a grade.", "error");
        return;
      }
      const gradeInt = parseInt(gradeVal, 10);
      if (isNaN(gradeInt) || gradeInt < 1 || gradeInt > 10) {
        toast("Grade must be an integer between 1 and 10.", "error");
        return;
      }
      setButtonBusy(submitBtn, true, "Overriding...");
      try {
        const formData = new FormData();
        formData.append("grade", String(gradeInt));
        await apiFetch(`/api/teacher/submissions/${encodeURIComponent(submissionId)}/grade`, {
          method: "POST",
          body: formData,
        });
        toast("Grade overridden.", "success");
        closeModal();
        if (typeof onSaved === "function") await onSaved();
      } catch (err) {
        toast(err.message || "Grade override failed.", "error");
      } finally {
        setButtonBusy(submitBtn, false);
      }
    };

    closeBtn.onclick = closeModal;
    backdrop.onclick = closeModal;
    cancelBtn.onclick = closeModal;
    form.removeEventListener("submit", handleSubmit);
    form.addEventListener("submit", handleSubmit);
  }

  // --- Copy All Seminar Questions (aggregated anonymous sheet) ---
  async function copyAllSeminarQuestions(assignmentId) {
    try {
      const sheet = await apiFetch(`/api/teacher/assignments/${encodeURIComponent(assignmentId)}/seminar-sheet`);
      const items = Array.isArray(sheet.students) ? sheet.students : [];
      const lines = items
        .map((item) => (item && item.seminar_question ? String(item.seminar_question).trim() : ""))
        .filter(Boolean);
      if (lines.length === 0) {
        toast("No seminar questions submitted yet.", "info");
        return;
      }
      const formatted = lines.map((q, i) => `${i + 1}. ${q}`).join("\n");
      await navigator.clipboard.writeText(formatted);
      toast(`Copied ${lines.length} anonymous seminar question(s)!`, "success");
    } catch (err) {
      toast(err.message || "Could not load seminar sheet.", "error");
    }
  }

  // --- Copy Seminar Questions ---
  function copySeminarQuestions(text) {
    if (!text || !String(text).trim()) {
      toast("No seminar question available for this submission.", "info");
      return;
    }
    navigator.clipboard.writeText(String(text)).then(() => {
      toast("Seminar question copied.", "success");
    }).catch(() => {
      toast("Seminar question: " + String(text), "info");
    });
  }

  // --- Export CSV ---
  async function exportCSV(assignmentId, btn) {
    setButtonBusy(btn, true, "Exporting...");
    try {
      const data = await apiFetch(`/api/teacher/assignments/${encodeURIComponent(assignmentId)}/export-csv`);
      const blob = new Blob([data.csv || ""], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `assignment_${String(assignmentId).replace(/[^0-9]/g, "")}_grades.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast("Grades CSV downloaded.", "success");
    } catch (err) {
      toast(err.message || "CSV export failed.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  }

  // --- Load disputes ---
  async function loadDisputes() {
    const container = document.getElementById("disputesList");
    try {
      const disputes = await apiFetch("/api/teacher/disputes");
      const list = Array.isArray(disputes) ? disputes : [];
      document.getElementById("countDisputes").textContent = String(list.length);
      container.innerHTML = "";

      if (list.length === 0) {
        container.appendChild(el("div", { class: "empty-state", text: "No open disputes — peaceful reading room vibes!" }));
        return;
      }

      list.forEach((d) => {
        const textarea = el("textarea", {
          class: "inline-textarea",
          rows: 2,
          maxlength: 1000,
          placeholder: "Write your thoughtful response...",
          "aria-label": `Response to ${d.student_anonymous_id}`,
        });

        const resolveBtn = el("button", {
          type: "button",
          class: "btn-small primary",
          text: "Resolve Dispute",
          onClick: async () => {
            const responseText = textarea.value.trim();
            if (!responseText) {
              toast("Please write a response first.", "error");
              textarea.focus();
              return;
            }
            setButtonBusy(resolveBtn, true, "Resolving...");
            try {
              const formData = new FormData();
              formData.append("response", responseText);
              await apiFetch(`/api/teacher/disputes/${encodeURIComponent(d.id)}/resolve`, {
                method: "POST",
                body: formData,
              });
              toast("Dispute resolved.", "success");
              await loadDisputes();
            } catch (err) {
              toast(err.message || "Failed to resolve dispute.", "error");
              setButtonBusy(resolveBtn, false);
            }
          },
        });

        container.appendChild(
          el("div", { class: "list-item" }, [
            el("div", { class: "list-item-content" }, [
              el("h3", { text: d.student_anonymous_id }),
              el("p", { text: d.message }),
              el("div", { class: "dispute-reply-box" }, [
                textarea,
                el("div", {}, [resolveBtn]),
              ]),
            ]),
            el("div", { class: "list-item-meta" }, [
              el("span", { class: "role-badge open", text: "Open" }),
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

  // --- Purge unit ---
  document.getElementById("purgeBtn").addEventListener("click", async () => {
    const resultEl = document.getElementById("purgeResult");
    const unitId = document.getElementById("purgeUnitId").value.trim();
    if (!unitId) {
      showBanner(resultEl, "Please enter a Unit ID.", "error");
      return;
    }
    if (!window.confirm(`Permanently delete ALL student submissions, disputes, and assignments for unit "${unitId}"? This cannot be undone.`)) {
      return;
    }

    const btn = document.getElementById("purgeBtn");
    setButtonBusy(btn, true, "Purging...");

    try {
      const data = await apiFetch(`/api/teacher/units/${encodeURIComponent(unitId)}/purge`, {
        method: "POST",
      });
      showBanner(
        resultEl,
        `Purged unit "${data.purged_unit || unitId}" — ${data.purged_assignments ?? 0} assignment(s), ${data.purged_submissions ?? 0} submission(s), ${data.purged_disputes ?? 0} dispute(s) removed.`,
        "success"
      );
      document.getElementById("purgeUnitId").value = "";
      await Promise.all([loadAssignments(), loadDisputes()]);
    } catch (err) {
      showBanner(resultEl, err.message || "Purge failed.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Initial load ---
  loadClasses();
  loadTexts();
  loadAssignments();
  loadDisputes();
})();
