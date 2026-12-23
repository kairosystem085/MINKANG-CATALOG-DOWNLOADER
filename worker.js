import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "cheerio";
import archiver from "archiver";
import { createWriteStream } from "node:fs";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36";
const waitIfPaused = async c => { while (c.paused && !c.stop) await delay(400); };
const hash = s => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
function abs(base, value) { try { return new URL(value, base).href; } catch { return null; } }

function imageCandidates($, base) {
  const found = new Set();
  $("img, source").each((_, el) => {
    const node = $(el);
    for (const key of ["data-origin-src", "data-original", "data-src", "data-lazyload", "data-ks-lazyload", "src"]) {
      const raw = node.attr(key);
      if (!raw || raw.startsWith("data:")) continue;
      const url = abs(base, raw);
      if (url && /^https?:/.test(url)) found.add(url);
    }
    const srcset = node.attr("srcset") || node.attr("data-srcset") || "";
    for (const entry of srcset.split(",")) {
      const raw = entry.trim().split(/\s+/)[0];
      const url = abs(base, raw);
      if (url && /^https?:/.test(url)) found.add(url);
    }
  });
  const og = $('meta[property="og:image"]').attr("content");
  if (og) { const url = abs(base, og); if (url) found.add(url); }
  return [...found].filter(url => {
    const u = new URL(url);
    return /\.(jpe?g|png|webp|gif|avif)(?:$|\?)/i.test(u.href) &&
      !/(avatar|logo|icon|qrcode|qr-code)/i.test(u.pathname);
  });
}

async function fetchPage(url) {
  const response = await fetch(url, {
    headers: { "user-agent": UA, "accept": "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(25000)
  });
  if ([401, 403, 429].includes(response.status)) {
    throw new Error(`Acesso limitado pelo Yupoo (HTTP ${response.status}). O lote foi interrompido sem tentar contornar a proteção.`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} ao acessar ${url}`);
  const finalUrl = new URL(response.url);
  if (!finalUrl.hostname.endsWith(".yupoo.com") && finalUrl.hostname !== "yupoo.com") {
    throw new Error("O Yupoo redirecionou para um domínio externo inesperado; coleta interrompida.");
  }
  return await response.text();
}

function linksFrom(html, base, allowedHost) {
  const $ = load(html);
  const links = new Set();
  $("a[href]").each((_, el) => {
    const url = abs(base, $(el).attr("href"));
    if (!url) return;
    const parsed = new URL(url);
    if (parsed.hostname !== allowedHost) return;
    if (/login|sign_in|javascript|undefined/i.test(parsed.pathname)) return;
    if (/\.(jpe?g|png|webp|gif|avif|pdf|zip)$/i.test(parsed.pathname)) return;
    parsed.hash = "";
    links.add(parsed.href);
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
  const allowedHost = startUrl.hostname;
  if (!allowedHost.endsWith(".yupoo.com")) throw new Error("A URL inicial não pertence a um subdomínio Yupoo válido.");

  const root = path.join(DATA, "jobs", id);
  const batchFolder = path.join(root, "batch-01");
  await fs.rm(batchFolder, { recursive: true, force: true });
  await fs.mkdir(batchFolder, { recursive: true });
  await fs.mkdir(path.join(DATA, "zips"), { recursive: true });
  await update(job => { job.status = "running"; job.progress = 0; job.pagesVisited = 0; job.albumsFound = 0; job.imagesDownloaded = 0; job.errors = []; job.zips = []; });

  const queue = [{ url: startUrl.href, depth: 0 }];
  const seen = new Set();
  const albums = new Map();
  const maxPages = Math.max(1, Number(process.env.MAX_PAGES || 80));
  const maxAlbums = Math.max(1, Number(process.env.MAX_ALBUMS || 40));
  let pages = 0;

  while (queue.length && pages < maxPages && albums.size < maxAlbums) {
    await waitIfPaused(controller);
    if (controller.stop) break;
    const item = queue.shift();
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    pages++;

    let html;
    try { html = await fetchPage(item.url); }
    catch (error) {
      await update(job => job.errors.push(error.message));
      if (/HTTP 401|HTTP 403|HTTP 429|Acesso limitado|redirecionou/i.test(error.message)) break;
      continue;
    }

    const $ = load(html);
    const images = imageCandidates($, item.url);
    const pathname = new URL(item.url).pathname;
    const albumLike = /\/(albums?|album|photos?|photo)\//i.test(pathname);
    if (albumLike && images.length) {
      albums.set(item.url, {
        url: item.url,
        title: $("title").first().text().trim() || pathname.split("/").filter(Boolean).at(-1) || "album",
        images
      });
    }

    for (const link of linksFrom(html, item.url, allowedHost)) {
      if (seen.has(link)) continue;
      const parsed = new URL(link);
      const isAlbumLink = /\/(albums?|album|photos?|photo)\//i.test(parsed.pathname);
      if (isAlbumLink || item.depth < 4) queue.push({ url: link, depth: item.depth + 1 });
    }

    await update(job => {
      job.pagesVisited = pages;
      job.albumsFound = albums.size;
      job.progress = Math.min(30, Math.round((pages / maxPages) * 30));
    });
    await delay(900);
  }

  if (controller.stop) throw new Error("Lote interrompido pelo usuário.");
  if (!albums.size) {
    const detail = (await getJobs()).find(item => item.id === id)?.errors?.slice(0, 2).join(" | ");
    throw new Error("Nenhum álbum público foi identificado. Nenhum ZIP foi gerado. " + (detail || "Verifique se a página da categoria está acessível e se o Yupoo carregou os links dos álbuns."));
  }

  await update(job => { job.status = "downloading"; job.albumsFound = albums.size; });
  let downloaded = 0;
  let albumIndex = 0;

  for (const album of albums.values()) {
    await waitIfPaused(controller);
    if (controller.stop) break;
    albumIndex++;
    const folder = path.join(batchFolder, `${String(albumIndex).padStart(3, "0")}-${hash(album.url)}`);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "album.txt"), `${album.title}\n${album.url}\n`);

    for (let index = 0; index < album.images.length; index++) {
      await waitIfPaused(controller);
      if (controller.stop) break;
      const imageUrl = album.images[index];
      const pathname = new URL(imageUrl).pathname;
      const extension = (pathname.match(/\.(jpe?g|png|webp|gif|avif)$/i) || [])[0] || ".jpg";
      const target = path.join(folder, `${String(index + 1).padStart(3, "0")}-${hash(imageUrl)}${extension}`);
      try {
        const response = await fetch(imageUrl, {
          headers: { "user-agent": UA, "referer": album.url },
          signal: AbortSignal.timeout(30000)
        });
        if (!response.ok) throw new Error(`imagem HTTP ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length < 100) throw new Error("arquivo de imagem inválido");
        await fs.writeFile(target, buffer);
        downloaded++;
      } catch (error) {
        await update(job => job.errors.push(`${imageUrl}: ${error.message}`));
      }
      await update(job => {
        job.imagesDownloaded = downloaded;
        job.progress = Math.min(95, 30 + Math.round((albumIndex / albums.size) * 65));
      });
      await delay(350);
    }
    await fs.writeFile(path.join(folder, "album.txt"), `${album.title}\n${album.url}\nImagens identificadas: ${album.images.length}\n`);
  }

  if (!downloaded) throw new Error("Os álbuns foram encontrados, mas nenhuma imagem pôde ser baixada. Nenhum ZIP vazio foi gerado.");
  const zipName = `minkang-lote-${id.slice(0, 8)}.zip`;
  const zipPath = path.join(DATA, "zips", zipName);
  await zipFolder(batchFolder, zipPath);
  const stat = await fs.stat(zipPath);
  if (stat.size < 100) throw new Error("O ZIP gerado não passou na validação de tamanho; arquivo descartado.");
  await update(job => {
    job.status = controller.paused || controller.stop ? "paused" : "completed";
    job.imagesDownloaded = downloaded;
    job.progress = controller.paused || controller.stop ? Math.min(95, job.progress) : 100;
    job.zips = [{ name: zipName, url: `/api/zips/${zipName}` }];
    job.report = { pagesVisited: pages, albumsFound: albums.size, imagesDownloaded: downloaded, zipBytes: stat.size, errors: job.errors.length };
  });
}
