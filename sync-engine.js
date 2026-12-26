import crypto from "node:crypto";
import { collectSearchProducts } from "./worker.js";
import { getMappings, saveMappings, getSyncState, saveSyncState, findOrCreateFolder, uploadImage } from "./drive.js";

const running = new Set();
const queued = new Set();
let syncQueue = Promise.resolve();
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const monthLater = date => { const d = new Date(date); d.setMonth(d.getMonth() + 1); return d.toISOString(); };

const transientNetworkError = error => {
  const message = String(error?.cause?.message || error?.message || error);
  return /fetch failed|terminated|ECONNRESET|ETIMEDOUT|UND_ERR|socket|network|aborted|EAI_AGAIN|ECONNREFUSED/i.test(message)
    || error?.name === "TimeoutError" || error?.name === "AbortError";
};
async function fetchYupooImage(url, productUrl) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
          referer: productUrl,
          accept: "image/avif,image/webp,image/*,*/*;q=0.8",
          "cache-control": "no-cache"
        },
        signal: AbortSignal.timeout(60000)
      });
      if ([500, 502, 503, 504].includes(response.status) && attempt < 5) {
        await response.body?.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve, attempt * 2000));
        continue;
      }
      if (!response.ok) throw new Error("HTTP " + response.status + " ao baixar imagem do Yupoo.");
      return response;
    } catch (error) {
      lastError = error;
      if (!transientNetworkError(error) || attempt === 5) break;
      await new Promise(resolve => setTimeout(resolve, attempt * 2500));
    }
  }
  throw new Error("Falha de conexão ao baixar imagem do álbum após 5 tentativas: " + (lastError?.cause?.message || lastError?.message || lastError));
}

async function performSyncMapping(mappingId, reason = "manual") {
  if (running.has(mappingId)) throw new Error("Esta pasta já está sendo sincronizada.");
  running.add(mappingId);
  try {
    let mappings = await getMappings();
    const mapping = mappings.find(x => x.id === mappingId);
    if (!mapping) throw new Error("Sincronização não encontrada.");
    mapping.status = "syncing";
    mapping.lastStartedAt = new Date().toISOString();
    mapping.lastReason = reason;
    mapping.lastError = null;
    await saveMappings(mappings);

    if (!mapping.driveFolderId) throw new Error("Esta sincronização ainda não tem uma pasta do Google Drive selecionada. Remova e cadastre novamente escolhendo a pasta.");
    const clubFolderId = mapping.driveFolderId;
    mappings = await getMappings();
    const current = mappings.find(x => x.id === mappingId);
    Object.assign(current, { driveFolderId: clubFolderId, status: "syncing" });
    await saveMappings(mappings);

    const state = await getSyncState();
    const mappingState = state[mappingId] || { products: {} };
    let found = 0, newProducts = 0, newImages = 0, skippedImages = 0, failedImages = 0;
    const imageWarnings = [], collectionWarnings = [];
    const products = await collectSearchProducts(mapping.yupooUrl, async progress => {
      const all = await getMappings();
      const item = all.find(x => x.id === mappingId);
      if (item) {
        if (progress.warning) {
          collectionWarnings.push(String(progress.warning));
          console.warn("Yupoo item skipped:", progress.warning);
        }
        const total = Math.max(1, Number(progress.productsFound || 0));
        const checked = Number(progress.productsChecked || 0);
        item.progress = { ...progress, percent: progress.phase === "search" ? 5 : Math.min(48, 10 + Math.round((checked / total) * 38)), imagesUploaded: 0 };
        await saveMappings(all);
      }
    });
    found = products.length;
    let sequence = Object.keys(mappingState.products).length;
    const totalImages = products.reduce((count, product) => count + product.images.length, 0);
    let uploadedImages = 0, processedProducts = 0;
    for (const product of products) {
      const key = String(product.id);
      let saved = mappingState.products[key];
      if (!saved) {
        sequence++;
        saved = mappingState.products[key] = {
          sequence,
          title: product.title,
          imageHashes: [],
          rootFolderId: clubFolderId
        };
        newProducts++;
      }
      // All photos go directly into the one selected Drive folder. If this
      // product was previously stored in its own subfolder, re-upload its
      // images to the root folder; never delete the old files.
      if (saved.rootFolderId !== clubFolderId) {
        saved.imageHashes = [];
        saved.rootFolderId = clubFolderId;
      }
      if (!saved.sequence) saved.sequence = ++sequence;
      saved.title = product.title;
      const known = new Set(saved.imageHashes || []);
      processedProducts++;
      for (let index = 0; index < product.images.length; index++) {
        const imageUrl = product.images[index];
        const urlDigest = hash(imageUrl);
        if (known.has(urlDigest)) {
          skippedImages++;
          uploadedImages++;
          const all = await getMappings();
          const activeItem = all.find(x => x.id === mappingId);
          if (activeItem) {
            activeItem.progress = { phase:"upload", pages:products.length, productsFound:products.length, productsChecked:processedProducts, imagesFound:totalImages, imagesUploaded:uploadedImages, percent:totalImages ? Math.min(99,50+Math.round((uploadedImages/totalImages)*49)) : 99 };
            await saveMappings(all);
          }
          continue;
        }
        try {
          const response = await fetchYupooImage(imageUrl, product.url);
          if (!response.ok) throw new Error("HTTP " + response.status + " ao baixar imagem.");
          const mime = response.headers.get("content-type") || "image/jpeg";
          if (!mime.startsWith("image/")) throw new Error("O Yupoo retornou conteúdo que não é imagem (" + mime + ").");
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length < 100) throw new Error("Imagem vazia ou incompleta.");
          const ext = (new URL(imageUrl).pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp)$/i) || [])[0] || ".jpg";
          // Compare actual bytes: Yupoo can expose one photograph through
          // different CDN URLs and resolution variants.
          const contentDigest = hash(bytes);
          if (known.has(contentDigest)) {
            saved.imageHashes.push(urlDigest, contentDigest);
            known.add(urlDigest);
            skippedImages++;
            uploadedImages++;
          } else {
            const productNumber = String(saved.sequence).padStart(3, "0");
            const imageNumber = String(index + 1).padStart(3, "0");
            const safeTitle = String(product.title).replace(/[<>:"/\\|?*\x00-\x1F]/g, " ").replace(/\s+/g, " ").trim().slice(0, 70) || "Produto";
            const filename = productNumber + " - " + safeTitle + " - " + imageNumber + " - " + contentDigest.slice(0, 8) + ext;
            await uploadImage(clubFolderId, filename, bytes, mime);
            saved.imageHashes.push(urlDigest, contentDigest);
            known.add(urlDigest);
            known.add(contentDigest);
            newImages++;
            uploadedImages++;
          }
          state[mappingId] = mappingState;
          await saveSyncState(state);
        } catch (imageError) {
          failedImages++;
          const detail = "Produto " + (product.title || product.id) + " (álbum " + product.id + "), foto " + (index + 1) + ": " + imageError.message;
          imageWarnings.push(detail);
          console.warn("Image skipped:", detail);
          // A single unavailable photo must never stop the remaining album.
        }
        const all = await getMappings();
        const activeItem = all.find(x => x.id === mappingId);
        if (activeItem) {
          activeItem.progress = { phase:"upload", pages:products.length, productsFound:products.length, productsChecked:processedProducts, imagesFound:totalImages, imagesUploaded:uploadedImages, failedImages, warning:imageWarnings.at(-1) || null, percent:totalImages ? Math.min(99,50+Math.round((uploadedImages/totalImages)*49)) : 99 };
          await saveMappings(all);
        }
      }
    }
    state[mappingId] = mappingState;
    await saveSyncState(state);
    mappings = await getMappings();
    const final = mappings.find(x => x.id === mappingId);
    final.status = "idle";
    final.lastSyncAt = new Date().toISOString();
    final.nextSyncAt = monthLater(final.lastSyncAt);
    final.lastError = null;
    final.lastWarnings = [...collectionWarnings, ...imageWarnings].slice(0, 30);
    final.lastResult = { reason, productsFound: found, newProducts, newImages, skippedImages, failedImages, failedItems: collectionWarnings.length, imageWarnings: [...collectionWarnings, ...imageWarnings].slice(0, 30) };
    final.progress = null;
    final.history = [{ at: final.lastSyncAt, ...final.lastResult }, ...(final.history || [])].slice(0, 24);
    await saveMappings(mappings);
    return final.lastResult;
  } catch (error) {
    const mappings = await getMappings();
    const mapping = mappings.find(x => x.id === mappingId);
    if (mapping) { mapping.status = "error"; mapping.lastError = error.message; mapping.progress = null; await saveMappings(mappings); }
    throw error;
  } finally {
    running.delete(mappingId);
  }
}


export async function syncMapping(mappingId, reason = "manual") {
  if (running.has(mappingId) || queued.has(mappingId)) {
    throw new Error("Esta pasta já está sincronizando ou aguardando na fila.");
  }
  queued.add(mappingId);
  try {
    const mappings = await getMappings();
    const mapping = mappings.find(x => x.id === mappingId);
    if (!mapping) throw new Error("Sincronização não encontrada.");
    mapping.status = "queued";
    mapping.progress = { phase: "queued", percent: 0, queuePosition: queued.size };
    mapping.lastError = null;
    await saveMappings(mappings);
  } catch (error) {
    queued.delete(mappingId);
    throw error;
  }
  const task = syncQueue.then(async () => {
    queued.delete(mappingId);
    return performSyncMapping(mappingId, reason);
  });
  syncQueue = task.catch(() => {});
  return task;
}

export async function runDueMonthlySyncs() {
  const mappings = await getMappings();
  const now = Date.now();
  for (const item of mappings) {
    if (item.status !== "syncing" && item.status !== "queued" && (!item.nextSyncAt || new Date(item.nextSyncAt).getTime() <= now)) {
      try { await syncMapping(item.id, "monthly"); }
      catch (error) { console.error("Monthly sync failed for", item.folderName, error.message); }
    }
  }
}
