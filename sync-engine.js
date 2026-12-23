import crypto from "node:crypto";
import { collectSearchProducts } from "./worker.js";
import { getMappings, saveMappings, getSyncState, saveSyncState, findOrCreateFolder, uploadImage } from "./drive.js";

const running = new Set();
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const monthLater = date => { const d = new Date(date); d.setMonth(d.getMonth() + 1); return d.toISOString(); };

export async function syncMapping(mappingId, reason = "manual") {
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
    let found = 0, newProducts = 0, newImages = 0, skippedImages = 0;
    const products = await collectSearchProducts(mapping.yupooUrl, async progress => {
      const all = await getMappings();
      const item = all.find(x => x.id === mappingId);
      if (item) {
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
        const response = await fetch(imageUrl, {
          headers: {
            "user-agent": "Mozilla/5.0 Chrome/131",
            referer: product.url,
            accept: "image/avif,image/webp,image/*,*/*;q=0.8"
          },
          signal: AbortSignal.timeout(30000)
        });
        if (!response.ok) throw new Error("Não foi possível baixar uma imagem do álbum " + product.id + " (HTTP " + response.status + ").");
        const mime = response.headers.get("content-type") || "image/jpeg";
        if (!mime.startsWith("image/")) throw new Error("O Yupoo retornou um arquivo que não é imagem para o álbum " + product.id + ".");
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length < 100) throw new Error("Imagem vazia recebida do álbum " + product.id + ".");
        const ext = (new URL(imageUrl).pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp)$/i) || [])[0] || ".jpg";
        // Compare actual bytes: Yupoo can expose one photograph through
        // different CDN URLs and resolution variants.
        const contentDigest = hash(bytes);
        if (known.has(contentDigest)) {
          saved.imageHashes.push(urlDigest, contentDigest);
          known.add(urlDigest);
          skippedImages++;
          uploadedImages++;
          state[mappingId] = mappingState;
          await saveSyncState(state);
          const all = await getMappings();
          const activeItem = all.find(x => x.id === mappingId);
          if (activeItem) {
            activeItem.progress = { phase:"upload", pages:products.length, productsFound:products.length, productsChecked:processedProducts, imagesFound:totalImages, imagesUploaded:uploadedImages, percent:totalImages ? Math.min(99,50+Math.round((uploadedImages/totalImages)*49)) : 99 };
            await saveMappings(all);
          }
          continue;
        }
        const productNumber = String(saved.sequence).padStart(3, "0");
        const imageNumber = String(index + 1).padStart(3, "0");
        const safeTitle = String(product.title).replace(/[<>:"/\\|?*\\x00-\\x1F]/g, " ").replace(/\\s+/g, " ").trim().slice(0, 70) || "Produto";
        const filename = productNumber + " - " + safeTitle + " - " + imageNumber + " - " + contentDigest.slice(0, 8) + ext;
        await uploadImage(clubFolderId, filename, bytes, mime);
        saved.imageHashes.push(urlDigest, contentDigest);
        known.add(urlDigest);
        known.add(contentDigest);
        newImages++;
        uploadedImages++;
        state[mappingId] = mappingState;
        await saveSyncState(state);
        const all = await getMappings();
        const activeItem = all.find(x => x.id === mappingId);
        if (activeItem) {
          activeItem.progress = { phase:"upload", pages:products.length, productsFound:products.length, productsChecked:processedProducts, imagesFound:totalImages, imagesUploaded:uploadedImages, percent:totalImages ? Math.min(99,50+Math.round((uploadedImages/totalImages)*49)) : 99 };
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
    final.lastResult = { reason, productsFound: found, newProducts, newImages, skippedImages };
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

export async function runDueMonthlySyncs() {
  const mappings = await getMappings();
  const now = Date.now();
  for (const item of mappings) {
    if (item.status !== "syncing" && (!item.nextSyncAt || new Date(item.nextSyncAt).getTime() <= now)) {
      try { await syncMapping(item.id, "monthly"); }
      catch (error) { console.error("Monthly sync failed for", item.folderName, error.message); }
    }
  }
}
