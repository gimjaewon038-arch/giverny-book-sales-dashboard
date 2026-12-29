import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT || 4181);
const host = process.env.HOST || "0.0.0.0";
const publisher = "지베르니";
const dataDir = process.env.DATA_DIR || join(__dirname, "data");
const booksPath = join(dataDir, "books.json");
const statusPath = join(dataDir, "sync-status.json");
const seedBooksPath = join(__dirname, "seed-books.json");
const syncIntervalMs = 6 * 60 * 60 * 1000;

// Only these static files are public. Add new page assets here.
const publicFiles = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/app.js", "app.js"],
  ["/styles.css", "styles.css"],
]);

const adapters = [
  createAdapter("yes24", "예스24", [
    "https://www.yes24.com/Product/Search?domain=BOOK&query=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88",
    "https://www.yes24.com/Product/Search?domain=EBOOK&query=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88",
    "https://www.yes24.com/Product/Search?domain=ALL&query=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88",
  ]),
  createAdapter("aladin", "알라딘", [
    "https://www.aladin.co.kr/search/wsearchresult.aspx?SearchTarget=Book&SearchWord=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88",
    "https://www.aladin.co.kr/search/wsearchresult.aspx?SearchTarget=eBook&SearchWord=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88",
  ]),
  createAdapter("kyobo", "교보문고", [
    "https://search.kyobobook.co.kr/search?keyword=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88&gbCode=TOT&target=total",
    "https://search.kyobobook.co.kr/search?keyword=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88%20ebook&gbCode=TOT&target=total",
  ]),
  createAdapter("naver", "네이버 스마트스토어/쇼핑", [
    "https://search.shopping.naver.com/search/all?query=%EC%A7%80%EB%B2%A0%EB%A5%B4%EB%8B%88%20%EC%B1%85",
  ]),
];

await ensureDataFiles();

if (process.argv.includes("--sync-once")) {
  const status = await runSync();
  console.log(JSON.stringify(status, null, 2));
  process.exit(status.ok ? 0 : 1);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return sendEmpty(response, 204);
    }

    if (request.method === "GET" && url.pathname === "/api/books") {
      return sendJson(response, await readBooksCatalog());
    }

    if (request.method === "GET" && url.pathname === "/api/sync/status") {
      return sendJson(response, await readJson(statusPath, defaultStatus()));
    }

    if (request.method === "POST" && url.pathname === "/api/sync") {
      return sendJson(response, await runSync());
    }

    // Match the raw path so encoded, double-slash and ".." variants are rejected.
    return serveStatic(request.url.split(/[?#]/, 1)[0], response);
  } catch (error) {
    sendJson(response, { error: error.message }, 500);
  }
});

server.listen(port, host, () => {
  console.log(`Giverny channel manager running at http://${host}:${port}`);
  console.log("Public channel sync is scheduled every 6 hours.");
});

setInterval(() => {
  runSync().catch((error) => {
    console.error("Scheduled sync failed:", error);
  });
}, syncIntervalMs);

async function runSync() {
  const startedAt = new Date().toISOString();
  const channelResults = {};
  const allItems = [];

  for (const adapter of adapters) {
    try {
      const items = await adapter.fetch();
      channelResults[adapter.key] = {
        ok: true,
        count: items.length,
        fetchedAt: new Date().toISOString(),
      };
      allItems.push(...items);
    } catch (error) {
      channelResults[adapter.key] = {
        ok: false,
        count: 0,
        error: error.message,
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  const yes24EnrichedItems = await enrichYes24ByIsbn(allItems);
  if (yes24EnrichedItems.length > 0) {
    channelResults.yes24 = {
      ok: true,
      count: yes24EnrichedItems.length,
      fetchedAt: new Date().toISOString(),
      note: "ISBN 보강 수집",
    };
    allItems.push(...yes24EnrichedItems);
  }

  const previous = await readJson(booksPath, await readSeedBooks());
  const books = allItems.length > 0 ? mergeBooks([], allItems) : previous.books || [];
  const status = {
    ok: Object.values(channelResults).some((result) => result.ok),
    publisher,
    lastStartedAt: startedAt,
    lastFinishedAt: new Date().toISOString(),
    nextScheduledAt: new Date(Date.now() + syncIntervalMs).toISOString(),
    channels: channelResults,
  };

  await writeJson(booksPath, { publisher, updatedAt: status.lastFinishedAt, books });
  await writeJson(statusPath, status);
  return status;
}

async function enrichYes24ByIsbn(items) {
  const isbns = [...new Set(items.map((item) => item.isbn13).filter(Boolean))].slice(0, 24);
  const settled = await Promise.allSettled(
    isbns.map(async (isbn) => {
      const searchUrl = `https://www.yes24.com/Product/Search?domain=ALL&query=${encodeURIComponent(isbn)}`;
      const searchHtml = await fetchText(searchUrl);
      const productUrl = extractProductUrls(searchHtml, "yes24")[0];
      if (!productUrl) return null;

      const html = await fetchText(productUrl);
      const item = parseBookHtml(html, {
        source: "yes24",
        sourceLabel: "예스24",
        url: productUrl,
      });

      return isGivernyCandidate(item, html) ? item : null;
    }),
  );

  return dedupeItems(settled.map((result) => (result.status === "fulfilled" ? result.value : null)).filter(Boolean));
}

function createAdapter(key, label, searchUrls) {
  return {
    key,
    label,
    async fetch() {
      const urls = new Set();
      const searchPages = await Promise.all(searchUrls.map((url) => fetchText(url)));

      searchPages.forEach((html, index) => {
        urls.add(searchUrls[index]);
        extractProductUrls(html, key).forEach((url) => urls.add(url));
      });

      const detailUrls = [...urls].slice(0, 28);
      const settled = await Promise.allSettled(
        detailUrls.map(async (url) => {
          try {
            const html = url === searchUrls[0] || searchUrls.includes(url) ? searchPages[searchUrls.indexOf(url)] : await fetchText(url);
            const item = parseBookHtml(html, { source: key, sourceLabel: label, url });
            return isGivernyCandidate(item, html) ? item : null;
          } catch {
            return null;
          }
        }),
      );

      return dedupeItems(settled.map((result) => (result.status === "fulfilled" ? result.value : null)).filter(Boolean));
    },
  };
}

async function fetchText(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  const response = await fetch(url, {
    headers: {
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "ko-KR,ko;q=0.9,en-US;q=0.5",
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36",
    },
    redirect: "follow",
    signal: controller.signal,
  });

  try {
    if (!response.ok) throw new Error(`${url} 응답 오류 ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

function extractProductUrls(html, source) {
  const urls = new Set();
  const hrefPattern = /href=["']([^"']+)["']/gi;
  let match;

  while ((match = hrefPattern.exec(html))) {
    const href = decodeEntities(match[1]);
    const absolute = absolutizeUrl(href, source);
    if (absolute && isLikelyProductUrl(absolute, source)) urls.add(absolute);
  }

  return [...urls];
}

function absolutizeUrl(href, source) {
  if (!href || href.startsWith("#") || href.startsWith("javascript:")) return null;
  if (href.startsWith("http")) return href;

  const bases = {
    yes24: "https://www.yes24.com",
    aladin: "https://www.aladin.co.kr",
    kyobo: "https://product.kyobobook.co.kr",
    naver: "https://search.shopping.naver.com",
  };

  try {
    return new URL(href, bases[source]).toString();
  } catch {
    return null;
  }
}

function isLikelyProductUrl(url, source) {
  const patterns = {
    yes24: /yes24\.com\/Product\/Goods\/\d+/i,
    aladin: /aladin\.co\.kr\/shop\/wproduct\.aspx/i,
    kyobo: /kyobobook\.co\.kr\/.*(product|detail|S000)/i,
    naver: /(smartstore\.naver\.com|brand\.naver\.com|shopping\.naver\.com)/i,
  };

  return patterns[source]?.test(url);
}

function parseBookHtml(html, defaults) {
  const text = compactText(stripTags(html));
  const jsonLd = parseJsonLd(html);
  const meta = (name) => extractMeta(html, name);
  const imageUrl = extractImageUrl(jsonLd, meta, html, defaults.url);
  const description = extractDescription(jsonLd, meta, text);
  const title =
    cleanTitle(jsonLd.name || meta("og:title") || meta("title") || extractByLabel(text, ["도서명", "상품명"])) ||
    "제목 미확인";
  const format = extractFormat(defaults.url, title, jsonLd.bookFormat);
  const author = jsonLd.author?.name || jsonLd.author || extractByLabel(text, ["저자", "글"]);
  const publisherValue = jsonLd.publisher?.name || jsonLd.publisher || extractPublisher(text);
  const isbn13 = cleanIsbn(jsonLd.isbn) || cleanIsbn(meta("books:isbn")) || extractIsbn(text);
  const salePrice = numberFrom(jsonLd.offers?.price || meta("product:price:amount") || extractByLabel(text, ["판매가"]));
  const listPrice = numberFrom(extractByLabel(text, ["정가", "소비자가"])) || salePrice;
  const reviewCount = numberFrom(jsonLd.aggregateRating?.reviewCount || extractByLabel(text, ["리뷰", "상품평"]));
  const rating = numberFrom(jsonLd.aggregateRating?.ratingValue);
  const salesIndex = numberFrom(extractByLabel(text, ["판매지수", "세일즈포인트", "Sales Point"]));
  const salesQuantity = extractSalesQuantity(text);
  const availability = extractAvailability(text);

  return {
    title,
    author: cleanValue(author),
    publisher: publisherValue,
    imageUrl,
    description,
    format,
    publishedAt: extractPublishedAt(text),
    isbn13,
    listPrice,
    channels: {
      [defaults.source]: {
        source: defaults.source,
        sourceLabel: defaults.sourceLabel,
        sourceBookId: extractSourceBookId(defaults.url),
        url: defaults.url,
        salePrice,
        listPrice,
        availability,
        reviewCount,
        rating,
        salesIndex,
        salesQuantity,
        imageUrl,
        description,
        format,
        lastFetchedAt: new Date().toISOString(),
        fetchStatus: "ok",
      },
    },
  };
}

function parseJsonLd(html) {
  const matches = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of matches) {
    try {
      const value = JSON.parse(decodeEntities(match[1].trim()));
      const entries = Array.isArray(value) ? value : [value];
      const book = entries.find((entry) => /book|product/i.test(String(entry["@type"] || "")));
      if (book) return book;
    } catch {
      // Keep trying other JSON-LD blocks.
    }
  }
  return {};
}

function extractMeta(html, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+name=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${escaped}["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+name=["']${escaped}["']`, "i"),
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return decodeEntities(match[1]);
  }
  return "";
}

function extractImageUrl(jsonLd, meta, html, pageUrl) {
  const image = Array.isArray(jsonLd.image) ? jsonLd.image[0] : jsonLd.image;
  const value =
    image?.url ||
    image ||
    meta("og:image") ||
    meta("twitter:image") ||
    extractFirstImage(html);

  if (!value) return "";
  try {
    return new URL(decodeEntities(value), pageUrl).toString();
  } catch {
    return decodeEntities(value);
  }
}

function extractFirstImage(html) {
  const patterns = [
    /<img[^>]+(?:id|class)=["'][^"']*(?:cover|goods|book|prod|image|thumb)[^"']*["'][^>]+src=["']([^"']+)["']/i,
    /<img[^>]+src=["']([^"']+)["'][^>]+(?:id|class)=["'][^"']*(?:cover|goods|book|prod|image|thumb)[^"']*["']/i,
    /<img[^>]+src=["']([^"']+)["']/i,
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return match[1];
  }
  return "";
}

function extractDescription(jsonLd, meta, text) {
  const value =
    jsonLd.description ||
    meta("og:description") ||
    meta("description") ||
    extractByLabel(text, ["책소개", "소개", "상품소개", "출판사 서평"]);

  return cleanDescription(value);
}

function extractByLabel(text, labels) {
  for (const label of labels) {
    const pattern = new RegExp(`${label}\\s*[:：]?\\s*([^|·\\n]{1,80})`, "i");
    const match = text.match(pattern);
    if (match) return cleanValue(match[1]);
  }
  return "";
}

function extractFormat(url, title, bookFormat) {
  const source = `${url} ${title} ${bookFormat || ""}`.toLowerCase();
  if (/ebook|e-book|전자책|e북|sam|오디오북|audio\s*book/.test(source)) return "전자책";
  return "종이책";
}

function extractPublisher(text) {
  const patterns = [
    /출판사\s*[:：]?\s*([^|·\n]{1,30})/,
    /펴낸곳\s*[:：]?\s*([^|·\n]{1,30})/,
    /제조사\s*[:：]?\s*([^|·\n]{1,30})/,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const value = cleanValue(match[1]);
      if (!/및\s*유통사|사정으로|품절|절판|서평|리뷰/.test(value)) return value;
    }
  }
  return "";
}

function extractIsbn(text) {
  const match = text.match(/(?:ISBN(?:13)?\s*[:：]?\s*)?((?:97[89])[-\d\s]{10,20})/i);
  return match ? cleanIsbn(match[1]) : "";
}

function cleanIsbn(value) {
  return String(value || "").replace(/[^\dX]/gi, "");
}

function extractPublishedAt(text) {
  const match = text.match(/(?:발행|출간|출시|출판)일?\s*[:：]?\s*(\d{4}[.\-/년]\s*\d{1,2}[.\-/월]\s*\d{0,2})/);
  return match ? cleanValue(match[1]) : "";
}

function extractAvailability(text) {
  if (/품절|절판|판매중지|일시품절/.test(text)) return "품절/중지";
  if (/예약판매|예약\s*판매/.test(text)) return "예약판매";
  if (/판매중|구매하기|장바구니|바로드림|바로구매/.test(text)) return "판매중";
  return "공개정보 없음";
}

function extractSalesQuantity(text) {
  const patterns = [
    /판매수량\s*[:：]?\s*([\d,]+)/,
    /판매량\s*[:：]?\s*([\d,]+)/,
    /누적\s*판매\s*[:：]?\s*([\d,]+)/,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return numberFrom(match[1]);
  }
  return null;
}

function extractSourceBookId(url) {
  const match = url.match(/(?:goods\/|itemId=|barcode=|productId=|nv_mid=)([A-Za-z0-9_-]+)/i);
  return match ? match[1] : url;
}

function isGivernyCandidate(item, html) {
  if (!item.isbn13) return false;
  if (String(item.publisher || "").replace(/\s/g, "") === publisher) return true;

  const compactHtml = html.replace(/\s+/g, " ");
  const labelNearPublisher = new RegExp(
    `(출판사|펴낸곳|제조사|Publisher|제작사|발행처)[\\s\\S]{0,160}${publisher}`,
    "i",
  );
  const publisherNearLabel = new RegExp(`${publisher}[\\s\\S]{0,80}(출판사|펴낸곳|제조사|Publisher|제작사|발행처)`, "i");

  return labelNearPublisher.test(compactHtml) || publisherNearLabel.test(compactHtml);
}

function dedupeItems(items) {
  const map = new Map();
  items.forEach((item) => {
    const key = identityFor(item);
    const existing = map.get(key);
    map.set(key, existing ? mergeBook(existing, item) : item);
  });
  return [...map.values()];
}

function mergeBooks(existingBooks, fetchedItems) {
  const map = new Map();

  existingBooks.forEach((book) => {
    map.set(identityFor(book), book);
  });

  fetchedItems.forEach((item) => {
    const key = identityFor(item);
    map.set(key, map.has(key) ? mergeBook(map.get(key), item) : item);
  });

  return [...map.values()].sort((a, b) => String(a.title).localeCompare(String(b.title), "ko"));
}

function mergeBook(a, b) {
  return {
    ...a,
    ...withoutEmpty(b),
    title: b.title && b.title !== "제목 미확인" ? b.title : a.title,
    author: b.author || a.author,
    publisher: b.publisher || a.publisher || publisher,
    imageUrl: b.imageUrl || a.imageUrl,
    description: b.description || a.description,
    format: mergeFormat(a.format, b.format),
    isbn13: b.isbn13 || a.isbn13,
    listPrice: b.listPrice || a.listPrice,
    publishedAt: b.publishedAt || a.publishedAt,
    channels: {
      ...(a.channels || {}),
      ...(b.channels || {}),
    },
  };
}

function mergeFormat(a, b) {
  const formats = new Set([a, b].filter(Boolean));
  if (formats.size > 1) return "종이책+전자책";
  return [...formats][0] || "";
}

function identityFor(book) {
  if (book.isbn13) return `isbn:${book.isbn13}`;
  return `fallback:${normalizeKey(book.title)}:${normalizeKey(book.author)}`;
}

function normalizeKey(value) {
  return String(value || "")
    .replace(/\s+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function withoutEmpty(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== "" && item != null));
}

function cleanTitle(value) {
  return cleanValue(value).replace(/\s*-\s*(YES24|알라딘|교보문고|네이버.*)$/i, "");
}

function cleanDescription(value) {
  return cleanValue(value)
    .replace(/\s*(바로구매|장바구니|보관함|공유하기)\s*/g, " ")
    .slice(0, 320)
    .trim();
}

function cleanValue(value) {
  return compactText(decodeEntities(String(value || ""))).replace(/\s{2,}/g, " ").trim();
}

function numberFrom(value) {
  const match = String(value || "").match(/[\d,]+(?:\.\d+)?/);
  return match ? Number(match[0].replace(/,/g, "")) : null;
}

function stripTags(html) {
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

function compactText(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
}

async function serveStatic(pathname, response) {
  const fileName = publicFiles.get(pathname);
  const filePath = fileName && join(__dirname, fileName);

  if (!filePath || !existsSync(filePath)) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  const contentTypes = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
  };

  response.writeHead(200, {
    "content-type": contentTypes[extname(filePath)] || "application/octet-stream",
    "cache-control": "no-store",
  });
  response.end(await readFile(filePath));
}

function sendJson(response, payload, status = 200) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  response.end(JSON.stringify(payload, null, 2));
}

function sendEmpty(response, status = 204) {
  response.writeHead(status, {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  response.end();
}

async function ensureDataFiles() {
  await mkdir(dataDir, { recursive: true });
  if (!existsSync(booksPath)) await writeJson(booksPath, await readSeedBooks());
  const current = await readJson(booksPath, { books: [] });
  if (!Array.isArray(current.books) || current.books.length === 0) {
    await writeJson(booksPath, await readSeedBooks());
  }
  if (!existsSync(statusPath)) await writeJson(statusPath, defaultStatus());
}

async function readBooksCatalog() {
  const current = await readJson(booksPath, { books: [] });
  if (Array.isArray(current.books) && current.books.length > 0) return current;
  const seed = await readSeedBooks();
  await writeJson(booksPath, seed);
  return seed;
}

async function readSeedBooks() {
  return readJson(seedBooksPath, { publisher, updatedAt: null, books: [] });
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function defaultStatus() {
  return {
    ok: false,
    publisher,
    lastStartedAt: null,
    lastFinishedAt: null,
    nextScheduledAt: null,
    channels: {},
  };
}
