const channels = {
  yes24: "예스24",
  aladin: "알라딘",
  kyobo: "교보문고",
  naver: "네이버 스마트스토어/쇼핑",
};

const statusLabel = {
  live: "판매중",
  check: "확인 필요",
  off: "중지",
  unknown: "확인중",
  error: "오류",
};

const statusClass = {
  live: "live",
  check: "check",
  off: "off",
  unknown: "check",
  error: "off",
};

const currency = new Intl.NumberFormat("ko-KR", {
  style: "currency",
  currency: "KRW",
  maximumFractionDigits: 0,
});

const state = {
  books: [],
  syncStatus: null,
  tasks: loadTasks(),
  isSyncing: false,
};

const viewButtons = document.querySelectorAll(".nav-item");
const panels = document.querySelectorAll("[data-view-panel]");
const searchInput = document.querySelector("#searchInput");
const channelFilter = document.querySelector("#channelFilter");
const bookModal = document.querySelector("#bookModal");
const bookForm = document.querySelector("#bookForm");
const syncButton = document.querySelector("#syncNow");
const syncSummary = document.querySelector("#syncSummary");
const syncDetails = document.querySelector("#syncDetails");
const apiBaseUrl = location.protocol === "file:" ? "http://127.0.0.1:4181" : "";

document.querySelector("#openBookModal").addEventListener("click", () => {
  bookForm.reset();
  bookModal.showModal();
});

document.querySelector("#addTask").addEventListener("click", () => {
  const title = prompt("추가할 작업을 입력하세요.");
  if (!title) return;

  state.tasks.unshift({
    id: crypto.randomUUID(),
    title,
    detail: "새로 추가한 운영 작업",
    done: false,
  });
  persistTasks();
  render();
});

syncButton.addEventListener("click", async () => {
  await syncNow();
});

document.addEventListener("keydown", async (event) => {
  const target = event.target;
  const isTyping =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target?.isContentEditable;

  if (isTyping || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key.toLowerCase() !== "r") return;

  event.preventDefault();
  await syncNow();
});

viewButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const view = button.dataset.view;
    viewButtons.forEach((item) => item.classList.toggle("active", item === button));
    panels.forEach((panel) => panel.classList.toggle("hidden", panel.dataset.viewPanel !== view));
  });
});

searchInput.addEventListener("input", render);
channelFilter.addEventListener("change", render);

bookForm.addEventListener("submit", (event) => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const form = new FormData(bookForm);

  state.tasks.unshift({
    id: crypto.randomUUID(),
    title: `${form.get("title").trim()} 수동 확인`,
    detail: `${form.get("author").trim()} · ISBN ${form.get("isbn").trim()} · 다음 동기화 후 판매처 매칭 확인`,
    done: false,
  });

  bookModal.close();
  persistTasks();
  render();
});

async function bootstrap() {
  renderLoading();
  await Promise.all([loadBooks(), loadSyncStatus()]);
  render();
}

async function loadBooks() {
  try {
    const response = await fetch(`${apiBaseUrl}/api/books`);
    if (!response.ok) throw new Error(`도서 API 응답 오류: ${response.status}`);
    const payload = await response.json();
    state.books = Array.isArray(payload.books) ? payload.books : [];
  } catch (error) {
    state.books = [];
    state.syncStatus = {
      lastFinishedAt: null,
      channels: {},
      error: error.message,
    };
  }
}

async function loadSyncStatus() {
  try {
    const response = await fetch(`${apiBaseUrl}/api/sync/status`);
    if (!response.ok) throw new Error(`상태 API 응답 오류: ${response.status}`);
    state.syncStatus = await response.json();
  } catch (error) {
    state.syncStatus = {
      lastFinishedAt: null,
      channels: {},
      error: error.message,
    };
  }
}

async function syncNow() {
  state.isSyncing = true;
  renderSyncStatus();

  try {
    const response = await fetch(`${apiBaseUrl}/api/sync`, { method: "POST" });
    if (!response.ok) throw new Error(`동기화 실패: ${response.status}`);
    state.syncStatus = await response.json();
    await loadBooks();
  } catch (error) {
    state.syncStatus = {
      ...(state.syncStatus || {}),
      error: error.message,
    };
  } finally {
    state.isSyncing = false;
    render();
  }
}

function loadTasks() {
  const saved = localStorage.getItem("publisher-channel-manager-tasks");
  if (saved) return JSON.parse(saved);
  return [
    {
      id: crypto.randomUUID(),
      title: "비공개 운영 데이터 연동 검토",
      detail: "판매량, 정산, 실재고는 각 판매자센터/API 인증 필요",
      done: false,
    },
  ];
}

function persistTasks() {
  localStorage.setItem("publisher-channel-manager-tasks", JSON.stringify(state.tasks));
}

function getFilteredBooks() {
  const query = searchInput.value.trim().toLowerCase();
  if (!query) return state.books;

  return state.books.filter((book) =>
    [book.title, book.author, book.isbn13, book.publisher].some((value) =>
      String(value || "").toLowerCase().includes(query),
    ),
  );
}

function renderLoading() {
  document.querySelector("#channelRows").innerHTML = `
    <tr>
      <td colspan="7">데이터를 불러오는 중입니다.</td>
    </tr>
  `;
}

function renderMetrics() {
  const rows = state.books.flatMap((book) => Object.values(book.channels || {}));
  const live = rows.filter((row) => normalizeStatus(row.availability) === "live").length;
  const issues = rows.filter((row) => normalizeStatus(row.availability) !== "live").length;
  const salesQuantityRows = rows.filter((row) => Number.isFinite(Number(row.salesQuantity)));
  const salesQuantity = salesQuantityRows.reduce((sum, row) => sum + Number(row.salesQuantity), 0);

  document.querySelector("#metricBooks").textContent = String(state.books.length);
  document.querySelector("#metricLive").textContent = String(live);
  document.querySelector("#metricIssues").textContent = String(issues);
  document.querySelector("#metricRevenue").textContent =
    salesQuantityRows.length > 0 ? `${salesQuantity.toLocaleString("ko-KR")}권` : "비공개";
}

function renderSyncStatus() {
  syncButton.disabled = state.isSyncing;
  syncButton.classList.toggle("is-syncing", state.isSyncing);
  syncButton.innerHTML = state.isSyncing
    ? `<span class="refresh-icon" aria-hidden="true">↻</span>수집 중...<kbd>R</kbd>`
    : `<span class="refresh-icon" aria-hidden="true">↻</span>새로고침<kbd>R</kbd>`;

  const status = state.syncStatus;
  if (!status) {
    syncSummary.textContent = "아직 수집 상태가 없습니다.";
    syncDetails.innerHTML = "";
    return;
  }

  const finished = status.lastFinishedAt ? formatDateTime(status.lastFinishedAt) : "아직 없음";
  const fileHint = location.protocol === "file:" ? " · 로컬 서버에서 API를 불러옵니다" : "";
  syncSummary.textContent = state.isSyncing
    ? `재고 현황과 판매 현황 공개정보를 새로 불러오는 중입니다${fileHint}.`
    : `마지막 새로고침 완료: ${finished}${fileHint}`;

  const channelEntries = Object.keys(channels).map((key) => {
    const item = status.channels?.[key];
    if (!item) {
      return `<span class="sync-chip check">${channels[key]} · 대기</span>`;
    }
    const chipClass = item.ok ? "live" : "off";
    const count = typeof item.count === "number" ? `${item.count}건` : "0건";
    const message = item.ok ? count : escapeHtml(item.error || "실패");
    return `<span class="sync-chip ${chipClass}">${channels[key]} · ${message}</span>`;
  });

  syncDetails.innerHTML = channelEntries.join("");
  if (status.error) {
    syncDetails.insertAdjacentHTML("beforeend", `<span class="sync-chip off">앱 오류 · ${escapeHtml(status.error)}</span>`);
  }
}

function renderChannelRows() {
  const selectedChannel = channelFilter.value;
  const rows = [];

  getFilteredBooks().forEach((book) => {
    Object.entries(book.channels || {}).forEach(([channelKey, data]) => {
      if (selectedChannel !== "all" && selectedChannel !== channelKey) return;
      rows.push({ book, channelKey, data });
    });
  });

  document.querySelector("#channelRows").innerHTML =
    rows
      .map(({ book, channelKey, data }) => {
        const status = normalizeStatus(data.availability);
        return `
          <tr>
            <td>
              <span class="book-cell">
                ${renderCover(book.imageUrl || data.imageUrl, book.title)}
                <span class="book-title">
                  <strong>${escapeHtml(book.title || "제목 미확인")}</strong>
                  <small>${escapeHtml(book.author || "저자 미확인")} · ${escapeHtml(book.format || data.format || "형태 미확인")}</small>
                  <small>${escapeHtml(book.isbn13 || "ISBN 미확인")}</small>
                </span>
              </span>
            </td>
            <td class="description-cell">${escapeHtml(book.description || data.description || "공개 설명 없음")}</td>
            <td><a href="${escapeAttribute(data.url || "#")}" target="_blank" rel="noreferrer">${channels[channelKey] || channelKey}</a></td>
            <td><span class="status ${statusClass[status]}">${statusLabel[status]}</span></td>
            <td>${formatCurrency(data.salePrice)}</td>
            <td>${formatSalesQuantity(data)}</td>
            <td>${data.lastFetchedAt ? formatDate(data.lastFetchedAt) : "-"}</td>
          </tr>
        `;
      })
      .join("") ||
    `
      <tr>
        <td colspan="7">아직 수집된 공개 상품정보가 없습니다. 동기화를 눌러 주세요.</td>
      </tr>
    `;
}

function renderBooks() {
  document.querySelector("#bookGrid").innerHTML =
    getFilteredBooks()
      .map((book) => {
        const channelRows = Object.values(book.channels || {});
        const liveCount = channelRows.filter((row) => normalizeStatus(row.availability) === "live").length;
        return `
          <article class="book-card">
            <div class="book-card-head">
              ${renderCover(book.imageUrl, book.title)}
              <div>
                <h3>${escapeHtml(book.title || "제목 미확인")}</h3>
                <p>${escapeHtml(book.author || "저자 미확인")}</p>
              </div>
            </div>
            <p class="book-description">${escapeHtml(book.description || "공개 설명 없음")}</p>
            <dl>
              <dt>출판사</dt>
              <dd>${escapeHtml(book.publisher || "지베르니")}</dd>
              <dt>형태</dt>
              <dd>${escapeHtml(book.format || "미확인")}</dd>
              <dt>ISBN</dt>
              <dd>${escapeHtml(book.isbn13 || "미확인")}</dd>
              <dt>정가</dt>
              <dd>${formatCurrency(book.listPrice)}</dd>
              <dt>출간일</dt>
              <dd>${escapeHtml(book.publishedAt || "미확인")}</dd>
              <dt>판매중</dt>
              <dd>${liveCount} / ${Object.keys(book.channels || {}).length}개 발견 채널</dd>
            </dl>
            <div class="channel-pills">
              ${Object.entries(book.channels || {})
                .map(([key, data]) => {
                  const status = normalizeStatus(data.availability);
                  return `<span class="channel-pill">${channels[key] || key} · ${statusLabel[status]} · ${formatCurrency(data.salePrice)}</span>`;
                })
                .join("")}
            </div>
          </article>
        `;
      })
      .join("") || `<p class="empty">수집된 도서가 없습니다.</p>`;
}

function renderTasks() {
  document.querySelector("#taskList").innerHTML = state.tasks
    .map(
      (task) => `
        <label class="task-item">
          <input type="checkbox" ${task.done ? "checked" : ""} data-task-id="${task.id}" />
          <span class="task-copy">
            <strong>${escapeHtml(task.title)}</strong>
            <span>${escapeHtml(task.detail)}</span>
          </span>
          <span class="status ${task.done ? "live" : "check"}">${task.done ? "완료" : "진행"}</span>
        </label>
      `,
    )
    .join("");

  document.querySelectorAll("[data-task-id]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const task = state.tasks.find((item) => item.id === checkbox.dataset.taskId);
      task.done = checkbox.checked;
      persistTasks();
      render();
    });
  });
}

function render() {
  renderMetrics();
  renderSyncStatus();
  renderChannelRows();
  renderBooks();
  renderTasks();
}

function normalizeStatus(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("판매중") || text.includes("예약") || text.includes("available")) return "live";
  if (text.includes("품절") || text.includes("절판") || text.includes("중지") || text.includes("sold out")) return "off";
  if (text.includes("오류")) return "error";
  return "unknown";
}

function formatCurrency(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? currency.format(Number(value)) : "공개정보 없음";
}

function formatPublicSignal(data) {
  const parts = [];
  if (data.salesIndex) parts.push(`판매지수 ${Number(data.salesIndex).toLocaleString("ko-KR")}`);
  if (data.rating) parts.push(`평점 ${data.rating}`);
  if (data.reviewCount) parts.push(`리뷰 ${Number(data.reviewCount).toLocaleString("ko-KR")}`);
  return parts.join(" · ") || "비공개";
}

function formatSalesQuantity(data) {
  if (Number.isFinite(Number(data.salesQuantity))) {
    return `${Number(data.salesQuantity).toLocaleString("ko-KR")}권`;
  }
  return formatPublicSignal(data);
}

function renderCover(src, title) {
  if (!src) return `<span class="cover-placeholder">책</span>`;
  return `<img class="book-cover" src="${escapeAttribute(src)}" alt="${escapeAttribute(title || "책 표지")}" loading="lazy" />`;
}

function formatDate(value) {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" }).format(new Date(value));
}

function formatDateTime(value) {
  return new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return entities[char];
  });
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/`/g, "&#096;");
}

bootstrap();
