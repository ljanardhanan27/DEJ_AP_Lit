/* Student Reading Room logic — Bearer student_token JWT, XSS-safe DOM builders, zero double-submit bugs. */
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
    statusLabel,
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
  let dialogueTurns = [];
  let savedAnnotations = [];
  let savedQuotes = [];
  let savedVoiceNotes = [];
  let dialogueTurnCount = 0;
  let selectedQuote = "";
  let currentTextContent = "";
  let mouseupBound = false;

  // --- IndexedDB for local voice/draft convenience ---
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

  // --- Progress panel ---
  function updateProgress() {
    const status = currentSubmission ? currentSubmission.status : "started";
    document.getElementById("progressReading").textContent =
      status === "dialogue" || status === "completed" || status === "reading_check" ? "Done" : "Pending";
    document.getElementById("progressDialogue").textContent = `${dialogueTurnCount}/4`;
    document.getElementById("progressAnnotations").textContent = String(savedAnnotations.length);
    document.getElementById("progressQuotes").textContent = String(savedQuotes.length);
    document.getElementById("progressConfidence").textContent =
      currentSubmission && currentSubmission.ai_confidence_score != null
        ? `${currentSubmission.ai_confidence_score}/10`
        : "—";
    document.getElementById("progressGrade").textContent =
      currentSubmission && currentSubmission.final_grade != null
        ? `${currentSubmission.final_grade}/10`
        : "—";

    const badge = document.getElementById("stepBadge");
    badge.className = `status-badge ${status || "started"}`;
    if (status === "completed") {
      badge.textContent = "Journal Completed";
    } else if (status === "dialogue" || status === "reading_check") {
      badge.textContent = "Step 2: Dialogue & Annotations";
    } else {
      badge.textContent = "Step 1: Reading Check";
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

  // --- Assignment Shelf (GET /api/student/assignments) ---
  async function showAssignmentShelf() {
    hideBanner(statusBanner);
    document.getElementById("assignmentShelf").classList.remove("hidden");
    document.getElementById("journalWorkspace").classList.add("hidden");
    document.getElementById("backToShelfBtn").classList.add("hidden");
    document.getElementById("downloadPdfBtn").classList.add("hidden");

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
        const badgeClass = status === "completed" ? "completed" : status === "dialogue" ? "dialogue" : "started";
        const label = a.submission_status ? statusLabel(a.submission_status) : "Not Started";
        const gradeText = a.final_grade != null ? `Grade: ${a.final_grade}/10` : a.ai_confidence_score != null ? `Check: ${a.ai_confidence_score}/10` : "Ready to begin";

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
              el("span", { class: `status-badge ${badgeClass}`, text: label }),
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

  // --- Highlight capture (bound ONCE, zero recursive listeners, zero innerHTML) ---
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
      document.getElementById("quoteText").value = sel;
      renderExcerpt(currentTextContent, sel);
    });
  }

  // --- Load active assignment ---
  async function loadAssignment(assignmentId) {
    hideBanner(statusBanner);
    document.getElementById("assignmentShelf").classList.add("hidden");
    document.getElementById("journalWorkspace").classList.remove("hidden");
    document.getElementById("backToShelfBtn").classList.remove("hidden");
    document.getElementById("downloadPdfBtn").classList.remove("hidden");

    try {
      const data = await studentFetch(
        `/api/student/assignments/${encodeURIComponent(assignmentId)}`
      );

      currentAssignment = data.assignment;
      currentSubmission = data.submission || null;

      // Ensure a submission exists by calling POST /start if id is null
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

      // Already-parsed arrays from backend (defensively handled via safeParseArray)
      dialogueTurns = safeParseArray(currentSubmission.dialogue_turns);
      savedAnnotations = safeParseArray(currentSubmission.annotations);
      savedQuotes = safeParseArray(currentSubmission.quotes);
      dialogueTurnCount = dialogueTurns.filter((t) => t && t.speaker === "student").length;

      renderJournalEntries();
      renderDisputeStatus();
      updateProgress();
      applyWorkflowVisibility();
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        showBanner(statusBanner, err.message, "error");
        document.getElementById("journalWorkspace").classList.add("hidden");
        document.getElementById("assignmentShelf").classList.remove("hidden");
        await showAssignmentShelf();
        showBanner(statusBanner, err.message, "error");
      } else {
        showBanner(statusBanner, err.message || "Error loading assignment.", "error");
      }
    }
  }

  function applyWorkflowVisibility() {
    const status = currentSubmission ? currentSubmission.status : "started";
    const rcSection = document.getElementById("readingCheckSection");
    const socraticSection = document.getElementById("socraticSection");
    const annotationSection = document.getElementById("annotationSection");

    if (!status || status === "started") {
      rcSection.classList.remove("hidden");
      socraticSection.classList.add("hidden");
      annotationSection.classList.add("hidden");
      renderReadingCheckQuestions(safeParseArray(currentAssignment.reading_check_questions));
    } else {
      // Once reading check is done (dialogue or completed), show BOTH dialogue AND annotations!
      rcSection.classList.add("hidden");
      socraticSection.classList.remove("hidden");
      annotationSection.classList.remove("hidden");
      renderDialogue();
    }
  }

  function renderReadingCheckQuestions(questions) {
    const container = document.getElementById("readingCheckQuestions");
    container.innerHTML = "";
    if (questions.length === 0) {
      container.appendChild(el("p", { class: "small", text: "No reading-check questions configured — click submit to begin dialogue." }));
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
          }),
        ])
      );
    });
  }

  // --- Submit reading check ---
  document.getElementById("submitReadingCheck").addEventListener("click", async () => {
    const questions = safeParseArray(currentAssignment && currentAssignment.reading_check_questions);
    const answers = questions.map((q, i) => {
      const input = document.getElementById(`rcAnswer_${i}`);
      return {
        question: typeof q === "string" ? q : (q && q.question) || "",
        answer: input ? input.value.trim() : "",
      };
    });

    if (questions.length > 0 && answers.some((a) => !a.answer)) {
      toast("Please answer each reading-check question before submitting.", "error");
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
      toast(`Reading check complete! AI confidence: ${data.confidence_score ?? "—"}/10`, "success");
    } catch (err) {
      toast(err.message || "Failed to submit reading check.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  // --- Socratic Dialogue (server owns AI turns & turn counts) ---
  function getOpeningPrompt() {
    const qs = safeParseArray(currentAssignment && currentAssignment.socratic_questions);
    if (qs.length === 0) {
      return "What passage detail stands out to you most, and what does it reveal about the author's tone or theme?";
    }
    const first = qs[0];
    return typeof first === "string" ? first : (first && first.question) || "What stands out to you most in this passage?";
  }

  function renderDialogue() {
    const container = document.getElementById("dialogueContainer");
    const promptBox = document.getElementById("aiQuestionDisplay");
    const input = document.getElementById("studentDialogueResponse");
    const btn = document.getElementById("sendDialogueTurn");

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
    document.getElementById("progressDialogue").textContent = `${dialogueTurnCount}/4`;

    const isCompleted = currentSubmission.status === "completed" || dialogueTurnCount >= 4;
    if (isCompleted) {
      input.disabled = true;
      btn.disabled = true;
      btn.textContent = "Dialogue Complete";
      promptBox.appendChild(
        el("div", { class: "ai-question-box" }, [
          el("div", { class: "speaker", text: "Dialogue Complete" }),
          el("div", { text: "All 4 turns complete! Keep annotating below, then export your PDF journal." }),
        ])
      );
    } else {
      input.disabled = false;
      btn.disabled = false;
      btn.textContent = "Send Response";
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

      // Update local state strictly from server response (single POST!)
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
      renderDialogue();
      updateProgress();

      if (currentSubmission.status === "completed") {
        toast(`Journal completed! Final grade: ${currentSubmission.final_grade ?? "—"}/10`, "success");
      }
    } catch (err) {
      toast(err.message || "Could not send dialogue turn.", "error");
    } finally {
      if (currentSubmission && currentSubmission.status !== "completed" && dialogueTurnCount < 4) {
        setButtonBusy(btn, false);
        btn.textContent = "Send Response";
      } else {
        btn.disabled = true;
        btn.removeAttribute("aria-busy");
        btn.textContent = "Dialogue Complete";
      }
    }
  });

  // --- Clear selected quote ---
  document.getElementById("clearQuoteBtn").addEventListener("click", () => {
    selectedQuote = "";
    document.getElementById("quoteText").value = "";
    renderExcerpt(currentTextContent, "");
  });

  // --- Annotation + Quote ---
  document.getElementById("saveAnnotation").addEventListener("click", async () => {
    const annotationText = document.getElementById("annotationText").value.trim();
    const pageNum = document.getElementById("quotePage").value.trim();

    if (!annotationText && !selectedQuote) {
      toast("Please write an annotation or highlight a quote first.", "error");
      return;
    }

    const btn = document.getElementById("saveAnnotation");
    setButtonBusy(btn, true, "Saving...");

    try {
      if (annotationText || selectedQuote) {
        const entry = {
          type: "annotation",
          annotation: annotationText,
          quote: selectedQuote,
          page: pageNum,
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

      if (selectedQuote) {
        const quoteEntry = {
          type: "quote",
          quote: selectedQuote,
          page: pageNum,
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
      document.getElementById("quoteText").value = "";
      document.getElementById("quotePage").value = "";
      selectedQuote = "";
      renderExcerpt(currentTextContent, "");
      renderJournalEntries();
      updateProgress();
      toast("Saved to your double-entry journal!", "success");
    } catch (err) {
      toast(err.message || "Could not save entry.", "error");
    } finally {
      setButtonBusy(btn, false);
    }
  });

  function renderJournalEntries() {
    const container = document.getElementById("journalEntries");
    container.innerHTML = "";

    const combined = [
      ...savedAnnotations.map((a) => Object.assign({}, a, { type: "annotation" })),
      ...savedQuotes.map((q) => Object.assign({}, q, { type: "quote" })),
      ...savedVoiceNotes.map((v) => Object.assign({}, v, { type: "voice" })),
    ].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    if (combined.length === 0) {
      container.appendChild(
        el("div", { class: "empty-state", text: "No entries saved yet — capture a quote or thought above!" })
      );
      return;
    }

    combined.forEach((entry) => {
      const cardClass = entry.type === "quote"
        ? "journal-entry entry-quote"
        : entry.type === "voice"
          ? "journal-entry entry-voice"
          : "journal-entry";
      const label = entry.type === "quote" ? "Quote" : entry.type === "voice" ? "Voice Note (local)" : "Annotation";

      const children = [el("div", { class: "entry-type", text: label })];
      if (entry.quote) {
        children.push(el("div", {}, [el("strong", { text: "Quote: " }), `“${entry.quote}”`]));
      }
      if (entry.page) {
        children.push(el("div", {}, [el("strong", { text: "Page / Line: " }), String(entry.page)]));
      }
      if (entry.annotation) {
        children.push(el("div", {}, [el("strong", { text: "Thoughts: " }), String(entry.annotation)]));
      }
      if (entry.type === "voice" && entry.audioUrl) {
        children.push(el("audio", { controls: true, src: entry.audioUrl }));
      }

      container.appendChild(el("div", { class: cardClass }, children));
    });
  }

  // --- Voice Recording ---
  let mediaRecorder = null;
  let audioChunks = [];
  let isRecording = false;
  const voiceBtn = document.getElementById("voiceBtn");
  const voiceStatus = document.getElementById("voiceStatus");

  voiceBtn.addEventListener("click", async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      voiceStatus.textContent = "Microphone recording isn't supported in this browser.";
      return;
    }

    if (!isRecording) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaRecorder = new MediaRecorder(stream);
        audioChunks = [];

        mediaRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) audioChunks.push(e.data);
        };
        mediaRecorder.onstop = async () => {
          const mime = (mediaRecorder && mediaRecorder.mimeType) || "audio/webm";
          const audioBlob = new Blob(audioChunks, { type: mime });
          const audioUrl = URL.createObjectURL(audioBlob);
          const entry = { type: "voice", audioUrl, timestamp: Date.now() };
          savedVoiceNotes.push(entry);
          await saveDraft("voice_annotation", { timestamp: entry.timestamp });
          renderJournalEntries();
          voiceStatus.textContent = "Voice note saved locally for this session.";
          stream.getTracks().forEach((t) => t.stop());
        };

        mediaRecorder.start();
        isRecording = true;
        voiceBtn.classList.add("recording");
        voiceBtn.textContent = "Stop Recording";
        voiceStatus.textContent = "Recording...";
      } catch (_) {
        voiceStatus.textContent = "Microphone access denied.";
      }
    } else {
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.stop();
      }
      isRecording = false;
      voiceBtn.classList.remove("recording");
      voiceBtn.textContent = "Record Voice Note";
      voiceStatus.textContent = "Processing recording...";
    }
  });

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

  // --- PDF Export ---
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
    doc.text(
      `Text: ${(currentAssignment && currentAssignment.text_title) || "—"}` +
        (currentAssignment && currentAssignment.text_author ? ` by ${currentAssignment.text_author}` : ""),
      20,
      46
    );
    if (currentSubmission && currentSubmission.final_grade != null) {
      doc.text(`Final Grade: ${currentSubmission.final_grade}/10`, 20, 53);
    }

    const leftColX = 20;
    const rightColX = 110;
    let y = 66;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Quotes from the Text", leftColX, y);
    doc.text("Annotations / Analysis", rightColX, y);
    y += 4;
    doc.setLineWidth(0.5);
    doc.line(leftColX, y, rightColX - 8, y);
    doc.line(rightColX, y, 195, y);
    y += 9;

    const entries = [
      ...savedQuotes.map((q) => Object.assign({}, q, { type: "quote" })),
      ...savedAnnotations.map((a) => Object.assign({}, a, { type: "annotation" })),
    ].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);

    if (entries.length === 0) {
      doc.text("No quotes or annotations recorded yet.", leftColX, y);
    } else {
      entries.forEach((entry) => {
        const isQuote = entry.type === "quote";
        const colX = isQuote ? leftColX : rightColX;
        const raw = isQuote ? `"${entry.quote || ""}"` : (entry.annotation || (entry.quote ? `On: "${entry.quote}"` : ""));
        if (!raw) return;
        const pageInfo = entry.page ? ` (${entry.page})` : "";
        const lines = doc.splitTextToSize(raw + pageInfo, 82);
        const needed = lines.length * 5.5 + 6;
        if (y + needed > 280) {
          doc.addPage();
          y = 22;
        }
        doc.text(lines, colX, y);
        y += needed;
      });
    }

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
})();
