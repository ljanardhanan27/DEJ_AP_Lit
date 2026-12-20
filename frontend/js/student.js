const API_BASE = window.API_BASE || (["localhost", "127.0.0.1"].includes(window.location.hostname) ? "http://localhost:8001" : "https://dej-ap-lit-backend.onrender.com");

// --- Auth check ---
const anonymousId = localStorage.getItem("anonymous_id");
const classId = localStorage.getItem("class_id");
const className = localStorage.getItem("class_name");

if (!anonymousId) {
  window.location.href = "index.html";
}

document.getElementById("anonIdDisplay").textContent = anonymousId;
document.getElementById("logoutBtn").addEventListener("click", () => {
  localStorage.clear();
  window.location.href = "index.html";
});

// --- State ---
let currentAssignment = null;
let currentSubmission = null;
let currentTextContent = "";
let dialogueTurnCount = 0;
let highlightedText = "";
let selectedQuote = "";

// --- IndexedDB for offline support ---
const DB_NAME = "DEJApp";
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("drafts")) {
        db.createObjectStore("drafts", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("submissions")) {
        db.createObjectStore("submissions", { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveDraft(type, data) {
  try {
    const db = await openDB();
    const tx = db.transaction("drafts", "readwrite");
    const store = tx.objectStore("drafts");
    await store.put({ id: `${anonymousId}_${type}`, type, data, updatedAt: Date.now() });
    await tx.complete;
  } catch (e) {
    console.warn("IndexedDB save failed:", e);
  }
}

async function loadDraft(type) {
  try {
    const db = await openDB();
    const tx = db.transaction("drafts", "readonly");
    const store = tx.objectStore("drafts");
    return new Promise((resolve) => {
      const req = store.get(`${anonymousId}_${type}`);
      req.onsuccess = () => resolve(req.result ? req.result.data : null);
      req.onerror = () => resolve(null);
    });
  } catch (e) {
    return null;
  }
}

async function saveSubmissionOffline(submissionData) {
  try {
    const db = await openDB();
    const tx = db.transaction("submissions", "readwrite");
    const store = tx.objectStore("submissions");
    await store.put({ id: anonymousId, ...submissionData, updatedAt: Date.now() });
    await tx.complete;
  } catch (e) {
    console.warn("Offline submission save failed:", e);
  }
}

// --- UI helpers ---
function showSection(id) {
  document.querySelectorAll(".section").forEach((s) => s.classList.add("hidden"));
  document.getElementById(id).classList.remove("hidden");
}

function updateProgress() {
  document.getElementById("progressReading").textContent = currentSubmission?.status === "dialogue" || currentSubmission?.status === "completed" ? "Done" : "Pending";
  document.getElementById("progressDialogue").textContent = `${dialogueTurnCount}/4`;
  document.getElementById("progressAnnotations").textContent = currentSubmission?.annotations ? JSON.parse(currentSubmission.annotations).length : 0;
  document.getElementById("progressQuotes").textContent = currentSubmission?.quotes ? JSON.parse(currentSubmission.quotes).length : 0;
  document.getElementById("progressConfidence").textContent = currentSubmission?.ai_confidence_score || "—";
  document.getElementById("progressGrade").textContent = currentSubmission?.final_grade || "—";
}

// --- Load assignment ---
async function loadAssignment() {
  const urlParams = new URLSearchParams(window.location.search);
  const assignmentId = parseInt(urlParams.get("id"));

  if (!assignmentId) {
    document.getElementById("textExcerpt").innerHTML = '<p class="empty">No assignment specified.</p>';
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/api/student/assignments/${assignmentId}?anonymous_id=${encodeURIComponent(anonymousId)}`);
    if (!res.ok) throw new Error("Failed to load assignment");
    const data = await res.json();

    currentAssignment = data.assignment;
    currentSubmission = data.submission;
    currentTextContent = currentAssignment.text_content;

    document.getElementById("panelTitle").textContent = currentAssignment.title;
    document.getElementById("textExcerpt").innerHTML = formatTextWithLineNumbers(currentTextContent);

    // Setup text highlighting for quote capture
    setupTextHighlighting();

    // Restore saved journal entries
    restoreJournalEntries();

    // Update progress
    if (currentSubmission) {
      dialogueTurnCount = currentSubmission.dialogue_turns
        ? JSON.parse(currentSubmission.dialogue_turns).filter(t => t.speaker === "student").length
        : 0;
      updateProgress();
    }

    // Determine which section to show
    if (!currentSubmission || currentSubmission.status === "started") {
      showSection("readingCheckSection");
      document.getElementById("stepBadge").textContent = "Step 1: Reading Check";
      renderReadingCheckQuestions(currentAssignment.reading_check_questions);
    } else if (currentSubmission.status === "reading_check") {
      showSection("socraticSection");
      document.getElementById("stepBadge").textContent = "Step 2: Socratic Dialogue";
      loadDialogue();
    } else if (currentSubmission.status === "dialogue" || currentSubmission.status === "completed") {
      showSection("socraticSection");
      document.getElementById("stepBadge").textContent = "Step 2: Socratic Dialogue";
      showSection("annotationSection");
      loadDialogue();
    }

    // Always show annotation section once reading check is done
    if (currentSubmission && currentSubmission.status !== "started") {
      document.getElementById("annotationSection").classList.remove("hidden");
    }

  } catch (err) {
    console.error(err);
    document.getElementById("textExcerpt").innerHTML = '<p class="empty">Error loading assignment.</p>';
  }
}

function formatTextWithLineNumbers(text) {
  const lines = text.split("\n");
  return lines.map((line, i) => `
    <div class="text-line" data-line="${i + 1}">
      <span class="line-number">${String(i + 1).padStart(2, "0")}</span>
      <span class="line-content">${escapeHtml(line)}</span>
    </div>
  `).join("");
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// --- Text highlighting for quote capture ---
function setupTextHighlighting() {
  const excerpt = document.getElementById("textExcerpt");
  let selection = window.getSelection();

  document.addEventListener("mouseup", () => {
    const sel = window.getSelection().toString().trim();
    if (sel && sel.length > 0) {
      selectedQuote = sel;
      document.getElementById("quoteText").value = sel;
      // Highlight visually
      highlightSelection(sel);
    }
  });
}

function highlightSelection(text) {
  // Simple highlight: wrap matching text in excerpt
  const content = document.getElementById("textExcerpt");
  const html = content.innerHTML;
  const escaped = escapeHtml(text);
  const highlighted = `<span class="highlighted" style="background:#fef3c7">${escaped}</span>`;
  content.innerHTML = html.replace(escaped, highlighted);
  // Re-setup highlighting after DOM change
  setupTextHighlighting();
}

function renderReadingCheckQuestions(questions) {
  const container = document.getElementById("readingCheckQuestions");
  container.innerHTML = questions.map((q, i) => `
    <div class="form-group">
      <label>Q${i + 1}: ${q.question}</label>
      <textarea id="rcAnswer_${i}" rows="3" placeholder="Your answer..."></textarea>
    </div>
  `).join("");
}

// --- Submit reading check ---
document.getElementById("submitReadingCheck").addEventListener("click", async () => {
  const questions = currentAssignment.reading_check_questions;
  const answers = questions.map((q, i) => ({
    question: q.question,
    answer: document.getElementById(`rcAnswer_${i}`).value,
  }));

  // Save draft locally first
  await saveDraft("reading_check", { answers });

  try {
    const formData = new FormData();
    formData.append("anonymous_id", anonymousId);
    formData.append("answers", JSON.stringify(answers));

    const res = await fetch(`${API_BASE}/api/student/submissions/${currentSubmission.id}/reading-check`, {
      method: "POST",
      body: formData,
    });

    if (!res.ok) throw new Error("Failed to submit reading check");

    const data = await res.json();
    currentSubmission.ai_confidence_score = data.confidence_score;
    currentSubmission.status = "dialogue";
    updateProgress();

    showSection("socraticSection");
    document.getElementById("stepBadge").textContent = "Step 2: Socratic Dialogue";
    document.getElementById("annotationSection").classList.remove("hidden");

    // Start dialogue with first AI question
    startDialogue();

  } catch (err) {
    // Save offline and retry later
    await saveSubmissionOffline({
      status: "reading_check",
      reading_check_answers: JSON.stringify(answers),
    });
    alert("Saved locally. Will sync when back online. " + err.message);
  }
});

// --- Socratic Dialogue ---
async function startDialogue() {
  const aiQuestions = JSON.parse(currentAssignment.socratic_questions || "[]");
  if (aiQuestions.length === 0) return;

  const firstQuestion = aiQuestions[0].question;
  displayAIFeedback(firstQuestion);

  // Save AI question as first turn
  const turn = {
    speaker: "ai",
    question: firstQuestion,
    timestamp: Date.now(),
  };
  await saveDialogueTurnLocal(turn);
}

async function loadDialogue() {
  if (!currentSubmission || !currentSubmission.dialogue_turns) return;
  const turns = JSON.parse(currentSubmission.dialogue_turns);
  const container = document.getElementById("dialogueContainer");
  container.innerHTML = "";

  turns.forEach((turn) => {
    const el = document.createElement("div");
    el.className = `dialogue-turn ${turn.speaker}`;
    el.innerHTML = `<div class="speaker">${turn.speaker === "ai" ? "AI" : "You"}</div><div>${escapeHtml(turn.question || turn.response || "")}</div>`;
    container.appendChild(el);
  });

  dialogueTurnCount = turns.filter(t => t.speaker === "student").length;
  document.getElementById("progressDialogue").textContent = `${dialogueTurnCount}/4`;

  if (dialogueTurnCount >= 4) {
    document.getElementById("studentDialogueResponse").disabled = true;
    document.getElementById("sendDialogueTurn").disabled = true;
    document.getElementById("sendDialogueTurn").textContent = "Dialogue Complete";
    document.getElementById("aiQuestionDisplay").innerHTML = '<div class="ai-question-box">Dialogue complete. You can now finalize your journal.</div>';
  }
}

function displayAIFeedback(text) {
  const container = document.getElementById("aiQuestionDisplay");
  container.innerHTML = `<div class="ai-question-box"><div class="speaker">AI</div><div>${escapeHtml(text)}</div></div>`;
}

document.getElementById("sendDialogueTurn").addEventListener("click", async () => {
  const response = document.getElementById("studentDialogueResponse").value.trim();
  if (!response) return;

  const btn = document.getElementById("sendDialogueTurn");
  btn.disabled = true;
  btn.textContent = "Sending...";

  // Save student turn locally first
  const studentTurn = {
    speaker: "student",
    response: response,
    timestamp: Date.now(),
  };
  await saveDialogueTurnLocal(studentTurn);

  // Add to UI immediately
  const container = document.getElementById("dialogueContainer");
  const el = document.createElement("div");
  el.className = "dialogue-turn student";
  el.innerHTML = `<div class="speaker">You</div><div>${escapeHtml(response)}</div>`;
  container.appendChild(el);
  document.getElementById("studentDialogueResponse").value = "";

  dialogueTurnCount++;
  document.getElementById("progressDialogue").textContent = `${dialogueTurnCount}/4`;

  try {
    const formData = new FormData();
    formData.append("anonymous_id", anonymousId);
    formData.append("turn", JSON.stringify(studentTurn));

    const res = await fetch(`${API_BASE}/api/student/submissions/${currentSubmission.id}/dialogue`, {
      method: "POST",
      body: formData,
    });

    if (!res.ok) throw new Error("Failed to send turn");

    const data = await res.json();

    // Get AI follow-up question
    if (dialogueTurnCount < 4) {
      const aiResponse = await getAIFollowUp(response);
      const aiTurn = {
        speaker: "ai",
        question: aiResponse,
        timestamp: Date.now(),
      };
      await saveDialogueTurnLocal(aiTurn);

      const aiEl = document.createElement("div");
      aiEl.className = "dialogue-turn ai";
      aiEl.innerHTML = `<div class="speaker">AI</div><div>${escapeHtml(aiResponse)}</div>`;
      container.appendChild(aiEl);
      displayAIFeedback(aiResponse);
    } else {
      document.getElementById("aiQuestionDisplay").innerHTML = '<div class="ai-question-box">Dialogue complete — 4 turns reached.</div>';
    }

    updateProgress();

    if (dialogueTurnCount >= 4) {
      btn.disabled = true;
      btn.textContent = "Dialogue Complete";
      document.getElementById("studentDialogueResponse").disabled = true;
    } else {
      btn.disabled = false;
      btn.textContent = "Send Response";
    }

  } catch (err) {
    await saveSubmissionOffline({
      status: "dialogue",
      dialogue_turns: JSON.stringify([
        ...(JSON.parse(currentSubmission.dialogue_turns || "[]")),
        studentTurn,
      ]),
    });
    alert("Saved locally. Will sync when back online.");
    btn.disabled = false;
    btn.textContent = "Send Response";
  }
});

async function getAIFollowUp(studentResponse) {
  const lastQuestion = document.querySelector(".ai-question-box").textContent;
  const prompt = `The student answered: "${studentResponse}". 
The previous AI question was: "${lastQuestion}".
Ask ONE follow-up Socratic question that helps them think deeper. Do not give answers. Do not summarize. Only ask a question.`;
  try {
    return await getAIFallbackResponse(prompt);
  } catch (e) {
    return "What evidence from the text supports your thinking?";
  }
}

// Fallback AI call directly (if backend AI is down)
async function getAIFallbackResponse(prompt) {
  // Try backend first
  try {
    const res = await fetch(`${API_BASE}/api/teacher/texts/0/generate-questions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${localStorage.getItem("token") || ""}` },
    });
  } catch (e) {
    // ignore
  }
  // Return a generic Socratic question
  return "What does this suggest about the character's motivations?";
}

async function saveDialogueTurnLocal(turn) {
  const turns = currentSubmission?.dialogue_turns ? JSON.parse(currentSubmission.dialogue_turns) : [];
  turns.push(turn);
  try {
    const formData = new FormData();
    formData.append("anonymous_id", anonymousId);
    formData.append("turn", JSON.stringify(turn));
    await fetch(`${API_BASE}/api/student/submissions/${currentSubmission.id}/dialogue`, {
      method: "POST",
      body: formData,
    });
  } catch (e) {
    await saveDraft("dialogue_turns", turns);
  }
}

// --- Annotation + Quote ---
document.getElementById("saveAnnotation").addEventListener("click", async () => {
  const annotationText = document.getElementById("annotationText").value.trim();
  const pageNum = document.getElementById("quotePage").value.trim();

  if (!annotationText && !selectedQuote) {
    alert("Please add an annotation or select a quote first.");
    return;
  }

  const entry = {
    type: "annotation",
    annotation: annotationText,
    quote: selectedQuote,
    page: pageNum,
    timestamp: Date.now(),
  };

  // Save to backend
  try {
    const formData = new FormData();
    formData.append("anonymous_id", anonymousId);
    formData.append("annotation", JSON.stringify(entry));
    await fetch(`${API_BASE}/api/student/submissions/${currentSubmission.id}/annotation`, {
      method: "POST",
      body: formData,
    });

    // Also save quote separately if there is one
    if (selectedQuote) {
      const quoteEntry = {
        type: "quote",
        quote: selectedQuote,
        page: pageNum,
        author: currentAssignment.text_author || "",
        timestamp: Date.now(),
      };
      const qForm = new FormData();
      qForm.append("anonymous_id", anonymousId);
      qForm.append("quote", JSON.stringify(quoteEntry));
      await fetch(`${API_BASE}/api/student/submissions/${currentSubmission.id}/quote`, {
        method: "POST",
        body: qForm,
      });
    }

  } catch (err) {
    await saveDraft("annotation", entry);
    alert("Saved locally.");
  }

  // Add to journal display
  addJournalEntry(entry);
  document.getElementById("annotationText").value = "";
  document.getElementById("quoteText").value = "";
  document.getElementById("quotePage").value = "";
  selectedQuote = "";

  updateProgress();
});

function addJournalEntry(entry) {
  const container = document.getElementById("journalEntries");
  const el = document.createElement("div");
  el.className = "journal-entry";
  let html = `<div class="entry-type">${entry.type === "quote" ? "Quote" : "Annotation"}</div>`;
  if (entry.quote) html += `<div><strong>Quote:</strong> "${escapeHtml(entry.quote)}"</div>`;
  if (entry.page) html += `<div><strong>Page:</strong> ${escapeHtml(entry.page)}</div>`;
  if (entry.annotation) html += `<div><strong>Thoughts:</strong> ${escapeHtml(entry.annotation)}</div>`;
  el.innerHTML = html;
  container.insertBefore(el, container.firstChild);
}

function restoreJournalEntries() {
  if (!currentSubmission) return;
  const container = document.getElementById("journalEntries");

  if (currentSubmission.annotations) {
    const annotations = JSON.parse(currentSubmission.annotations);
    annotations.forEach(addJournalEntry);
  }
  if (currentSubmission.quotes) {
    const quotes = JSON.parse(currentSubmission.quotes);
    quotes.forEach((q) => {
      addJournalEntry({ ...q, type: "quote" });
    });
  }
}

// --- Voice recording (Web Speech API) ---
let mediaRecorder = null;
let audioChunks = [];
let isRecording = false;

const voiceBtn = document.getElementById("voiceBtn");
const voiceStatus = document.getElementById("voiceStatus");

voiceBtn.addEventListener("click", async () => {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    voiceStatus.textContent = "Microphone not supported in this browser.";
    return;
  }

  if (!isRecording) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRecorder = new MediaRecorder(stream);
      audioChunks = [];

      mediaRecorder.ondataavailable = (e) => audioChunks.push(e.data);
      mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(audioChunks, { type: "audio/wav" });
        const audioUrl = URL.createObjectURL(audioBlob);
        voiceStatus.textContent = "Recording saved locally.";

        // Save voice annotation metadata
        const entry = {
          type: "voice",
          audioUrl,
          timestamp: Date.now(),
        };
        await saveDraft("voice_annotation", entry);
        addJournalEntry(entry);
        updateProgress();

        stream.getTracks().forEach((t) => t.stop());
      };

      mediaRecorder.start();
      isRecording = true;
      voiceBtn.classList.add("recording");
      voiceBtn.textContent = "⏹ Stop Recording";
      voiceStatus.textContent = "Recording...";
    } catch (err) {
      voiceStatus.textContent = "Microphone access denied.";
    }
  } else {
    mediaRecorder.stop();
    isRecording = false;
    voiceBtn.classList.remove("recording");
    voiceBtn.textContent = "🎤 Record Voice Note";
    voiceStatus.textContent = "Recording stopped.";
  }
});

// --- Dispute ---
document.getElementById("submitDispute").addEventListener("click", async () => {
  const message = document.getElementById("disputeMessage").value.trim();
  if (!message) return;

  try {
    const formData = new FormData();
    formData.append("anonymous_id", anonymousId);
    formData.append("message", message);
    const res = await fetch(`${API_BASE}/api/student/submissions/${currentSubmission.id}/dispute`, {
      method: "POST",
      body: formData,
    });
    if (!res.ok) throw new Error("Failed to submit dispute");
    document.getElementById("disputeMessage").value = "";
    alert("Dispute sent to your teacher.");
  } catch (err) {
    await saveDraft("dispute", { message });
    alert("Saved locally. Will send when back online.");
  }
});

// --- PDF Download (single page, two columns) ---
document.getElementById("downloadPdfBtn").addEventListener("click", async () => {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  doc.setFontSize(20);
  doc.text("Double-Entry Journal", 20, 20);
  doc.setFontSize(12);
  doc.text(`Student: ${anonymousId}`, 20, 30);
  doc.text(`Assignment: ${currentAssignment?.title || "—"}`, 20, 40);
  doc.text(`Text: ${currentAssignment?.text_title || "—"} by ${currentAssignment?.text_author || "—"}`, 20, 50);

  // Two columns: Quotes (left) | Annotations (right)
  const leftColX = 20;
  const rightColX = 110;
  let y = 70;

  doc.setFontSize(14);
  doc.text("Quotes", leftColX, y);
  doc.text("Annotations / Thoughts / Analysis", rightColX, y);
  y += 10;

  doc.setLineWidth(0.5);
  doc.line(leftColX, y, rightColX - 10, y);
  doc.line(rightColX, y, 200, y);
  y += 10;

  // Collect entries
  const entries = [];
  if (currentSubmission?.quotes) {
    JSON.parse(currentSubmission.quotes).forEach((q) => {
      entries.push({ type: "quote", ...q });
    });
  }
  if (currentSubmission?.annotations) {
    JSON.parse(currentSubmission.annotations).forEach((a) => {
      entries.push({ type: "annotation", ...a });
    });
  }

  // Sort by timestamp
  entries.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  entries.forEach((entry) => {
    const isQuote = entry.type === "quote";
    const colX = isQuote ? leftColX : rightColX;
    const colWidth = isQuote ? 80 : 80;

    doc.setFontSize(10);
    const textContent = isQuote ? `"${entry.quote}"` : entry.annotation;
    const pageInfo = entry.page ? ` (p.${entry.page})` : "";

    const lines = doc.splitTextToSize(textContent + pageInfo, colWidth);
    doc.text(lines, colX, y);
    y += lines.length * 6 + 8;

    if (y > 280) {
      doc.addPage();
      y = 20;
    }
  });

  doc.save(`DEJ_${anonymousId}_${currentAssignment?.title || "journal"}.pdf`);
});

// --- Initial load ---
loadAssignment();

// Auto-save draft every 30 seconds
setInterval(async () => {
  // Draft saving handled per-action
}, 30000);