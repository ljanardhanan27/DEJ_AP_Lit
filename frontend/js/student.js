/* Student DEJ workspace — Bearer student_token JWT, XSS-safe DOM builders,
   voice dictation (SpeechRecognition), TTS read-aloud, MCQ cards, highlight-to-cite,
   Review & Submit DEJ modal, quiz, draft auto-save. No correct_index ever reaches the client UI. */
(function () {
  "use strict";

  const {
    API_BASE,
    el,
    safeParseArray,
    setButtonBusy,
    extractErrorMessage,
    safeJson,
    showBanner,
    hideBanner,
    toast,
    renderCompanionBadge,
    renderCompanionPicker,
    renderLiteraryQuip,
    portalUrl,
    clearAuth,
    sanitizeFilename,
  } = window.DEJ;

  // --- Auth check ---
  const studentToken = localStorage.getItem("student_token");
  const anonymousId = localStorage.getItem("anonymous_id");
  const className = localStorage.getItem("class_name");

  if (!studentToken || !anonymousId) {
    clearAuth(true);
    window.location.href = portalUrl("stu");
    return;
  }

  document.getElementById("anonIdDisplay").textContent = anonymousId;
  if (className) {
    document.getElementById("classNameDisplay").textContent = ` • ${className}`;
  }
  renderCompanionBadge(document.getElementById("companionBadge"), "Reader");
  renderCompanionPicker(document.getElementById("companionMiniPicker"), () => {
    renderCompanionBadge(document.getElementById("companionBadge"), "Reader");
  });
  renderLiteraryQuip(document.getElementById("literaryQuip"), 2);

  document.getElementById("logoutBtn").addEventListener("click", () => {
    clearAuth(true);
    window.location.href = portalUrl("stu");
  });

  const statusBanner = document.getElementById("studentStatus");

  function authHeaders() {
    return { Authorization: `Bearer ${studentToken}` };
  }

  async function studentFetch(path, options) {
    const opts = Object.assign({}, options);
    opts.headers = Object.assign({}, authHeaders(), opts.headers || {});
    const res = await fetch(`${API_BASE}${path}`, opts);

    if (res.status === 401) {
      clearAuth(true);
      window.location.href = "index.html";
      throw new Error("Session expired. Redirecting to login...");
    }

    const data = await safeJson(res);
    if (!res.ok) {
      const err = new Error(extractErrorMessage(data, `Request failed (${res.status})`));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // --- State ---
  let currentAssignment = null;
  let currentSubmission = null;
  let chosenPath = null; // "voice_2" | "typed" | null
  let assignedSubset = { open: [], mcqs: [] }; // from choose-path (answer key stripped)
  let mcqAnswers = {}; // qid -> selected option index
  let openResponses = {}; // qid -> response text
  let dialogueTurns = [];
  let savedAnnotations = [];
  let savedQuotes = [];
  let dialogueTurnCount = 0;
  let selectedQuote = "";
  let selectedQuotePage = "";
  let currentTextContent = "";
  let quizTaken = false;
  let quizResult = null;
  let autoSaveTimer = null;
  let lastSavedPayload = null;

  // TTS / voice dictation state
  let ttsEnabled = false; // OFF by default
  let ttsUtterance = null;
  let recognition = null;
  let isDictating = false;
  let dictationTarget = null; // element to receive transcript
  let currentTranscript = "";

  // --- IndexedDB for local draft auto-save ---
  const DB_NAME = "DEJApp";
  const DB_VERSION = 1;

  function openDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("drafts")) {
          db.createObjectStore("drafts", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveDraft(type, data) {
    try {
      const db = await openDB();
      const tx = db.transaction("drafts", "readwrite");
      tx.objectStore("drafts").put({
        id: `${anonymousId}_${currentAssignment ? currentAssignment.id : "general"}_${type}`,
        type,
        data,
        updatedAt: Date.now(),
      });
    } catch (_) {
      // Offline draft storage is best-effort
    }
  }

  // Debounced auto-save on every edit
  function autoSave() {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      const payload = {
        chosenPath,
        assignedSubset,
        mcqAnswers,
        openResponses,
        selectedQuote,
        selectedQuotePage,
        annotationText: document.getElementById("annotationText")
          ? document.getElementById("annotationText").value : "",
        quotePage: document.getElementById("quotePage")
          ? document.getElementById("quotePage").value : "",
        transcript: currentTranscript,
      };
      const payloadStr = JSON.stringify(payload);
      if (payloadStr === lastSavedPayload) return;
      lastSavedPayload = payloadStr;
      saveDraft("workspace", payload);
    }, 800);
  }

  async function restoreDraft() {
    try {
      const db = await openDB();
      const tx = db.transaction("drafts", "readonly");
      const req = tx.objectStore("drafts").get(
        `${anonymousId}_${currentAssignment ? currentAssignment.id : "general"}_workspace`
      );
      return new Promise((resolve) => {
        req.onsuccess = () => resolve(req.result ? req.result.data : null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  // --- Progress panel ---
  function updateProgress() {
    const status = currentSubmission ? currentSubmission.status : "started";
    const PATH_LABELS = {
      voice_2: "Talk It Out (2 Open)",
      mix_1_3: "Mix (1 Open + 3 MCQ)",
      mcq_6: "Quick Check (6 MCQ)",
      typed: "Just Write (Legacy)",
    };
    document.getElementById("progressPath").textContent = chosenPath
      ? (PATH_LABELS[chosenPath] || chosenPath)
      : "—";
    const totalQ = assignedSubset.open.length + assignedSubset.mcqs.length;
    const answeredOpen = (assignedSubset.open || []).filter((q) => (openResponses[q.id] || "").trim().length > 0).length;
    const answeredMcq = (assignedSubset.mcqs || []).filter((m) => mcqAnswers[m.id] !== undefined).length;
    const answeredQ = answeredOpen + answeredMcq;
    document.getElementById("progressQuestions").textContent =
      totalQ > 0 ? `${Math.min(answeredQ, totalQ)}/${totalQ}` : "0/0";
    document.getElementById("progressEntries").textContent = String(
      savedAnnotations.length + savedQuotes.length
    );
    document.getElementById("progressQuotes").textContent = String(savedQuotes.length);
    document.getElementById("progressGrade").textContent =
      currentSubmission && currentSubmission.final_grade != null
        ? `${currentSubmission.final_grade}/10`
        : "—";

    const badge = document.getElementById("stepBadge");
    if (status === "completed") {
      badge.textContent = "Journal Completed";
      badge.className = "status-badge completed";
    } else if (status === "dialogue" || status === "reading_check") {
      badge.textContent = "Step 2: Respond & Annotate";
      badge.className = "status-badge dialogue";
    } else if (chosenPath) {
      badge.textContent = "Step 1: Respond to Questions";
      badge.className = "status-badge started";
    } else {
      badge.textContent = "Step 0: Choose Path";
      badge.className = "status-badge started";
    }

    const openBtn = document.getElementById("openReviewBtn");
    const isNewPath = chosenPath === "voice_2" || chosenPath === "mix_1_3" || chosenPath === "mcq_6";
    const canSubmit = isNewPath
      ? (totalQ > 0 ? answeredQ >= totalQ : true) || status === "completed"
      : status === "completed" && !!chosenPath;
    openBtn.disabled = !canSubmit;
    const hint = document.getElementById("submitHint");
    if (hint) {
      hint.classList.toggle("hidden", canSubmit);
    }
  }

  function renderDisputeStatus() {
    const box = document.getElementById("disputeStatusBox");
    if (!currentSubmission || !currentSubmission.dispute_message) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = "";
    box.appendChild(
      el("div", {}, [
        el("strong", { text: currentSubmission.dispute_resolved ? "Dispute Resolved" : "Dispute Pending" }),
        el("p", { style: "margin-top:4px;", text: `You wrote: ${currentSubmission.dispute_message}` }),
      ])
    );
    if (currentSubmission.dispute_teacher_response) {
      box.appendChild(
        el("p", {
          class: "teacher-reply-note",
          text: `Teacher reply: ${currentSubmission.dispute_teacher_response}`,
        })
      );
    }
  }

  // --- Assignment Shelf ---
  async function showAssignmentShelf() {
    hideBanner(statusBanner);
    document.getElementById("assignmentShelf").classList.remove("hidden");
    document.getElementById("journalWorkspace").classList.add("hidden");
    document.getElementById("backToShelfBtn").classList.add("hidden");
    document.getElementById("downloadPdfBtn").classList.add("hidden");
    document.getElementById("mobileTabs").classList.add("hidden");

    const grid = document.getElementById("assignmentsGrid");
    grid.innerHTML = "";

    try {
      const assignments = await studentFetch("/api/student/assignments");
      const list = Array.isArray(assignments) ? assignments : [];

      if (list.length === 0) {
        grid.appendChild(
          el("div", {
            class: "empty-state",
            text: "No active assignments in your class yet. Check back soon!",
          })
        );
        return;
      }

      list.forEach((a) => {
        const status = a.submission_status || "not_started";
        const label = a.submission_status ? statusLabel(a.submission_status) : "Not Started";
        const gradeText = a.final_grade != null ? `Grade: ${a.final_grade}/10` : "Ready to begin";

        const openBtn = el("button", {
          type: "button",
          class: "btn-small primary",
          text: status === "completed" ? "Review Journal" : a.submission_status ? "Continue" : "Open Passage",
          onClick: () => {
            window.location.href = `student.html?id=${encodeURIComponent(a.id)}`;
          },
        });

        grid.appendChild(
          el("article", { class: "assignment-card" }, [
            el("div", { style: "display:flex; justify-content:space-between; align-items:flex-start; gap:8px;" }, [
              el("h3", { text: a.title }),
              el("span", { class: `status-badge ${status === "completed" ? "completed" : "started"}`, text: label }),
            ]),
            el("p", {
              class: "assignment-card-meta",
              text: `${a.text_title || "Passage"}${a.text_author ? ` by ${a.text_author}` : ""}`,
            }),
            el("p", { class: "assignment-card-meta" }, [
              "Unit: ",
              el("code", { text: a.unit_id || "—" }),
            ]),
            el("div", { class: "assignment-card-footer" }, [
              el("span", { class: "small", style: "margin:0; font-weight:600;", text: gradeText }),
              openBtn,
            ]),
          ])
        );
      });
    } catch (err) {
      grid.appendChild(el("div", { class: "status error", text: err.message || "Could not load assignments." }));
    }
  }

  // eslint-disable-next-line no-unused-vars
  function statusLabel(status) {
    const map = {
      started: "Reading Check",
      reading_check: "Reading Check Done",
      dialogue: "Socratic Dialogue",
      completed: "Completed",
    };
    return map[status] || status || "Not started";
  }

  document.getElementById("backToShelfBtn").addEventListener("click", () => {
    window.location.href = "student.html";
  });

  // --- Safe text excerpt renderer (NO innerHTML) ---
  function renderExcerpt(text, highlightPhrase) {
    const excerptEl = document.getElementById("textExcerpt");
    excerptEl.innerHTML = "";
    const content = String(text || "");
    if (!content.trim()) {
      excerptEl.appendChild(el("p", { class: "empty", text: "No passage text provided." }));
      return;
    }

    const needle = highlightPhrase && highlightPhrase.length > 0 ? highlightPhrase : "";
    let highlightedOnce = false;

    content.split("\n").forEach((line, idx) => {
      const contentSpan = el("span", { class: "line-content" });
      if (needle && !highlightedOnce) {
        const pos = line.indexOf(needle);
        if (pos >= 0) {
          highlightedOnce = true;
          contentSpan.appendChild(document.createTextNode(line.slice(0, pos)));
          contentSpan.appendChild(el("mark", { class: "highlighted", text: line.slice(pos, pos + needle.length) }));
          contentSpan.appendChild(document.createTextNode(line.slice(pos + needle.length)));
        } else {
          contentSpan.textContent = line;
        }
      } else {
        contentSpan.textContent = line;
      }

      excerptEl.appendChild(
        el("div", { class: "text-line", dataset: { line: idx + 1 } }, [
          el("span", { class: "line-number", text: String(idx + 1).padStart(2, "0") }),
          contentSpan,
        ])
      );
    });
  }

  // --- Highlight capture (bound once) ---
  let mouseupBound = false;
  function bindTextHighlighting() {
    if (mouseupBound) return;
    mouseupBound = true;
    const excerptEl = document.getElementById("textExcerpt");
    excerptEl.addEventListener("mouseup", () => {
      const selObj = window.getSelection();
      if (!selObj) return;
      const sel = selObj.toString().trim();
      if (!sel || sel.length > 600) return;
      selectedQuote = sel;
      document.getElementById("quoteText") &&
        (document.getElementById("quoteText").value = sel);
      renderExcerpt(currentTextContent, sel);
      updateCiteBar(sel);
      autoSave();
    });
  }

  function updateCiteBar(phrase) {
    const bar = document.getElementById("citeBar");
    const status = document.getElementById("citeStatus");
    if (!bar || !status) return;
    const inText = currentTextContent && currentTextContent.includes(phrase);
    bar.classList.remove("hidden");
    status.textContent = inText ? "✓ In text" : "Not in text";
    status.className = `cite-badge ${inText ? "" : "cite-notintext"}`;
  }

  function clearCite() {
    selectedQuote = "";
    selectedQuotePage = "";
    document.getElementById("quotePage").value = "";
    document.getElementById("citeBar").classList.add("hidden");
    renderExcerpt(currentTextContent, "");
    autoSave();
  }

  // --- Load active assignment ---
  async function loadAssignment(assignmentId) {
    hideBanner(statusBanner);
    document.getElementById("assignmentShelf").classList.add("hidden");
    document.getElementById("journalWorkspace").classList.remove("hidden");
    document.getElementById("backToShelfBtn").classList.remove("hidden");
    document.getElementById("downloadPdfBtn").classList.remove("hidden");
    document.getElementById("mobileTabs").classList.remove("hidden");

    try {
      const data = await studentFetch(
        `/api/student/assignments/${encodeURIComponent(assignmentId)}`
      );

      currentAssignment = data.assignment;
      currentSubmission = data.submission || null;
      chosenPath = data.chosen_path || null;
      if (data.assigned_questions && typeof data.assigned_questions === "object") {
        assignedSubset = {
          open: Array.isArray(data.assigned_questions.open) ? data.assigned_questions.open : [],
          mcqs: Array.isArray(data.assigned_questions.mcqs) ? data.assigned_questions.mcqs : [],
        };
      } else if (Array.isArray(data.assigned_subset)) {
        assignedSubset = {
          open: data.assigned_subset.filter((q) => q && !Array.isArray(q.options)),
          mcqs: data.assigned_subset.filter((q) => q && Array.isArray(q.options)),
        };
      } else {
        assignedSubset = { open: [], mcqs: [] };
      }

      // Strip any residual answer-key fields client-side (defense in depth).
      assignedSubset.mcqs = (assignedSubset.mcqs || []).map((m) => {
        const clean = Object.assign({}, m);
        delete clean.correct_index;
        delete clean.correct_display_index;
        return clean;
      });

      // Ensure a submission exists.
      if (!currentSubmission || currentSubmission.id === null || currentSubmission.id === undefined) {
        const started = await studentFetch(
          `/api/student/assignments/${encodeURIComponent(assignmentId)}/start`,
          { method: "POST" }
        );
        currentSubmission = Object.assign({}, currentSubmission, {
          id: started.submission_id || started.id,
          status: started.status || "started",
        });
      }

      currentTextContent = currentAssignment.text_content || "";
      document.getElementById("panelTitle").textContent = currentAssignment.title || "Reading";
      const metaParts = [];
      if (currentAssignment.text_title) metaParts.push(currentAssignment.text_title);
      if (currentAssignment.text_author) metaParts.push(`by ${currentAssignment.text_author}`);
      document.getElementById("readingMeta").textContent = metaParts.join(" ");

      renderExcerpt(currentTextContent, "");
      bindTextHighlighting();

      dialogueTurns = safeParseArray(currentSubmission.dialogue_turns);
      savedAnnotations = safeParseArray(currentSubmission.annotations);
      savedQuotes = safeParseArray(currentSubmission.quotes);
      dialogueTurnCount = dialogueTurns.filter((t) => t && t.speaker === "student").length;

      // Restore local draft if present (answer data only; path/subset are server-truth).
      const draft = await restoreDraft();
      if (draft) {
        mcqAnswers = draft.mcqAnswers || {};
        openResponses = draft.openResponses || {};
        selectedQuote = draft.selectedQuote || "";
        selectedQuotePage = draft.selectedQuotePage || "";
        if (draft.annotationText) document.getElementById("annotationText").value = draft.annotationText;
        if (draft.quotePage) document.getElementById("quotePage").value = draft.quotePage;
        currentTranscript = draft.transcript || "";
        if (draft.transcript) {
          const ta = document.getElementById("dictationTranscript");
          if (ta) ta.value = draft.transcript;
        }
      }

      renderJournalEntries();
      renderDisputeStatus();
      updateProgress();

      if (chosenPath) {
        renderWorkspace();
      } else {
        renderPathPicker();
      }
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        showBanner(statusBanner, err.message, "error");
        document.getElementById("journalWorkspace").classList.add("hidden");
        document.getElementById("assignmentShelf").classList.remove("hidden");
        await showAssignmentShelf();
      } else {
        showBanner(statusBanner, err.message || "Error loading assignment.", "error");
      }
    }
  }

  function applyWorkflowVisibility() {
    const respondSection = document.getElementById("respondSection");
    const annotationSection = document.getElementById("annotationSection");
    if (chosenPath) {
      respondSection.classList.remove("hidden");
    }
    annotationSection.classList.remove("hidden");
  }

  // --- Step 0: Path Picker ---
  function renderPathPicker() {
    const overlay = document.getElementById("pathPickerOverlay");
    const grid = document.getElementById("pathPickerGrid");
    const note = document.getElementById("pathPickerNote");
    overlay.classList.remove("hidden");
    grid.innerHTML = "";

    const paths = [
      {
        id: "voice_2",
        title: "Talk It Out",
        subtitle: "2 Open-Ended",
        desc: "Speak or write 2 open-ended responses with passage quotes.",
        accent: "forest",
        marker: "🎙",
      },
      {
        id: "mix_1_3",
        title: "Mix",
        subtitle: "1 Open + 3 MCQs",
        desc: "1 open-ended response plus 3 quick text-level MCQs.",
        accent: "burgundy",
        marker: "⚖",
      },
      {
        id: "mcq_6",
        title: "Quick Check",
        subtitle: "6 MCQs",
        desc: "6 simple text-level MCQs plus 1 cited quote from the text.",
        accent: "gold",
        marker: "⚡",
      },
    ];

    paths.forEach((p) => {
      const card = el("article", {
        class: `path-card path-${p.id}`,
        role: "radio",
        "aria-checked": "false",
        dataset: { pathId: p.id },
        tabIndex: 0,
        onClick: () => choosePath(p.id),
        onKeypress: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            choosePath(p.id);
          }
        },
      }, [
        el("div", { class: "path-marker", text: p.marker }),
        el("div", { class: "path-body" }, [
          el("h3", { class: "path-title", text: p.title }),
          el("span", { class: "path-subtitle", text: p.subtitle }),
          el("p", { class: "path-desc", text: p.desc }),
        ]),
      ]);
      grid.appendChild(card);
    });

    note.textContent = "All 3 paths are worth 10 pts (3 MCQs = 1 open-ended). Once chosen, your path is locked.";
    document.getElementById("stepBadge").textContent = "Step 0: Choose Path";
    document.getElementById("respondSection").classList.add("hidden");
    document.getElementById("annotationSection").classList.add("hidden");
    document.getElementById("openReviewBtn").disabled = true;
  }

  async function choosePath(pathId) {
    if (chosenPath) return; // already locked
    const btnOverlay = document.getElementById("pathPickerOverlay");
    try {
      const formData = new FormData();
      formData.append("path", pathId);
      const data = await studentFetch(
        `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/choose-path`,
        { method: "POST", body: formData }
      );
      chosenPath = data.chosen_path || pathId;
      assignedSubset = data.questions || { open: [], mcqs: [] };
      // Defense in depth: never let answer-key fields reach the UI.
      assignedSubset.mcqs = (assignedSubset.mcqs || []).map((m) => {
        const clean = Object.assign({}, m);
        delete clean.correct_index;
        delete clean.correct_display_index;
        return clean;
      });
      btnOverlay.classList.add("hidden");
      applyWorkflowVisibility();
      renderWorkspace();
      const pathNames = { voice_2: "Talk It Out", mix_1_3: "Mix (1 Open + 3 MCQ)", mcq_6: "Quick Check (6 MCQ)", typed: "Just Write" };
      toast(`Path locked: ${pathNames[chosenPath] || chosenPath}.`, "success");
      autoSave();
    } catch (err) {
      if (err.status === 409) {
        toast("Path already locked for this journal.", "error");
        chosenPath = pathId;
        btnOverlay.classList.add("hidden");
        applyWorkflowVisibility();
        renderWorkspace();
      } else {
        toast(err.message || "Could not choose path.", "error");
      }
    }
  }

  // --- Render workspace (questions based on chosen path) ---
  function renderWorkspace() {
    const badgeNames = {
      voice_2: "Step 1: Talk It Out — 2 Open-Ended",
      mix_1_3: "Step 1: Mix — 1 Open + 3 MCQs",
      mcq_6: "Step 1: Quick Check — 6 MCQs",
      typed: "Step 1: Just Write — Reflection + MCQs",
    };
    document.getElementById("stepBadge").textContent = badgeNames[chosenPath] || "Step 1: Respond";
    document.getElementById("stepBadge").className =
      chosenPath === "voice_2" ? "status-badge dialogue" : "status-badge started";

    // Hide legacy blocking Reading Check submit button on the 3 new paths
    const legacyRcBtn = document.getElementById("submitReadingCheck");
    if (legacyRcBtn) {
      legacyRcBtn.classList.toggle("hidden", chosenPath !== "typed");
    }

    // Voice dictation orb (WisprFlow style) becomes available once a path is locked.
    const voiceOrb = document.getElementById("voiceOrb");
    if (voiceOrb) voiceOrb.classList.remove("hidden");

    const container = document.getElementById("questionsContainer");
    container.innerHTML = "";
    const progress = document.getElementById("respondProgress");
    const totalQ = assignedSubset.open.length + assignedSubset.mcqs.length;
    progress.classList.remove("hidden");
    progress.innerHTML = "";
    progress.appendChild(el("span", { class: "small", text: `Questions: 0/${totalQ}` }));

    // Open-ended questions (both paths)
    assignedSubset.open.forEach((q, i) => {
      const qId = `open_${q.id}`;
      const isAnswered = !!openResponses[q.id];
      const card = el("article", { class: "question-card open-card" }, [
        el("div", { class: "question-head" }, [
          el("span", { class: "question-tag", text: "Open-ended" }),
          el("span", { class: "question-number", text: `${i + 1}/${assignedSubset.open.length}` }),
        ]),
        el("h4", { class: "question-text", text: q.question }),
        // TTS speaker icon (OFF by default)
        el("div", { class: "question-controls" }, [
          el("button", {
            type: "button",
            class: `tts-btn ${ttsEnabled ? "tts-on" : ""}`,
            "aria-label": `Read question aloud`,
            "aria-pressed": ttsEnabled ? "true" : "false",
            title: ttsEnabled ? "Read-aloud on" : "Read-aloud off",
            onClick: (ev) => {
              ev.stopPropagation();
              toggleTtsForQuestion(ev.currentTarget, q.question);
            },
          }, [
            el("span", { class: "tts-icon", text: "\ud83d\udd0a" }),
            el("span", { class: "tts-label", text: ttsEnabled ? "On" : "Off" }),
          ]),
        ]),
        el("div", { class: "answer-area" }, [
          el("textarea", {
            id: qId,
            rows: 3,
            maxlength: 4000,
            placeholder: "Type your response, or dictate with the microphone...",
            value: openResponses[q.id] || "",
            onInput: (e) => {
              openResponses[q.id] = e.target.value.trim();
              updateProgress();
              autoSave();
            },
          }),
          el("div", { class: "textarea-footer" }, [
            el("span", { class: "answer-count", text: isAnswered ? "Saved" : "Not answered" }),
            el("button", {
              type: "button",
              class: "btn btn-secondary btn-sm dictate-btn",
              "aria-label": "Dictate answer",
              title: "Ctrl+Space to dictate",
              onClick: () => startDictation(document.getElementById(qId)),
            }, [
              el("span", { class: "dictate-icon", text: "\ud83d\udcdd" }),
              el("span", { class: "dictate-label", text: "Dictate" }),
            ]),
          ]),
        ]),
      ]);
      container.appendChild(card);
    });

    // MCQ cards (typed path only)
    assignedSubset.mcqs.forEach((mcq, i) => {
      const answered = mcqAnswers[mcq.id] !== undefined;
      const card = el("article", {
        class: `question-card mcq-card ${answered ? "mcq-answered" : ""}`,
        dataset: { mcqId: mcq.id },
      }, [
        el("div", { class: "question-head" }, [
          el("span", { class: "question-tag", text: "Multiple choice" }),
          el("span", { class: "question-number", text: `${assignedSubset.open.length + i + 1}/${totalQ}` }),
        ]),
        el("h4", { class: "question-text", text: mcq.question }),
        // TTS speaker icon
        el("div", { class: "question-controls" }, [
          el("button", {
            type: "button",
            class: `tts-btn ${ttsEnabled ? "tts-on" : ""}`,
            "aria-label": `Read question aloud`,
            "aria-pressed": ttsEnabled ? "true" : "false",
            onClick: (ev) => {
              ev.stopPropagation();
              toggleTtsForQuestion(ev.currentTarget, mcq.question);
            },
          }, [
            el("span", { class: "tts-icon", text: "\ud83d\udd0a" }),
            el("span", { class: "tts-label", text: ttsEnabled ? "On" : "Off" }),
          ]),
        ]),
        el("div", { class: "mcq-options" }, [
          ...mcq.options.map((opt, oi) => {
            const selected = mcqAnswers[mcq.id] === oi;
            return el("button", {
              type: "button",
              class: `mcq-option ${selected ? "mcq-selected" : ""}`,
              "aria-pressed": selected ? "true" : "false",
              role: "radio",
              "data-index": oi,
              onClick: () => selectMcq(mcq.id, oi),
            }, [el("span", { class: "option-letter", text: String.fromCharCode(65 + oi) }), el("span", { class: "option-text", text: opt })]);
          }),
        ]),
        el("div", { class: "mcq-footer", text: answered ? "Answer saved" : "Select an answer" }),
      ]);
      container.appendChild(card);
    });

    document.getElementById("respondProgress").querySelector("span").textContent = `Questions: ${answeredCount()}/${totalQ}`;
    updateProgress();
  }

  function answeredCount() {
    return Object.keys(openResponses).filter((k) => openResponses[k]).length + Object.keys(mcqAnswers).length;
  }

  function selectMcq(qid, index) {
    mcqAnswers[qid] = index;
    const card = document.querySelector(`.mcq-card[data-mcq-id="${qid}"]`);
    if (card) {
      card.querySelectorAll(".mcq-option").forEach((btn, oi) => {
        btn.classList.toggle("mcq-selected", oi === index);
        btn.setAttribute("aria-pressed", oi === index ? "true" : "false");
      });
      card.classList.add("mcq-answered");
      card.querySelector(".mcq-footer").textContent = "Answer saved";
    }
    updateProgress();
    autoSave();
  }

  // --- Toggle TTS for a question (OFF by default) ---
  function toggleTtsForQuestion(btn, text) {
    if (ttsEnabled) {
      stopTts();
      ttsEnabled = false;
      updateTtsButton(btn, false);
      toast("Read-aloud off", "info");
      return;
    }
    stopTts();
    ttsEnabled = true;
    document.querySelectorAll(".tts-btn").forEach((b) => updateTtsButton(b, false));
    updateTtsButton(btn, true);
    speak(text);
    toast("Read-aloud on — speaking question", "info");
  }

  function updateTtsButton(btn, on) {
    btn.classList.toggle("tts-on", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    const label = btn.querySelector(".tts-label");
    if (label) label.textContent = on ? "On" : "Off";
  }

  function speak(text) {
    if (!window.speechSynthesis) return;
    stopTts();
    ttsUtterance = new SpeechSynthesisUtterance(String(text));
    ttsUtterance.rate = 0.95;
    ttsUtterance.onend = () => { ttsEnabled = false; document.querySelectorAll(".tts-btn").forEach((b) => updateTtsButton(b, false)); };
    ttsUtterance.onerror = () => { ttsEnabled = false; document.querySelectorAll(".tts-btn").forEach((b) => updateTtsButton(b, false)); };
    window.speechSynthesis.speak(ttsUtterance);
  }

  function stopTts() {
    if (window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    ttsUtterance = null;
  }

  // --- Voice dictation (WisprFlow style) ---
  function initDictation() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      document.getElementById("voiceOrb").classList.add("hidden");
      document.querySelectorAll(".dictate-btn").forEach((b) => b.classList.add("hidden"));
      return;
    }
    recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";

    recognition.onstart = () => {
      isDictating = true;
      document.getElementById("voiceOrb").classList.add("listening");
      document.getElementById("voiceOrbLabel").textContent = "Listening…";
      document.getElementById("transcriptPanel").classList.remove("hidden");
    };

    recognition.onresult = (e) => {
      let final = "";
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const transcript = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += transcript;
        else interim += transcript;
      }
      if (final) {
        currentTranscript = (currentTranscript ? currentTranscript + " " : "") + final.trim();
      }
      const display = currentTranscript + (interim ? " " + interim : "");
      const ta = document.getElementById("dictationTranscript");
      if (ta) ta.value = display;
      autoSave();
    };

    recognition.onerror = (e) => {
      console.warn("Dictation error", e.error);
      isDictating = false;
      document.getElementById("voiceOrb").classList.remove("listening");
      document.getElementById("voiceOrbLabel").textContent = "Dictate";
      toast("Voice dictation unavailable — use typing instead.", "info");
    };

    recognition.onend = () => {
      isDictating = false;
      document.getElementById("voiceOrb").classList.remove("listening");
      document.getElementById("voiceOrbLabel").textContent = "Dictate";
    };
  }

  function startDictation(targetElement) {
    if (!recognition) {
      toast("Voice dictation isn't supported in this browser — type your answer instead.", "info");
      return;
    }
    dictationTarget = targetElement;
    if (!isDictating) {
      try {
        recognition.start();
      } catch (_) {
        toast("Could not start the microphone. Type your answer instead.", "error");
      }
    } else {
      recognition.stop();
    }
  }

  // Global Ctrl+Space shortcut to toggle dictation
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.code === "Space") {
      e.preventDefault();
      const active = document.activeElement;
      const isTextarea = active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT");
      if (!isTextarea && recognition) {
        startDictation(document.getElementById("dictationTranscript") || active);
      } else if (recognition && isDictating) {
        recognition.stop();
      }
    }
  });

  // Orb click toggles dictation
  const voiceOrb = document.getElementById("voiceOrb");
  voiceOrb.addEventListener("click", () => {
    if (!recognition) return;
    const ta = document.getElementById("dictationTranscript");
    startDictation(ta || document.activeElement);
  });
  voiceOrb.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      voiceOrb.click();
    }
  });

  document.getElementById("clearTranscriptBtn").addEventListener("click", () => {
    currentTranscript = "";
    document.getElementById("dictationTranscript").value = "";
    autoSave();
  });

  document.getElementById("insertTranscriptBtn").addEventListener("click", () => {
    const ta = dictationTarget || document.getElementById("dictationTranscript");
    if (!ta) return;
    if (ta.tagName === "TEXTAREA" || ta.tagName === "INPUT") {
      ta.value = (ta.value ? ta.value + " " : "") + currentTranscript.trim();
      if (ta.id && ta.id.startsWith("open_")) {
        const qid = ta.id.replace("open_", "");
        openResponses[qid] = ta.value.trim();
      }
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }
    recognition && recognition.stop();
    toast("Transcript inserted into your answer.", "success");
  });

  document.getElementById("appendTranscriptBtn").addEventListener("click", () => {
    document.getElementById("insertTranscriptBtn").click();
  });

  // --- Reading check (legacy text answers) ---
  function renderReadingCheckQuestions(questions) {
    const container = document.getElementById("readingCheckQuestions");
    if (!container) return;
    container.innerHTML = "";
    if (questions.length === 0) {
      container.appendChild(el("p", { class: "small", text: "No reading-check questions configured — proceed to your journal entries." }));
      return;
    }
    questions.forEach((q, i) => {
      const qText = typeof q === "string" ? q : (q && q.question) || `Question ${i + 1}`;
      container.appendChild(
        el("div", { class: "form-group" }, [
          el("label", { for: `rcAnswer_${i}`, text: `Q${i + 1}: ${qText}` }),
          el("textarea", {
            id: `rcAnswer_${i}`,
            rows: 3,
            maxlength: 1500,
            placeholder: "Write a brief answer citing what happens in the passage...",
            onInput: () => autoSave(),
          }),
        ])
      );
    });
  }

  document.getElementById("submitReadingCheck").addEventListener("click", async () => {
    const questions = [
      ...(assignedSubset.open || []).map((q) => ({ id: q.id, question: q.question, kind: "open" })),
      ...(assignedSubset.mcqs || []).map((q) => ({ id: q.id, question: q.question, kind: "mcq" })),
    ];
    const answers = questions.map((q) => {
      if (q.kind === "mcq") {
        const idx = mcqAnswers[q.id];
        return { question: q.question, answer: idx !== undefined ? String.fromCharCode(65 + idx) : "" };
      }
      return { question: q.question, answer: (openResponses[q.id] || "").trim() };
    });

    if (questions.length > 0 && answers.some((a) => !a.answer)) {
      toast("Please answer each question before submitting the reading check.", "error");
      return;
    }

    await saveDraft("reading_check", { answers });

    const btn = document.getElementById("submitReadingCheck");
    setButtonBusy(btn, true, "Evaluating...");

    try {
      const formData = new FormData();
      formData.append("answers", JSON.stringify(answers));
      const data = await studentFetch(
        `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/reading-check`,
        { method: "POST", body: formData }
      );
      currentSubmission.ai_confidence_score = data.confidence_score;
      currentSubmission.status = data.status || "dialogue";
      const fb = document.getElementById("readingCheckFeedback");
      const weakPoints = safeParseArray(data.weak_points);
      if (weakPoints.length > 0) {
        fb.className = "weak-points-box";
        fb.innerHTML = "";
        fb.appendChild(el("strong", { text: "Keep an eye on these details as you discuss:" }));
        const ul = el("ul");
        weakPoints.forEach((wp) => ul.appendChild(el("li", { text: String(wp) })));
        fb.appendChild(ul);
      }
      updateProgress();
      applyWorkflowVisibility();
      // Reveal dialogue follow-ups so the student can reach 4 turns (DEJ "completed").
      const followup = document.getElementById("dialogueFollowup");
      const submitRc = document.getElementById("submitReadingCheck");
      if (followup) followup.classList.remove("hidden");
      if (submitRc) submitRc.classList.add("hidden");
      renderDialogueFollowup();
      toast(`Reading check complete! AI confidence: ${data.confidence_score ?? "—"}/10`, "success");
    } catch (err) {
      toast(err.message || "Failed to submit reading check.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Socratic Dialogue (for open-ended responses) ---
  function renderDialogue() {
    const container = document.getElementById("dialogueContainer");
    const promptBox = document.getElementById("aiQuestionDisplay");
    const input = document.getElementById("studentDialogueResponse");
    const btn = document.getElementById("sendDialogueTurn");
    if (!container) return;
    container.innerHTML = "";
    promptBox.innerHTML = "";

    dialogueTurns.forEach((turn) => {
      if (!turn) return;
      const isAi = turn.speaker === "ai";
      const bodyText = turn.question || turn.response || turn.text || "";
      container.appendChild(
        el("div", { class: `dialogue-turn ${isAi ? "ai" : "student"}` }, [
          el("div", { class: "speaker", text: isAi ? "Socratic Companion" : "You" }),
          el("div", { text: bodyText }),
        ])
      );
    });

    dialogueTurnCount = dialogueTurns.filter((t) => t && t.speaker === "student").length;
    const progressEl = document.getElementById("progressDialogue");
    if (progressEl) progressEl.textContent = `${dialogueTurnCount}/4`;

    const isCompleted = currentSubmission.status === "completed" || dialogueTurnCount >= 4;
    if (input) {
      input.disabled = isCompleted;
    }
    if (btn) {
      btn.disabled = isCompleted;
      btn.textContent = isCompleted ? "Dialogue Complete" : "Send Response";
    }
    if (isCompleted) {
      promptBox.appendChild(
        el("div", { class: "ai-question-box" }, [
          el("div", { class: "speaker", text: "Dialogue Complete" }),
          el("div", { text: "All turns complete! Keep annotating below, then submit your DEJ journal." }),
        ])
      );
    } else {
      const lastTurn = dialogueTurns[dialogueTurns.length - 1];
      const nextPrompt = lastTurn && lastTurn.speaker === "ai" && (lastTurn.question || lastTurn.response)
        ? (lastTurn.question || lastTurn.response)
        : getOpeningPrompt();
      if (!(lastTurn && lastTurn.speaker === "ai")) {
        promptBox.appendChild(
          el("div", { class: "ai-question-box" }, [
            el("div", { class: "speaker", text: "Socratic Companion" }),
            el("div", { text: nextPrompt }),
          ])
        );
      }
    }
  }

  function getOpeningPrompt() {
    const qs = safeParseArray(currentAssignment && currentAssignment.socratic_questions);
    if (qs.length === 0) {
      return "What passage detail stands out to you most, and what does it reveal about the author's tone or theme?";
    }
    const first = qs[0];
    return typeof first === "string" ? first : (first && first.question) || "What stands out to you most in this passage?";
  }

  function renderDialogueFollowup() {
    const promptBox = document.getElementById("aiQuestionDisplay");
    const input = document.getElementById("studentDialogueResponse");
    const btn = document.getElementById("sendDialogueTurn");
    const progress = document.getElementById("dialogueProgress");
    if (!promptBox) return;
    promptBox.innerHTML = "";
    dialogueTurnCount = dialogueTurns.filter((t) => t && t.speaker === "student").length;
    if (progress) progress.textContent = `Turn ${dialogueTurnCount}/4`;
    const isCompleted = currentSubmission.status === "completed" || dialogueTurnCount >= 4;
    if (input) input.disabled = isCompleted;
    if (btn) { btn.disabled = isCompleted; btn.textContent = isCompleted ? "Dialogue Complete" : "Send Response"; }
    if (isCompleted) {
      promptBox.appendChild(
        el("div", { class: "ai-question-box" }, [
          el("div", { class: "speaker", text: "Dialogue Complete" }),
          el("div", { text: "All turns complete! Your DEJ is ready to submit." }),
        ])
      );
      return;
    }
    const lastTurn = dialogueTurns[dialogueTurns.length - 1];
    const nextPrompt = lastTurn && lastTurn.speaker === "ai" && (lastTurn.question || lastTurn.response)
      ? (lastTurn.question || lastTurn.response)
      : getOpeningPrompt();
    if (!(lastTurn && lastTurn.speaker === "ai")) {
      promptBox.appendChild(
        el("div", { class: "ai-question-box" }, [
          el("div", { class: "speaker", text: "Socratic Companion" }),
          el("div", { text: nextPrompt }),
        ])
      );
    }
  }

  document.getElementById("sendDialogueTurn").addEventListener("click", async () => {
    const input = document.getElementById("studentDialogueResponse");
    const response = input.value.trim();
    if (!response) {
      toast("Type your response before sending.", "error");
      input.focus();
      return;
    }
    const btn = document.getElementById("sendDialogueTurn");
    setButtonBusy(btn, true, "Thinking...");
    try {
      const formData = new FormData();
      formData.append("turn", JSON.stringify({ response }));
      const data = await studentFetch(
        `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/dialogue`,
        { method: "POST", body: formData }
      );
      dialogueTurns.push({ speaker: "student", response, timestamp: Date.now() });
      if (data.ai_reply) {
        dialogueTurns.push({ speaker: "ai", question: data.ai_reply, timestamp: Date.now() });
      }
      currentSubmission.status = data.status || currentSubmission.status;
      if (data.final_grade != null) {
        currentSubmission.final_grade = data.final_grade;
      }
      dialogueTurnCount = typeof data.turn_count === "number"
        ? data.turn_count
        : dialogueTurns.filter((t) => t.speaker === "student").length;
      input.value = "";
      renderDialogueFollowup();
      updateProgress();
      autoSave();
      if (currentSubmission.status === "completed") {
        toast(`Journal complete! Ready to submit your DEJ.`, "success");
      }
    } catch (err) {
      toast(err.message || "Could not send dialogue turn.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Annotation + Quote (highlight-to-cite) ---
  document.getElementById("saveAnnotation").addEventListener("click", async () => {
    const annotationText = document.getElementById("annotationText").value.trim();
    const pageNum = document.getElementById("quotePage").value.trim();
    const quote = selectedQuote || "";

    if (!annotationText && !quote) {
      toast("Please write an analysis or highlight a quote first.", "error");
      return;
    }

    const btn = document.getElementById("saveAnnotation");
    setButtonBusy(btn, true, "Saving...");
    try {
      if (annotationText || quote) {
        const entry = {
          type: "annotation",
          annotation: annotationText,
          quote: quote,
          page: pageNum || selectedQuotePage,
          timestamp: Date.now(),
        };
        const formData = new FormData();
        formData.append("annotation", JSON.stringify(entry));
        await studentFetch(
          `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/annotation`,
          { method: "POST", body: formData }
        );
        savedAnnotations.push(entry);
      }
      if (quote) {
        const quoteEntry = {
          type: "quote",
          quote: quote,
          page: pageNum || selectedQuotePage,
          author: (currentAssignment && currentAssignment.text_author) || "",
          timestamp: Date.now(),
        };
        const qForm = new FormData();
        qForm.append("quote", JSON.stringify(quoteEntry));
        await studentFetch(
          `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/quote`,
          { method: "POST", body: qForm }
        );
        savedQuotes.push(quoteEntry);
      }
      document.getElementById("annotationText").value = "";
      document.getElementById("quotePage").value = "";
      selectedQuote = "";
      selectedQuotePage = "";
      renderExcerpt(currentTextContent, "");
      document.getElementById("citeBar").classList.add("hidden");
      renderJournalEntries();
      updateProgress();
      toast("Saved to your double-entry journal!", "success");
    } catch (err) {
      toast(err.message || "Could not save entry.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  document.getElementById("clearQuoteBtn").addEventListener("click", clearCite);
  document.getElementById("useQuoteBtn").addEventListener("click", () => {
    // Move highlighted quote into annotation field & page slot.
    const qInput = document.getElementById("quoteText");
    if (qInput) qInput.value = selectedQuote;
    const pageInput = document.getElementById("quotePage");
    if (selectedQuotePage) pageInput.value = selectedQuotePage;
    document.getElementById("annotationText").focus();
    toast("Quote ready in your journal entry.", "info");
  });

  document.getElementById("quotePage").addEventListener("input", (e) => {
    selectedQuotePage = e.target.value.trim();
    const badge = document.getElementById("citeStatus");
    if (selectedQuotePage && badge) {
      badge.textContent = "📖 Book p. " + selectedQuotePage;
    }
    autoSave();
  });

  function renderJournalEntries() {
    const container = document.getElementById("journalEntries");
    container.innerHTML = "";

    const combined = [
      ...savedAnnotations.map((a) => Object.assign({}, a, { type: "annotation" })),
      ...savedQuotes.map((q) => Object.assign({}, q, { type: "quote" })),
    ].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    if (combined.length === 0) {
      container.appendChild(el("div", { class: "empty-state", text: "No entries saved yet — capture a quote or thought above!" }));
      return;
    }

    combined.forEach((entry) => {
      const cardClass = entry.type === "quote" ? "journal-entry entry-quote" : "journal-entry";
      const label = entry.type === "quote" ? "Quote" : "Annotation";
      const children = [el("div", { class: "entry-type", text: label })];
      if (entry.quote) {
        const quoteChildren = [el("strong", { text: "Quote: " }), `“${String(entry.quote)}”`];
        if (entry.page) {
          quoteChildren.push(" ");
          quoteChildren.push(el("span", { class: "page-badge", text: `\u{1F4D6} Book p.${String(entry.page)}` }));
        }
        children.push(el("div", {}, quoteChildren));
      }
      if (entry.page && !entry.quote) {
        children.push(el("div", {}, [el("strong", { text: "Page / Line: " }), String(entry.page)]));
      }
      if (entry.annotation) {
        children.push(el("div", {}, [el("strong", { text: "Thoughts: " }), String(entry.annotation)]));
      }
      container.appendChild(el("div", { class: cardClass }, children));
    });
  }

  // --- Dispute ---
  document.getElementById("submitDispute").addEventListener("click", async () => {
    const input = document.getElementById("disputeMessage");
    const message = input.value.trim();
    if (!message) {
      toast("Please write a short note explaining your dispute.", "error");
      input.focus();
      return;
    }
    const btn = document.getElementById("submitDispute");
    setButtonBusy(btn, true, "Sending...");
    try {
      const formData = new FormData();
      formData.append("message", message);
      await studentFetch(
        `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/dispute`,
        { method: "POST", body: formData }
      );
      currentSubmission.dispute_message = message;
      currentSubmission.dispute_resolved = false;
      input.value = "";
      renderDisputeStatus();
      toast("Dispute sent to your teacher.", "success");
    } catch (err) {
      toast(err.message || "Could not submit dispute.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Review & Submit DEJ Modal ---
  const reviewModal = document.getElementById("reviewModal");
  const reviewBody = document.getElementById("reviewBody");
  const reviewStatus = document.getElementById("reviewStatus");

  document.getElementById("openReviewBtn").addEventListener("click", () => openReviewModal());
  document.getElementById("closeReviewBtn").addEventListener("click", closeReviewModal);
  document.getElementById("reviewBackdrop").addEventListener("click", closeReviewModal);
  document.getElementById("closeReviewDraftBtn").addEventListener("click", closeReviewModal);

  function openReviewModal() {
    reviewStatus.classList.add("hidden");
    reviewStatus.innerHTML = "";
    reviewBody.innerHTML = "";

    // Typo-fix: show current open responses / MCQ answers as editable
    const fixes = el("div", { class: "review-section" }, [
      el("h3", { text: "Fix Typos & Review Answers" }),
      el("p", { class: "small", text: "Polish your open-ended responses before submitting." }),
    ]);
    reviewBody.appendChild(fixes);

    assignedSubset.open.forEach((q) => {
      const val = openResponses[q.id] || "";
      const box = el("div", { class: "review-answer" }, [
        el("label", { class: "review-label", text: q.question }),
        el("textarea", {
          rows: 3,
          class: "review-fix-text",
          "data-qid": q.id,
          value: val,
          onInput: (e) => { openResponses[q.id] = e.target.value.trim(); autoSave(); },
        }),
      ]);
      reviewBody.appendChild(box);
    });

    assignedSubset.mcqs.forEach((mcq) => {
      const sel = mcqAnswers[mcq.id] !== undefined ? mcqAnswers[mcq.id] : null;
      const opts = mcq.options.map((opt, oi) => el("label", { class: "mcq-review-opt" }, [
        el("input", {
          type: "radio",
          name: `mcq_review_${mcq.id}`,
          value: oi,
          checked: sel === oi,
          onChange: (e) => { mcqAnswers[mcq.id] = parseInt(e.target.value, 10); autoSave(); },
        }),
        ` ${opt}`,
      ]));
      reviewBody.appendChild(el("div", { class: "review-answer" }, [
        el("label", { class: "review-label", text: mcq.question }),
        el("div", { class: "mcq-review-options" }, opts),
      ]));
    });

    // Add a quote
    const quoteSection = el("div", { class: "review-section" }, [
      el("h3", { text: "Add a Quote (optional)" }),
      el("label", { for: "reviewQuote", text: "Quote" }),
      el("textarea", { id: "reviewQuote", rows: 2, placeholder: "Paste or type a quote from the passage" }),
      el("label", { for: "reviewQuotePage", style: "display:block; margin-top:6px;", text: "Book page" }),
      el("input", { id: "reviewQuotePage", type: "text", maxlength: 30, placeholder: "p. 42" }),
    ]);
    reviewBody.appendChild(quoteSection);

    // Pre-fill with selected quote
    document.getElementById("reviewQuote").value = selectedQuote;
    document.getElementById("reviewQuotePage").value = selectedQuotePage;

    // Optional seminar question / themes
    const seminarSection = el("div", { class: "review-section" }, [
      el("h3", { text: "Seminar Question & Themes (optional)" }),
      el("label", { for: "reviewSeminar", text: "Seminar question" }),
      el("textarea", { id: "reviewSeminar", rows: 2, placeholder: "What question would you bring to seminar?" }),
      el("label", { for: "reviewThemes", style: "display:block; margin-top:6px;", text: "Themes" }),
      el("input", { id: "reviewThemes", type: "text", placeholder: "e.g. identity, memory, power" }),
    ]);
    reviewBody.appendChild(seminarSection);

    reviewModal.classList.remove("hidden");
    document.getElementById("reviewModal").setAttribute("aria-hidden", "false");
    document.getElementById("submitDejBtn").disabled = false;
  }

  function closeReviewModal() {
    reviewModal.classList.add("hidden");
    document.getElementById("reviewModal").setAttribute("aria-hidden", "true");
  }

  document.getElementById("submitDejBtn").addEventListener("click", async () => {
    const seminarInput = document.getElementById("reviewSeminar");
    const themesInput = document.getElementById("reviewThemes");
    const quoteInput = document.getElementById("reviewQuote");
    const quotePageInput = document.getElementById("reviewQuotePage");
    const seminarQuestion = seminarInput ? seminarInput.value.trim() : "";
    const themesVal = themesInput ? themesInput.value.trim() : "";
    const quoteVal = quoteInput ? quoteInput.value.trim() : "";
    const quotePageVal = quotePageInput ? quotePageInput.value.trim() : "";

    const btn = document.getElementById("submitDejBtn");
    setButtonBusy(btn, true, "Submitting to teacher...");
    reviewStatus.classList.add("hidden");
    reviewStatus.innerHTML = "";

    try {
      const formData = new FormData();
      if (seminarQuestion) formData.append("seminar_question", seminarQuestion);
      if (themesVal) formData.append("themes", themesVal);
      if (quoteVal) formData.append("quote", quoteVal);
      if (quotePageVal) formData.append("page", quotePageVal);
      if (Object.keys(openResponses).length > 0) {
        formData.append("open_responses", JSON.stringify(openResponses));
      }
      const mcqList = (assignedSubset.mcqs || [])
        .filter((m) => mcqAnswers[m.id] !== undefined)
        .map((m) => ({ id: m.id, answer_index: mcqAnswers[m.id] }));
      if (mcqList.length > 0) {
        formData.append("mcq_answers", JSON.stringify(mcqList));
      }

      const data = await studentFetch(
        `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/submit`,
        { method: "POST", body: formData }
      );

      if (quoteVal && !savedQuotes.some((q) => q && q.quote === quoteVal)) {
        savedQuotes.push({
          type: "quote",
          quote: quoteVal,
          page: quotePageVal,
          timestamp: Date.now(),
        });
      }
      currentSubmission.final_grade = data.final_grade;
      currentSubmission.status = "completed";
      quizTaken = data.quiz_taken || (data.mcq_total != null && data.mcq_total > 0);
      quizResult = data;

      closeReviewModal();
      showSubmitResult(data);
      renderJournalEntries();
      updateProgress();
      toast(`DEJ submitted! Final grade: ${data.final_grade}/10`, "success");
      autoSave();
    } catch (err) {
      reviewStatus.classList.remove("hidden");
      reviewStatus.innerHTML = "";
      reviewStatus.appendChild(el("div", { class: "status error", text: err.message || "Could not submit DEJ." }));
      setButtonBusy(btn, false);
    }
  });

  // --- Quiz (typed path, after submit) ---
  document.getElementById("takeQuizBtn").addEventListener("click", () => openQuizPanel());
  document.getElementById("skipQuizBtn").addEventListener("click", () => {
    document.getElementById("quizPanel").classList.add("hidden");
  });

  function openQuizPanel() {
    const panel = document.getElementById("quizPanel");
    const qContainer = document.getElementById("quizQuestions");
    const progress = document.getElementById("quizProgress");
    panel.classList.remove("hidden");
    qContainer.innerHTML = "";
    document.getElementById("quizResult").classList.add("hidden");
    document.getElementById("submitQuizBtn").disabled = true;

    const mcqs = assignedSubset.mcqs || [];
    progress.innerHTML = "";
    progress.appendChild(el("span", { class: "small", text: `Quiz: 0/${mcqs.length}` }));

    mcqs.forEach((mcq) => {
      const answered = mcqAnswers[mcq.id] !== undefined;
      const card = el("article", { class: "question-card mcq-card quiz-card-item", dataset: { mcqId: mcq.id } }, [
        el("h4", { class: "question-text", text: mcq.question }),
        el("div", { class: "mcq-options" }, [
          ...mcq.options.map((opt, oi) => el("button", {
            type: "button",
            class: `mcq-option ${mcqAnswers[mcq.id] === oi ? "mcq-selected" : ""}`,
            "aria-pressed": mcqAnswers[mcq.id] === oi,
            "data-index": oi,
            onClick: () => selectQuizMcq(mcq.id, oi),
          }, [el("span", { class: "option-letter", text: String.fromCharCode(65 + oi) }), el("span", { class: "option-text", text: opt })])),
        ]),
        el("div", { class: "mcq-footer", text: answered ? "Answer saved" : "Select an answer" }),
      ]);
      qContainer.appendChild(card);
    });
    document.getElementById("quizProgress").querySelector("span").textContent = `Quiz: ${quizAnsweredCount()}/${mcqs.length}`;
  }

  function quizAnsweredCount() {
    return Object.keys(mcqAnswers).length;
  }

  function selectQuizMcq(qid, index) {
    mcqAnswers[qid] = index;
    document.querySelectorAll(`.mcq-card[data-mcq-id="${qid}"]`).forEach((card) => {
      card.querySelectorAll(".mcq-option").forEach((btn, oi) => {
        btn.classList.toggle("mcq-selected", oi === index);
        btn.setAttribute("aria-pressed", oi === index ? "true" : "false");
      });
      card.classList.add("mcq-answered");
      card.querySelector(".mcq-footer").textContent = "Answer saved";
    });
    const allAnswered = (assignedSubset.mcqs || []).every((m) => mcqAnswers[m.id] !== undefined);
    document.getElementById("submitQuizBtn").disabled = !allAnswered;
    document.getElementById("quizProgress").querySelector("span").textContent = `Quiz: ${quizAnsweredCount()}/${(assignedSubset.mcqs || []).length}`;
    autoSave();
  }

  document.getElementById("submitQuizBtn").addEventListener("click", async () => {
    const answers = (assignedSubset.mcqs || []).map((m) => ({
      id: m.id,
      answer_index: mcqAnswers[m.id],
    }));
    const btn = document.getElementById("submitQuizBtn");
    setButtonBusy(btn, true, "Grading...");
    try {
      const formData = new FormData();
      formData.append("answers", JSON.stringify(answers));
      const data = await studentFetch(
        `/api/student/submissions/${encodeURIComponent(currentSubmission.id)}/quiz`,
        { method: "POST", body: formData }
      );
      quizResult = data;
      currentSubmission.final_grade = data.final_grade;
      document.getElementById("quizPanel").classList.add("hidden");
      document.getElementById("resultQuizPoints").textContent = data.points_awarded;
      document.getElementById("resultGrade").textContent = `${data.final_grade}/10`;
      const qr = document.getElementById("quizResult");
      qr.classList.remove("hidden");
      qr.innerHTML = "";
      qr.appendChild(el("div", { class: data.passed ? "status success" : "status info", text: data.passed ? "Quiz passed — +1 point awarded!" : "Quiz not passed — no points awarded." }));
      updateProgress();
      toast(data.passed ? "Quiz passed! +1 point." : "Quiz complete.", data.passed ? "success" : "info");
    } catch (err) {
      toast(err.message || "Quiz could not be graded.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Show submit result (grade + PDF) ---
  function showSubmitResult(data) {
    const result = document.getElementById("submitResult");
    result.classList.remove("hidden");
    document.getElementById("resultGrade").textContent = `${data.final_grade}/10`;
    document.getElementById("resultDejScore").textContent = (data.dej_score != null ? data.dej_score : "—");
    document.getElementById("resultQuizPoints").textContent = data.quiz_points != null ? data.quiz_points : "—";
    const pathNames = {
      voice_2: "Talk It Out (2 Open)",
      mix_1_3: "Mix (1 Open + 3 MCQ)",
      mcq_6: "Quick Check (6 MCQ)",
      typed: "Just Write (Legacy)",
    };
    document.getElementById("resultPath").textContent = pathNames[chosenPath] || chosenPath || "—";
    const takeQuizBtn = document.getElementById("takeQuizBtn");
    const quizInfo = document.getElementById("resultQuizInfo");
    const quizPanel = document.getElementById("quizPanel");

    // Quiz button only for legacy typed path when quiz not yet taken
    if (chosenPath === "typed" && !quizTaken) {
      takeQuizBtn.hidden = false;
      quizInfo.classList.remove("hidden");
    } else {
      takeQuizBtn.hidden = true;
      quizInfo.classList.add("hidden");
      quizPanel.classList.add("hidden");
    }

    // Bind via onclick so repeated opens never stack duplicate listeners
    const dlBtn = document.getElementById("downloadSubmitPdfBtn");
    if (dlBtn) dlBtn.onclick = () => exportSubmitPdf(data);
    const backBtn = document.getElementById("backToShelfResultBtn");
    if (backBtn) backBtn.onclick = () => { window.location.href = "student.html"; };
  }

  function _drawAlignedTwoColRows(doc, rows, leftX, rightX, colW, startY) {
    let y = startY;
    if (rows.length === 0) {
      doc.text("No quotes or reflections recorded yet.", leftX, y);
      return y + 10;
    }
    rows.forEach((row) => {
      const leftLines = doc.splitTextToSize(row.left || "—", colW);
      const rightLines = doc.splitTextToSize(row.right || "—", colW);
      const maxLines = Math.max(leftLines.length, rightLines.length);
      const rowHeight = maxLines * 5.2 + 7;
      if (y + rowHeight > 278) {
        doc.addPage();
        y = 22;
      }
      doc.text(leftLines, leftX, y);
      doc.text(rightLines, rightX, y);
      doc.setDrawColor(225, 214, 198);
      doc.setLineWidth(0.25);
      doc.line(leftX, y + rowHeight - 3, rightX + colW, y + rowHeight - 3);
      y += rowHeight;
    });
    return y;
  }

  function _buildPairedDejRows() {
    const rows = [];
    const maxLen = Math.max(savedQuotes.length, savedAnnotations.length);
    for (let i = 0; i < maxLen; i++) {
      const q = savedQuotes[i];
      const a = savedAnnotations[i];
      const left = q
        ? `"${String(q.quote || "")}"${q.page ? ` (p. ${q.page})` : ""}`
        : (a && a.quote ? `"${String(a.quote)}"${a.page ? ` (p. ${a.page})` : ""}` : "—");
      const right = a ? String(a.annotation || "") : "—";
      rows.push({ left, right });
    }
    // Include student's own open-ended responses (never AI text)
    Object.keys(openResponses).forEach((qid) => {
      const txt = String(openResponses[qid] || "").trim();
      if (!txt) return;
      const qObj = (assignedSubset.open || []).find((x) => String(x.id) === String(qid));
      rows.push({
        left: qObj ? `Prompt: ${String(qObj.question || "")}` : "Student response",
        right: txt,
      });
    });
    return rows;
  }

  // --- PDF Export (true aligned 2-col DEJ + Seminar Notes, plain text — NO escapeHtml!) ---
  function exportSubmitPdf(data) {
    if (!window.jspdf || !window.jspdf.jsPDF) {
      toast("PDF library is still loading — try again in a second.", "error");
      return;
    }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();

    doc.setFont("times", "bold");
    doc.setFontSize(20);
    doc.text("Double-Entry Journal — Submitted", 20, 22);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.text(`Student ID: ${anonymousId}`, 20, 32);
    doc.text(`Assignment: ${(currentAssignment && currentAssignment.title) || "—"}`, 20, 39);
    doc.text(
      `Text: ${(currentAssignment && currentAssignment.text_title) || "—"}` +
        (currentAssignment && currentAssignment.text_author ? ` by ${currentAssignment.text_author}` : ""),
      20, 46
    );
    const pathNames = { voice_2: "Talk It Out (2 Open)", mix_1_3: "Mix (1 Open + 3 MCQ)", mcq_6: "Quick Check (6 MCQ)", typed: "Just Write" };
    doc.text(`Path: ${pathNames[chosenPath] || chosenPath || "—"}`, 20, 53);
    const mcqNote = data.mcq_total != null ? ` • MCQs: ${data.mcq_correct ?? 0}/${data.mcq_total}` : "";
    doc.text(`Final Grade: ${data.final_grade}/10${mcqNote}`, 20, 60);
    if (data.elapsed_seconds != null) {
      doc.text(`Time on task: ${Math.floor(data.elapsed_seconds / 60)} min ${data.elapsed_seconds % 60} sec`, 20, 67);
    }

    const leftColX = 20;
    const rightColX = 110;
    const colW = 82;
    let y = 80;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Passage Quotes / Prompts", leftColX, y);
    doc.text("Your Own Words", rightColX, y);
    y += 5;
    doc.setDrawColor(122, 31, 50);
    doc.setLineWidth(0.5);
    doc.line(leftColX, y, rightColX - 8, y);
    doc.line(rightColX, y, 192, y);
    y += 9;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    y = _drawAlignedTwoColRows(doc, _buildPairedDejRows(), leftColX, rightColX, colW, y);

    // Seminar Notes section
    y += 12;
    if (y > 248) { doc.addPage(); y = 22; }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Socratic Seminar Notes", leftColX, y);
    y += 6;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    const seminarText = data.seminar_question || (document.getElementById("reviewSeminar") && document.getElementById("reviewSeminar").value.trim()) || "(none added)";
    const themesText = data.themes || (document.getElementById("reviewThemes") && document.getElementById("reviewThemes").value.trim()) || "(none added)";
    const seminarLines = doc.splitTextToSize(`Question to ask: ${seminarText}`, 172);
    doc.text(seminarLines, leftColX, y);
    y += seminarLines.length * 5.2 + 6;
    const themeLines = doc.splitTextToSize(`Themes: ${themesText}`, 172);
    doc.text(themeLines, leftColX, y);

    const safeFile = sanitizeFilename((currentAssignment && currentAssignment.title) || "journal");
    doc.save(`DEJ_Submit_${sanitizeFilename(anonymousId)}_${safeFile}.pdf`);
    toast("Submitted DEJ PDF exported!", "success");
  }

  document.getElementById("downloadPdfBtn").addEventListener("click", () => {
    if (!window.jspdf || !window.jspdf.jsPDF) {
      toast("PDF library is still loading — try again in a second.", "error");
      return;
    }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    doc.setFont("times", "bold");
    doc.setFontSize(20);
    doc.text("Double-Entry Journal", 20, 22);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.text(`Student ID: ${anonymousId}`, 20, 32);
    doc.text(`Assignment: ${(currentAssignment && currentAssignment.title) || "—"}`, 20, 39);
    const leftColX = 20;
    const rightColX = 110;
    let y = 56;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Passage Quotes / Prompts", leftColX, y);
    doc.text("Your Own Words", rightColX, y);
    y += 5;
    doc.setDrawColor(122, 31, 50);
    doc.setLineWidth(0.5);
    doc.line(leftColX, y, rightColX - 8, y);
    doc.line(rightColX, y, 192, y);
    y += 9;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    _drawAlignedTwoColRows(doc, _buildPairedDejRows(), leftColX, rightColX, 82, y);
    const safeFile = sanitizeFilename((currentAssignment && currentAssignment.title) || "journal");
    doc.save(`DEJ_${sanitizeFilename(anonymousId)}_${safeFile}.pdf`);
    toast("PDF journal exported!", "success");
  });

  // --- Initial route ---
  const urlParams = new URLSearchParams(window.location.search);
  const rawId = urlParams.get("id");
  const assignmentId = rawId ? parseInt(rawId, 10) : NaN;
  if (Number.isInteger(assignmentId) && assignmentId > 0) {
    loadAssignment(assignmentId);
  } else {
    showAssignmentShelf();
  }

  // Initialize voice dictation (SpeechRecognition) after page loads.
  initDictation();

})();
