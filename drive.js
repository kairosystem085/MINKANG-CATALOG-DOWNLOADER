import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR || path.join(BASE_DIR, "data");
const AUTH_FILE = path.join(DATA, "google-auth.json");
const API = "https://www.googleapis.com/drive/v3";

async function readJson(file, fallback) {
  try { return JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8")); }
  catch { return fallback; }
}
async function writeJson(file, value) {
  const fs = await import("node:fs/promises");
  await fs.mkdir(DATA, { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}
export function googleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.APP_BASE_URL);
}
export function googleAuthUrl(state) {
  const redirect = process.env.APP_BASE_URL.replace(/\/$/, "") + "/api/google/callback";
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirect,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.metadata.readonly",
    access_type: "offline",
    prompt: "consent",
    state
  });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + q.toString();
}
export async function saveGoogleTokens(tokens) {
  const previous = await readJson(AUTH_FILE, {});
  await writeJson(AUTH_FILE, { ...previous, ...tokens, savedAt: new Date().toISOString() });
}
export async function googleConnected() {
  const a = await readJson(AUTH_FILE, {});
  return Boolean(a.refresh_token || (a.access_token && a.expiry_date > Date.now()));
}
async function accessToken() {
  const auth = await readJson(AUTH_FILE, {});
  if (auth.access_token && auth.expiry_date && auth.expiry_date > Date.now() + 60000) return auth.access_token;
  if (!auth.refresh_token) throw new Error("Conecte o Google Drive antes de sincronizar.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: auth.refresh_token,
      grant_type: "refresh_token"
    })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error_description || data.error || "Não foi possível renovar a autorização do Google.");
  await saveGoogleTokens({ access_token: data.access_token, expiry_date: Date.now() + (data.expires_in || 3600) * 1000 });
  return data.access_token;
}
async function driveFetch(url, options = {}) {
  const token = await accessToken();
  const r = await fetch(url, { ...options, headers: { Authorization: "Bearer " + token, ...(options.headers || {}) } });
  if (!r.ok) {
    const body = await r.text();
    throw new Error("Google Drive: " + r.status + " " + body.slice(0, 400));
  }
  return r;
}
const esc = s => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
export async function findOrCreateFolder(name, parentId) {
  const q = ["mimeType='application/vnd.google-apps.folder'", "trashed=false", "name='" + esc(name) + "'", parentId ? "'" + parentId + "' in parents" : null].filter(Boolean).join(" and ");
  const url = API + "/files?q=" + encodeURIComponent(q) + "&fields=files(id,name,mimeType,parents)&pageSize=100";
  const data = await (await driveFetch(url)).json();
  if (data.files?.length) return data.files[0].id;
  const created = await (await driveFetch(API + "/files?fields=id,name", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", ...(parentId ? { parents: [parentId] } : {}) })
  })).json();
  return created.id;
}
export async function uploadImage(folderId, filename, bytes, mimeType) {
  const boundary = "minkang_" + crypto.randomBytes(12).toString("hex");
  const meta = JSON.stringify({ name: filename, parents: [folderId] });
  const head = Buffer.from("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta + "\r\n--" + boundary + "\r\nContent-Type: " + mimeType + "\r\n\r\n");
  const tail = Buffer.from("\r\n--" + boundary + "--");
  const body = Buffer.concat([head, bytes, tail]);
  await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name", {
    method: "POST", headers: { "content-type": "multipart/related; boundary=" + boundary }, body
  });
}
export async function getSyncState() { return readJson(path.join(DATA, "drive-sync-state.json"), {}); }
export async function saveSyncState(state) { return writeJson(path.join(DATA, "drive-sync-state.json"), state); }
export async function getMappings() { return readJson(path.join(DATA, "drive-mappings.json"), []); }
export async function saveMappings(items) { return writeJson(path.join(DATA, "drive-mappings.json"), items); }
export async function getRootFolderId() { return findOrCreateFolder("MINKANG - CATÁLOGO"); }


export async function listDriveFolders(parentId = "root") {
 const safeParent=String(parentId||"root").replace(/\\/g,"\\\\").replace(/'/g,"\\'");
 const q=["mimeType='application/vnd.google-apps.folder'","trashed=false","'"+safeParent+"' in parents"].join(" and ");
 const params=new URLSearchParams({q,fields:"nextPageToken,files(id,name,mimeType,parents)",pageSize:"100",orderBy:"name"});
 const data=await (await driveFetch(API+"/files?"+params.toString())).json();
 return data.files||[];
}
export async function getPickerToken() { return accessToken(); }
