
const SAME_ORIGIN_API_HOSTS = new Set([
  "mydoc-frontend.onrender.com",
  "mydoc-k6h0.onrender.com",
]);
const USE_SAME_ORIGIN_API = SAME_ORIGIN_API_HOSTS.has(
  globalThis.location?.hostname || ""
);
const API_BASE_URL = (USE_SAME_ORIGIN_API
  ? ""
  : import.meta.env.VITE_API_URL || "https://mydoc-backend-qhsu.onrender.com"
).replace(/\/+$/, "");
const API_HEALTH_URL = USE_SAME_ORIGIN_API
  ? "/api/health"
  : `${API_BASE_URL}/health`;
const API_URL = `${API_BASE_URL}/api/documents`;
const APPLICATIONS_URL = `${API_BASE_URL}/api/applications`;
const EXAMS_URL = `${API_BASE_URL}/api/exams`;
const UPLOAD_PROGRESS_URL = `${API_BASE_URL}/api/uploads`;
const PEOPLE_URL = `${API_BASE_URL}/api/people`;
const FOLDERS_URL = `${API_BASE_URL}/api/folders`;
const CALENDAR_EVENTS_URL = `${API_BASE_URL}/api/calendar-events`;

async function requestJson(url, options, errorMessage) {
  const response = await fetch(url, { credentials: "include", ...options });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || errorMessage);
  }

  return response.json();
}

export async function login(password, rememberDevice) {
  return requestJson(
    `${API_BASE_URL}/api/auth/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password, rememberDevice }),
    },
    "Could not sign in"
  );
}

export async function getCurrentSession() {
  return requestJson(
    `${API_BASE_URL}/api/auth/session`,
    undefined,
    "Sign-in required"
  );
}

export async function getServiceHealth() {
  const response = await fetch(API_HEALTH_URL, {
    credentials: "include",
    cache: "no-store",
  });
  const status = await response.json().catch(() => null);
  if (!status) throw new Error("Could not check backend service status.");
  return status;
}

export async function restoreRememberedSession() {
  return requestJson(
    `${API_BASE_URL}/api/auth/remembered-login`,
    { method: "POST" },
    "This device is not remembered"
  );
}

export async function logout({ preserveRememberedDevice = false } = {}) {
  return requestJson(
    `${API_BASE_URL}/api/auth/logout`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preserveRememberedDevice }),
    },
    "Could not sign out"
  );
}

export function getPdfPreviewUrl(fileUrl) {
  if (!fileUrl) return fileUrl;

  const uploadPath = "/upload/";
  const uploadIndex = fileUrl.indexOf(uploadPath);

  if (uploadIndex === -1 || fileUrl.includes("/fl_inline/")) {
    return fileUrl;
  }

  const insertionIndex = uploadIndex + uploadPath.length;
  return `${fileUrl.slice(0, uploadIndex)}${uploadPath}fl_inline/${fileUrl.slice(
    insertionIndex
  )}`;
}

function getManagedFileUrls(collectionUrl, id) {
  const contentUrl = `${collectionUrl}/${encodeURIComponent(id)}/content`;
  return {
    fileUrl: contentUrl,
    downloadUrl: `${contentUrl}?disposition=attachment`,
  };
}

function uploadMultipart(url, method, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const uploadId = globalThis.crypto?.randomUUID?.()
      || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const xhr = new XMLHttpRequest();
    let pollTimer;

    const stopPolling = () => {
      if (pollTimer) clearInterval(pollTimer);
    };
    const report = (progress) => onProgress?.(progress);
    const pollProgress = async () => {
      try {
        const response = await fetch(
          `${UPLOAD_PROGRESS_URL}/${encodeURIComponent(uploadId)}/progress`,
          { credentials: "include", cache: "no-store" },
        );
        if (!response.ok) return;
        const progress = await response.json();
        report(progress);
      } catch {
        // The upload request still reports the final result if polling is unavailable.
      }
    };

    xhr.open(method, url);
    xhr.withCredentials = true;
    xhr.timeout = 5 * 60 * 1000;
    xhr.setRequestHeader("X-Upload-ID", uploadId);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        report({ percent: Math.min(9, Math.round((event.loaded / event.total) * 9)), stage: "sending to server" });
      }
    };
    xhr.onload = () => {
      stopPolling();
      const data = (() => {
        try { return JSON.parse(xhr.responseText || "{}"); } catch { return {}; }
      })();
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(data.message || "Upload failed."));
        return;
      }
      report({ percent: 100, stage: "complete" });
      resolve(data);
    };
    xhr.onerror = () => { stopPolling(); reject(new Error("Upload connection failed. Check your network and try again.")); };
    xhr.ontimeout = () => { stopPolling(); reject(new Error("Upload timed out. Please retry the file.")); };
    xhr.onabort = () => { stopPolling(); reject(new Error("Upload was cancelled.")); };
    xhr.send(formData);
    pollTimer = setInterval(pollProgress, 1200);
  });
}

export async function refreshSession() {
  return requestJson(
    `${API_BASE_URL}/api/auth/session`,
    undefined,
    "Session expired"
  );
}

export async function getPeople() {
  return requestJson(PEOPLE_URL, undefined, "Could not load people");
}

export async function createPerson(person) {
  return requestJson(
    PEOPLE_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(person),
    },
    "Could not save person"
  );
}

export async function deletePerson(id) {
  return requestJson(`${PEOPLE_URL}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }, "Could not delete person");
}

export async function getFolders(personId) {
  const query = new URLSearchParams({ personId });
  return requestJson(`${FOLDERS_URL}?${query}`, undefined, "Could not load folders");
}

export async function createFolder(folder) {
  return requestJson(
    FOLDERS_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(folder),
    },
    "Could not save folder"
  );
}

export async function deleteFolder(id) {
  return requestJson(`${FOLDERS_URL}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }, "Could not delete folder");
}

export async function renameFolder(id, name) {
  return requestJson(
    `${FOLDERS_URL}/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    },
    "Could not rename folder"
  );
}

export async function getCalendarEvents() {
  return requestJson(CALENDAR_EVENTS_URL, undefined, "Could not load calendar events");
}

export async function saveCalendarEvent(event, id) {
  return requestJson(
    id ? `${CALENDAR_EVENTS_URL}/${encodeURIComponent(id)}` : CALENDAR_EVENTS_URL,
    {
      method: id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    },
    "Could not save calendar event"
  );
}

export async function deleteCalendarEvent(id) {
  return requestJson(`${CALENDAR_EVENTS_URL}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }, "Could not delete calendar event");
}

// ==================== DOCUMENTS ====================

export async function uploadDocument(file, options = {}, onProgress) {
  const formData = new FormData();

  formData.append("file", file);
  formData.append("name", options.name || file.name);
  formData.append("category", options.category || "document");
  formData.append(
    "documentDate",
    options.documentDate || new Date().toISOString()
  );

  if (options.personId) {
    formData.append("personId", options.personId);
  }

  if (options.folderId) {
    formData.append("folderId", options.folderId);
  }

  const saved = await uploadMultipart(API_URL, "POST", formData, onProgress);
  return { ...saved, ...getManagedFileUrls(API_URL, saved._id) };
}

export async function getDocuments(personId, filters = {}) {
  const query = new URLSearchParams();
  if (personId) query.set("personId", personId);
  if (filters.search) query.set("search", filters.search);
  if (filters.type && filters.type !== "all") query.set("type", filters.type);
  const queryString = query.toString();
  const url = queryString ? `${API_URL}?${queryString}` : API_URL;
  const documents = await requestJson(url, undefined, "Could not load cloud documents");
  return documents.map((document) => ({
    ...document,
    ...getManagedFileUrls(API_URL, document._id),
  }));
}

export async function deleteDocument(id) {
  const response = await fetch(`${API_URL}/${id}`, {
    method: "DELETE",
    credentials: "include",
  });

  if (!response.ok) {
    throw new Error("Could not delete cloud document");
  }

  return response.json();
}

export async function renameDocument(id, name) {
  return requestJson(
    `${API_URL}/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    },
    "Could not rename document"
  );
}

// ==================== APPLICATIONS ====================

export async function getApplications(personId) {
  const url = personId
    ? `${APPLICATIONS_URL}?${new URLSearchParams({ personId })}`
    : APPLICATIONS_URL;
  const applications = await requestJson(url, undefined, "Could not load applications");
  return applications.map((application) => application.fileName || application.fileUrl
    ? { ...application, ...getManagedFileUrls(APPLICATIONS_URL, application._id) }
    : application);
}

export async function saveApplicationToCloud(application, file, id, onProgress) {
  const formData = new FormData();

  Object.entries(application).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      formData.append(
        key,
        typeof value === "object" ? JSON.stringify(value) : String(value)
      );
    }
  });

  if (file) {
    formData.append("file", file);
  }

  const url = id
    ? `${APPLICATIONS_URL}/${id}`
    : APPLICATIONS_URL;

  const saved = await uploadMultipart(url, id ? "PUT" : "POST", formData, onProgress);
  return {
    ...saved,
    ...(saved.fileName ? getManagedFileUrls(APPLICATIONS_URL, saved._id) : {}),
  };
}

export async function deleteApplicationFromCloud(id) {
  const response = await fetch(`${APPLICATIONS_URL}/${id}`, {
    method: "DELETE",
    credentials: "include",
  });

  if (!response.ok) {
    throw new Error("Could not delete application");
  }

  return response.json();
}

// ==================== GOVEXAM TRACKER ====================

export async function getExamsFromCloud() {
  const exams = await requestJson(EXAMS_URL, undefined, "Could not load exams");
  return exams.map(withAbsoluteExamFileUrls);
}

function withAbsoluteExamFileUrls(exam) {
  return {
    ...exam,
    ...Object.fromEntries(["hallTicket", "applicationPdf"].map((field) => {
      const file = exam[field];
      if (!file) return [field, null];
      const contentUrl = `${EXAMS_URL}/${encodeURIComponent(exam.id)}/files/${field}/content`;
      return [field, {
        ...file,
        fileUrl: contentUrl,
        downloadUrl: `${contentUrl}?disposition=attachment`,
      }];
    })),
  };
}

export async function saveExamToCloud(exam, id, onProgress) {
  const formData = new FormData();
  const { hallTicket, applicationPdf, removeHallTicket, removeApplicationPdf, ...metadata } = exam;
  formData.append("exam", JSON.stringify({ ...metadata, id: id || metadata.id }));

  for (const [field, file] of [["hallTicket", hallTicket], ["applicationPdf", applicationPdf]]) {
    if (file instanceof Blob) {
      const defaultName = field === "hallTicket" ? "hall-ticket.pdf" : "application.pdf";
      formData.append(field, file, file.name || defaultName);
    }
  }
  if (removeHallTicket) formData.append("removeHallTicket", "true");
  if (removeApplicationPdf) formData.append("removeApplicationPdf", "true");

  const url = id ? `${EXAMS_URL}/${encodeURIComponent(id)}` : EXAMS_URL;
  const saved = await uploadMultipart(url, id ? "PUT" : "POST", formData, onProgress);
  return withAbsoluteExamFileUrls(saved);
}

export async function deleteExamFromCloud(id) {
  return requestJson(`${EXAMS_URL}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }, "Could not delete the exam");
}
