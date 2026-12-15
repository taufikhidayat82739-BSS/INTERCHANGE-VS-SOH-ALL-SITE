export interface Env {
  ASSETS: Fetcher;
  DRIVE_FOLDER_ID: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  SYNC_API_KEY?: string;
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime: string;
  webViewLink?: string;
}

interface DriveManifest {
  folderId: string;
  syncedAt: string;
  roles: {
    interchange: DriveFileItem | null;
    soh: DriveFileItem | null;
    brand: DriveFileItem | null;
  };
  allFiles: DriveFileItem[];
}

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const GSHEET_MIME = "application/vnd.google-apps.spreadsheet";

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function getAuthMode(env: Env): "service_account" | "oauth_refresh" | "none" {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON && env.GOOGLE_SERVICE_ACCOUNT_JSON.trim().length > 0) {
    return "service_account";
  }
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN) {
    return "oauth_refresh";
  }
  return "none";
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getGoogleAccessToken(env: Env): Promise<string> {
  const mode = getAuthMode(env);

  if (mode === "service_account" && env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) as ServiceAccountKey;
    if (!sa.client_email || !sa.private_key) {
      throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.");
    }

    const now = Math.floor(Date.now() / 1000);
    const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iss: sa.client_email,
        scope: DRIVE_SCOPE,
        aud: tokenUri,
        iat: now,
        exp: now + 3600,
      })
    );
    const signingInput = `${header}.${payload}`;
    const keyData = pemToArrayBuffer(sa.private_key);
    const cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      keyData,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      new TextEncoder().encode(signingInput)
    );
    const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;

    const tokenRes = await fetch(tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });
    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Google Service Account token error (${tokenRes.status}): ${errText}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token: string };
    return tokenJson.access_token;
  }

  if (mode === "oauth_refresh") {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID!,
        client_secret: env.GOOGLE_CLIENT_SECRET!,
        refresh_token: env.GOOGLE_REFRESH_TOKEN!,
        grant_type: "refresh_token",
      }),
    });
    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Google OAuth refresh error (${tokenRes.status}): ${errText}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token: string };
    return tokenJson.access_token;
  }

  throw new Error(
    "Google Drive credentials are not configured. Set GOOGLE_SERVICE_ACCOUNT_JSON or OAuth refresh token secrets."
  );
}

function classifyDriveFiles(folderId: string, files: DriveFileItem[]): DriveManifest {
  const isSpreadsheetOrExcel = (f: DriveFileItem): boolean => {
    const n = f.name.toLowerCase();
    return (
      f.mimeType === GSHEET_MIME ||
      f.mimeType === XLSX_MIME ||
      n.endsWith(".xlsx") ||
      n.endsWith(".xls") ||
      n.endsWith(".csv")
    );
  };

  const candidates = files.filter(isSpreadsheetOrExcel);
  const pickFirst = (predicate: (f: DriveFileItem) => boolean): DriveFileItem | null =>
    candidates.find(predicate) ?? null;

  return {
    folderId,
    syncedAt: new Date().toISOString(),
    roles: {
      interchange: pickFirst((f) => f.name.toLowerCase().includes("interchange")),
      soh: pickFirst((f) => {
        const n = f.name.toLowerCase();
        return n.includes("mb52") || n.includes("soh");
      }),
      brand: pickFirst((f) => f.name.toLowerCase().includes("brand")),
    },
    allFiles: candidates,
  };
}

function resolveFolderId(url: URL, env: Env): string {
  const param = url.searchParams.get("folderId")?.trim();
  if (param && /^[a-zA-Z0-9_-]{10,100}$/.test(param)) {
    return param;
  }
  return env.DRIVE_FOLDER_ID;
}

async function fetchDriveManifest(
  folderId: string,
  accessToken: string,
  bypassCache: boolean
): Promise<DriveManifest> {
  const cache = caches.default;
  const cacheKey = new Request(`https://drive-manifest.internal/${folderId}`);
  if (!bypassCache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return (await cached.json()) as DriveManifest;
    }
  }

  const q = `'${folderId}' in parents and trashed = false`;
  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("q", q);
  url.searchParams.set("orderBy", "modifiedTime desc");
  url.searchParams.set("pageSize", "100");
  url.searchParams.set("fields", "files(id,name,mimeType,size,modifiedTime,webViewLink)");
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Drive list error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { files?: DriveFileItem[] };
  const manifest = classifyDriveFiles(folderId, data.files ?? []);

  await cache.put(
    cacheKey,
    new Response(JSON.stringify(manifest), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=60",
      },
    })
  );

  return manifest;
}

async function timingSafeSecretMatch(provided: string | null, expected: string): Promise<boolean> {
  if (!provided) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      const authMode = getAuthMode(env);
      return jsonResponse({
        ok: true,
        folderId: env.DRIVE_FOLDER_ID,
        authConfigured: authMode !== "none",
        authMode,
        timestamp: new Date().toISOString(),
      });
    }

    if (url.pathname === "/api/drive/manifest" && request.method === "GET") {
      try {
        const bypassCache = url.searchParams.get("fresh") === "1";
        const folderId = resolveFolderId(url, env);
        const accessToken = await getGoogleAccessToken(env);
        const manifest = await fetchDriveManifest(folderId, accessToken, bypassCache);
        return jsonResponse(manifest);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown Drive error";
        console.error(JSON.stringify({ event: "drive_manifest_error", message }));
        return jsonResponse({ error: message, authConfigured: getAuthMode(env) !== "none" }, 500);
      }
    }

    if (url.pathname.startsWith("/api/drive/file/") && request.method === "GET") {
      try {
        const fileId = decodeURIComponent(url.pathname.slice("/api/drive/file/".length)).trim();
        if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
          return jsonResponse({ error: "Invalid file ID" }, 400);
        }

        const folderId = resolveFolderId(url, env);
        const accessToken = await getGoogleAccessToken(env);
        const manifest = await fetchDriveManifest(folderId, accessToken, false);
        const target = manifest.allFiles.find((f) => f.id === fileId);
        if (!target) {
          return jsonResponse({ error: "File not found in configured Drive folder" }, 404);
        }

        const cache = caches.default;
        const cacheKey = new Request(
          `https://drive-file.internal/${target.id}?v=${encodeURIComponent(target.modifiedTime)}`
        );
        const cached = await cache.match(cacheKey);
        if (cached) {
          return cached;
        }

        const driveUrl =
          target.mimeType === GSHEET_MIME
            ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(target.id)}/export?mimeType=${encodeURIComponent(XLSX_MIME)}`
            : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(target.id)}?alt=media&supportsAllDrives=true`;

        const driveRes = await fetch(driveUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!driveRes.ok || !driveRes.body) {
          const errText = await driveRes.text();
          throw new Error(`Google Drive download error (${driveRes.status}): ${errText}`);
        }

        const [streamForClient, streamForCache] = driveRes.body.tee();
        const headers = new Headers({
          "Content-Type": XLSX_MIME,
          "Content-Disposition": `inline; filename="${target.name.replace(/"/g, "")}"`,
          "Cache-Control": "public, max-age=300",
          "X-Drive-Modified": target.modifiedTime,
        });

        ctx.waitUntil(cache.put(cacheKey, new Response(streamForCache, { status: 200, headers })));
        return new Response(streamForClient, { status: 200, headers });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown Drive file error";
        console.error(JSON.stringify({ event: "drive_file_error", message }));
        return jsonResponse({ error: message }, 500);
      }
    }

    if (url.pathname === "/api/drive/upload" && request.method === "POST") {
      try {
        if (env.SYNC_API_KEY) {
          const ok = await timingSafeSecretMatch(request.headers.get("X-Sync-Key"), env.SYNC_API_KEY);
          if (!ok) {
            return jsonResponse({ error: "Unauthorized" }, 401);
          }
        }

        const formData = await request.formData();
        const file = formData.get("file") as (Blob & { name?: string }) | string | null;
        if (!file || typeof file === "string") {
          return jsonResponse({ error: "Missing 'file' field in multipart form" }, 400);
        }

        const fileName = (formData.get("fileName")?.toString() || file.name || "Interchange_SOH_Report.xlsx").trim();
        const folderId = resolveFolderId(url, env);
        const accessToken = await getGoogleAccessToken(env);

        const metadata = {
          name: fileName,
          parents: [folderId],
        };
        const uploadForm = new FormData();
        uploadForm.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
        uploadForm.append("file", file, fileName);

        const uploadRes = await fetch(
          "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,modifiedTime,webViewLink",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${accessToken}` },
            body: uploadForm,
          }
        );

        if (!uploadRes.ok) {
          const errText = await uploadRes.text();
          throw new Error(`Google Drive upload error (${uploadRes.status}): ${errText}`);
        }

        const uploaded = await uploadRes.json();
        ctx.waitUntil(caches.default.delete(new Request(`https://drive-manifest.internal/${folderId}`)));
        return jsonResponse({ ok: true, file: uploaded }, 201);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown Drive upload error";
        console.error(JSON.stringify({ event: "drive_upload_error", message }));
        return jsonResponse({ error: message }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
