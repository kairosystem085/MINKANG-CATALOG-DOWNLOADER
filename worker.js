import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "cheerio";
import archiver from "archiver";
import { createWriteStream } from "node:fs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
const waitIfPaused = async c => { while (c.paused && !c.stop) await delay(400); };
const hash = s => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
function abs(base, value) {
  try {
    const cleaned = String(value || "").trim().replace(/^['"]|['"]$/g, "");
    if (!cleaned || cleaned.startsWith("data:") || cleaned.startsWith("javascript:")) return null;
    return new URL(cleaned.replace(/&amp;/g, "&"), base).href;
  } catch { return null; }
}
function isImageUrl(value) {
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    const knownImageHost = /(^|\.)photo\.yupoo\.com$/.test(host) || /(^|\.)(yupoo|alicdn|alicdn\.com|alicdn\.net|qpic\.cn)$/.test(host);
    const imageExtension = /\.(jpe?g|png|webp|gif|avif|bmp|heic?)(?:$)/i.test(path);
    return (knownImageHost || imageExtension) &&
      !/(avatar|logo|icon|qrcode|qr-code|default|placeholder)/i.test(path);
  } catch { return false; }
}
function imageCandidates($, base) {
  const found = new Set();
  const attrs = ["data-origin-src","data-original","data-src","data-lazyload","data-ks-lazyload","data-ks-lazy-load","data-url","data-image","data-img","original","src","href"];
  $("img, source, [data-origin-src], [data-original], [data-src], [data-url], [style]").each((_, el) => {
    const node = $(el);
    for (const key of attrs) {
      const url = abs(base, node.attr(key));
      if (url && isImageUrl(url)) found.add(url);
    }
    for (const key of ["srcset","data-srcset","data-lazy-srcset"]) {
      const set = node.attr(key) || "";
      for (const entry of set.split(",")) {
        const url = abs(base, entry.trim().split(/\s+/)[0]);
        if (url && isImageUrl(url)) found.add(url);
      }
    }
    const style = node.attr("style") || "";
    for (const match of style.matchAll(/url\((['"]?)(.*?)\1\)/gi)) {
      const url = abs(base, match[2]);
      if (url && isImageUrl(url)) found.add(url);
    }
  });
  for (const script of $("script").toArray()) {
    const content = $(script).html() || "";
    const matches = content.match(/https?:\\?\/\\?\/[^\s"'<>\\]+/g) || [];
    for (let raw of matches) {
      raw = raw.replace(/\\\//g, "/").replace(/[),;]+$/, "");
      const url = abs(base, raw);
      if (url && isImageUrl(url)) found.add(url);
    }
  }
  const og = $('meta[property="og:image"], meta[name="twitter:image"]').attr("content");
  const ogUrl = abs(base, og);
  if (ogUrl && isImageUrl(ogUrl)) found.add(ogUrl);
  return [...found];
}
async function fetchPage(url) {
  const response = await fetch(url, {
    headers: { "user-agent": UA, "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    signal: AbortSignal.timeout(30000)
  });
  if ([401,403,429].includes(response.status)) {
    throw new Error(`Acesso limitado pelo Yupoo (HTTP ${response.status}). O lote foi interrompido sem tentar contornar a proteção.`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} ao acessar ${url}`);
  const finalUrl = new URL(response.url);
  if (!finalUrl.hostname.endsWith(".yupoo.com") && finalUrl.hostname !== "yupoo.com") {
    throw new Error("O Yupoo redirecionou para um domínio externo inesperado; coleta interrompida.");
  }
  return await response.text();
}
function isAlbumPath(pathname) {
  return /^\/albums?\/[^/]+/i.test(pathname) || /^\/photos\/[^/]+\/albums?\/[^/]+/i.test(pathname);
}
function isCatalogPath(pathname) {
  return /^\/(categories|albums)(\/|$)/i.test(pathname) || /^\/photos\/[^/]+\/albums\/?$/i.test(pathname);
}
function linksFrom(html, base, allowedHost) {
  const $ = load(html);
  const links = new Set();
  $("a[href]").each((_, el) => {
    const url = abs(base, $(el).attr("href"));
    if (!url) return;
    const parsed = new URL(url);
    if (parsed.hostname !== allowedHost) return;
    if (/login|sign_in|undefined/i.test(parsed.pathname)) return;
    if (/\.(jpe?g|png|webp|gif|avif|bmp|pdf|zip)$/i.test(parsed.pathname)) return;
    parsed.hash = "";
    if (isAlbumPath(parsed.pathname) || isCatalogPath(parsed.pathname) ||
        /[?&](page|p)=\d+/i.test(parsed.search)) links.add(parsed.href);
  });
  return [...links];
}
async function zipFolder(folder, destination) {
  await new Promise((resolve, reject) => {
    const output = createWriteStream(destination);
    const zip = archiver("zip", { zlib: { level: 5 } });
    output.on("close", resolve);
    output.on("error", reject);
    zip.on("error", reject);
    zip.pipe(output);
    zip.directory(folder, false);
    zip.finalize();
  });
}
export async function pauseJob(id, getJobs, saveJobs) {
  const jobs = await getJobs();
  const job = jobs.find(item => item.id === id);
  if (job) { job.status = "paused"; job.updatedAt = new Date().toISOString(); await saveJobs(jobs); }
}
export async function resumeJob() {}

export async function runJob({ id, DATA, getJobs, saveJobs, controller }) {
  const update = async fn => {
    const jobs = await getJobs();
    const job = jobs.find(item => item.id === id);
    if (!job) return;
    fn(job);
    job.updatedAt = new Date().toISOString();
    await saveJobs(jobs);
  };
  const jobAtStart = (await getJobs()).find(item => item.id === id);
  if (!jobAtStart) throw new Error("Lote não encontrado.");
  const startUrl = new URL(jobAtStart.url);
  const allowedHost = startUrl.hostname.toLowerCase();
  if (!allowedHost.endsWith(".yupoo.com") || allowedHost.includes("undefined")) throw new Error("A URL inicial não pertence a um endereço Yupoo válido.");
  const root = path.join(DATA, "jobs", id);
  const batchFolder = path.join(root, "batch-01");
  await fs.rm(batchFolder, { recursive: true, force: true });
  await fs.mkdir(batchFolder, { recursive: true });
  await fs.mkdir(path.join(DATA, "zips"), { recursive: true });
  await update(job => {
    job.status = "mapping"; job.progress = 0; job.pagesVisited = 0;
    job.albumsFound = 0; job.imagesFound = 0; job.imagesDownloaded = 0;
    job.errors = []; job.zips = []; job.currentPage = startUrl.href;
  });

  const queue = [{ url: startUrl.href, depth: 0 }];
  const seen = new Set();
  const albums = new Map();
  const maxPages = Math.max(1, Number(process.env.MAX_PAGES || 80));
  const maxAlbums = Math.max(1, Number(process.env.MAX_ALBUMS || 40));
  let pages = 0;
  let imagesFound = 0;

  while (queue.length && pages < maxPages && albums.size < maxAlbums) {
    await waitIfPaused(controller);
    if (controller.stop) break;
    const item = queue.shift();
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    pages++;
    await update(job => { job.currentPage = item.url; job.pagesVisited = pages; });
    let html;
    try { html = await fetchPage(item.url); }
    catch (error) {
      await update(job => job.errors.push(error.message));
      if (/HTTP 401|HTTP 403|HTTP 429|Acesso limitado|redirecionou/i.test(error.message)) break;
      continue;
    }
    const $ = load(html);
    const pageUrl = new URL(item.url);
    const images = imageCandidates($, item.url);
    const albumLike = isAlbumPath(pageUrl.pathname);
    if (albumLike) {
      const key = item.url.replace(/#.*$/, "");
      const existing = albums.get(key);
      const merged = [...new Set([...(existing?.images || []), ...images])];
      albums.set(key, {
        url: key,
        title: $("title").first().text().trim() || $("h1").first().text().trim() || pageUrl.pathname.split("/").filter(Boolean).at(-1) || "album",
        images: merged
      });
      imagesFound = [...albums.values()].reduce((sum, album) => sum + album.images.length, 0);
    }
    for (const link of linksFrom(html, item.url, allowedHost)) {
      if (!seen.has(link)) queue.push({ url: link, depth: item.depth + 1 });
    }
    await update(job => {
      job.pagesVisited = pages;
      job.albumsFound = albums.size;
      job.imagesFound = imagesFound;
      job.progress = Math.min(30, Math.round((pages / maxPages) * 30));
    });
    await delay(700);
  }
  if (controller.stop) throw new Error("Lote interrompido pelo usuário.");
  const albumsWithImages = [...albums.values()].filter(album => album.images.length > 0);
  if (!albums.size || !albumsWithImages.length) {
    const detail = (await getJobs()).find(item => item.id === id)?.errors?.slice(0, 3).join(" | ");
    throw new Error("O mapeamento não encontrou álbuns com imagens públicas. Nenhum ZIP foi criado. " +
      (detail || `Páginas analisadas: ${pages}; álbuns identificados: ${albums.size}; imagens identificadas: ${imagesFound}. Confira se o Yupoo mudou a estrutura da página ou se o conteúdo exige acesso.`));
  }
  await update(job => { job.status = "downloading"; job.albumsFound = albumsWithImages.length; });
  let downloaded = 0;
  let albumIndex = 0;
  for (const album of albumsWithImages) {
    await waitIfPaused(controller);
    if (controller.stop) break;
    albumIndex++;
    const folder = path.join(batchFolder, `${String(albumIndex).padStart(3,"0")}-${hash(album.url)}`);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "album.txt"), `${album.title}\n${album.url}\n`);
    for (let index = 0; index < album.images.length; index++) {
      await waitIfPaused(controller);
      if (controller.stop) break;
      const imageUrl = album.images[index];
      const pathname = new URL(imageUrl).pathname;
      const extMatch = pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp|heic?)$/i);
      const target = path.join(folder, `${String(index + 1).padStart(3,"0")}-${hash(imageUrl)}${extMatch ? "." + extMatch[1].toLowerCase() : ".jpg"}`);
      try {
        const response = await fetch(imageUrl, {
          headers: { "user-agent": UA, "referer": album.url, "accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" },
          signal: AbortSignal.timeout(30000)
        });
        if (!response.ok) throw new Error(`imagem HTTP ${response.status}`);
        const type = response.headers.get("content-type") || "";
        if (!type.startsWith("image/")) throw new Error(`resposta não é imagem (${type || "tipo desconhecido"})`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length < 100) throw new Error("arquivo de imagem inválido");
        await fs.writeFile(target, buffer);
        downloaded++;
      } catch (error) {
        await update(job => job.errors.push(`${imageUrl}: ${error.message}`));
      }
      await update(job => {
        job.imagesDownloaded = downloaded;
        job.progress = Math.min(95, 30 + Math.round((albumIndex / albumsWithImages.length) * 65));
      });
      await delay(300);
    }
    await fs.writeFile(path.join(folder, "album.txt"), `${album.title}\n${album.url}\nImagens identificadas: ${album.images.length}\n`);
  }
  if (controller.stop) throw new Error("Lote interrompido pelo usuário.");
  if (!downloaded) throw new Error("Álbuns foram encontrados, mas nenhuma imagem foi baixada com sucesso. Nenhum ZIP foi gerado.");
  const zipName = `minkang-lote-${id.slice(0,8)}.zip`;
  const zipPath = path.join(DATA, "zips", zipName);
  await zipFolder(batchFolder, zipPath);
  const stat = await fs.stat(zipPath);
  if (stat.size < 100) { await fs.rm(zipPath, {force:true}); throw new Error("ZIP não passou na validação de tamanho; arquivo descartado."); }
  await update(job => {
    job.status = "completed"; job.imagesDownloaded = downloaded; job.progress = 100;
    job.zips = [{ name: zipName, url: `/api/zips/${zipName}` }];
    job.report = { pagesVisited: pages, albumsFound: albumsWithImages.length, imagesFound, imagesDownloaded: downloaded, zipBytes: stat.size, errors: job.errors.length };
  });
}
