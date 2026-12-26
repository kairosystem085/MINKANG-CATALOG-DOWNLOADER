import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "cheerio";
import archiver from "archiver";
import { createWriteStream } from "node:fs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36";
const waitIfPaused = async c => { while (c.paused && !c.stop) await delay(300); };
const hash = s => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
const abs = (base, value) => { try { const s=String(value||"").trim().replace(/&amp;/g,"&"); return !s||s.startsWith("data:")||s.startsWith("javascript:")?null:new URL(s,base).href; } catch { return null; } };
function imageUrl(url) {
  try {
    const u=new URL(url),h=u.hostname.toLowerCase(),p=u.pathname.toLowerCase();
    if(!/(^|\.)photo\.yupoo\.com$/.test(h)) return false;
    if(!/\.(jpe?g|png|webp|gif|avif|bmp|heic?)$/i.test(p)) return false;
    return !/(avatar|logo|icon|qrcode|qr-code|placeholder|banner)/i.test(p);
  } catch { return false; }
}
function extractImages($, base) {
  const found=[],seen=new Set();
  const add=(raw)=>{
    const u=abs(base,raw);if(!u||!imageUrl(u)||seen.has(u))return;
    seen.add(u);found.push(u);
  };
  // Yupoo exposes the full-resolution image in data-origin-src. Prefer it
  // and do not sweep every page image (which includes UI and thumbnails).
  const selectors=[
    "[data-origin-src]",
    "img[data-original]",
    "img[data-src]",
    "img[data-lazyload]",
    "img[data-ks-lazyload]",
    "img[data-ks-lazy-load]"
  ];
  for(const selector of selectors){
    $(selector).each((_,el)=>{
      const n=$(el);
      const w=Number(n.attr("width")||n.attr("data-width")||0);
      const h=Number(n.attr("height")||n.attr("data-height")||0);
      if((w&&w<180)||(h&&h<120))return;
      for(const a of ["data-origin-src","data-original","data-src","data-lazyload","data-ks-lazyload","data-ks-lazy-load"]) add(n.attr(a));
    });
  }
  // Fallback only to full-size CDN images inside likely album/gallery regions.
  if(!found.length){
    const scopes=".showalbum__children,.showalbum__gallery,.album__children,.album__photos,.photo-list,.showalbum";
    const root=$(scopes).length?$(scopes):$("body");
    root.find("img[src],img[srcset]").each((_,el)=>{
      const n=$(el),src=n.attr("src")||"";
      if(!imageUrl(abs(base,src)||""))return;
      const w=Number(n.attr("width")||0),h=Number(n.attr("height")||0);
      if((w&&w<240)||(h&&h<160))return;
      add(src);
    });
  }
  return found;
}
let yupooPageQueue = Promise.resolve();
let lastYupooPageRequestAt = 0;
let yupooCooldownUntil = 0;
const YUPOO_PAGE_INTERVAL_MS = Math.max(1000, Number(process.env.YUPOO_PAGE_INTERVAL_MS || 1400));

async function getPageNow(url) {
  let lastError;
  for (let attempt=1; attempt<=4; attempt++) {
    try {
      const r=await fetch(url,{headers:{"user-agent":UA,"accept":"text/html,application/xhtml+xml,*/*;q=0.8","cache-control":"no-cache"},signal:AbortSignal.timeout(35000)});
      if ([401,403,429].includes(r.status)) {
        const limited = new Error(`Yupoo limitou o acesso (HTTP ${r.status}); coleta pausada para respeitar o limite do site.`);
        limited.status = r.status;
        if (r.status === 429) yupooCooldownUntil = Date.now() + 5 * 60 * 1000;
        throw limited;
      }
      if([500,502,503,504].includes(r.status) && attempt<4) {
        await r.body?.cancel().catch(()=>{});
        await delay(attempt*1200);
        continue;
      }
      if(!r.ok) throw new Error(`HTTP ${r.status} em ${url}`);
      const final=new URL(r.url);
      if(!final.hostname.endsWith(".yupoo.com")&&final.hostname!=="yupoo.com") throw new Error("Redirecionamento para domínio externo inesperado.");
      return await r.text();
    } catch(e) {
      lastError=e;
      const message=String(e?.message||e);
      const transient=/fetch failed|terminated|ECONNRESET|ETIMEDOUT|UND_ERR|socket|network|aborted/i.test(message) || e?.name==="TimeoutError";
      if(!transient || attempt===4) break;
      await delay(attempt*1500);
    }
  }
  const failure = new Error(`Falha ao acessar Yupoo após tentativas: ${lastError?.message||"erro de rede"} — ${url}`);
  failure.status = lastError?.status;
  throw failure;
}

async function getPage(url) {
  const request = async () => {
    const wait = Math.max(0, YUPOO_PAGE_INTERVAL_MS - (Date.now() - lastYupooPageRequestAt));
    if (wait) await delay(wait);
    if (Date.now() < yupooCooldownUntil) {
      const remaining = Math.ceil((yupooCooldownUntil - Date.now()) / 1000);
      const blocked = new Error(`Yupoo aplicou limite de acesso (HTTP 429). Coleta pausada por segurança; aguarde cerca de ${remaining} segundos antes de tentar novamente.`);
      blocked.status = 429;
      throw blocked;
    }
    lastYupooPageRequestAt = Date.now();
    return getPageNow(url);
  };
  const task = yupooPageQueue.then(request, request);
  yupooPageQueue = task.catch(() => {});
  return task;
}
function isListing(p){return /\/(categories|category|albums|album-list|photos)\/?$/i.test(p)||/\/categories\//i.test(p);}
function cleanName(value,fallback="SEM NOME"){
  const s=String(value||"").normalize("NFKC").replace(/[<>:"/\\|?*\x00-\x1F]/g," ").replace(/\s+/g," ").trim().replace(/[. ]+$/,"");
  return (s||fallback).slice(0,90);
}
function searchPageLinks($,base,host){
  const current=new URL(base),out=new Set();
  $("a[href]").each((_,el)=>{
    const u=abs(base,$(el).attr("href"));if(!u)return;
    const x=new URL(u);
    if(x.hostname!==host||x.pathname!==current.pathname||x.searchParams.get("q")!==current.searchParams.get("q"))return;
    const keys=["page","p","pageNo","page_num","pageNum","currentPage"];
    if(keys.some(k=>x.searchParams.has(k))&&x.href!==current.href){x.hash="";out.add(x.href);}
  });
  return [...out];
}
function albumId(url){
  try {
    const p=new URL(url).pathname;
    const m=p.match(/\/(?:albums?|album)\/(\d+)(?:\.html)?(?:\/|$)/i);
    return m?.[1]||null;
  } catch { return null; }
}
function isAlbum(p){return /\/(?:albums?|album)\/\d+(?:\.html)?(?:\/|$)/i.test(p);}
function internalLinks($,base,host){
  const out=new Set();
  $("a[href]").each((_,el)=>{
    const raw=$(el).attr("href"),u=abs(base,raw);if(!u)return;
    const x=new URL(u);if(x.hostname!==host)return;
    if(/\.(jpg|jpeg|png|gif|webp|avif|zip|pdf|css|js)$/i.test(x.pathname))return;
    if(/login|sign.?in|logout|register|javascript|undefined/i.test(x.pathname))return;
    if(x.pathname==="/")return;
    x.hash="";out.add(x.href);
  });
  return [...out];
}
async function makeZip(folder,dest){
  await new Promise((resolve,reject)=>{const out=createWriteStream(dest),zip=archiver("zip",{zlib:{level:5}});out.on("close",resolve);out.on("error",reject);zip.on("error",reject);zip.pipe(out);zip.directory(folder,false);zip.finalize();});
}
export async function pauseJob(id,getJobs,saveJobs){const jobs=await getJobs(),j=jobs.find(x=>x.id===id);if(j){j.status="paused";j.updatedAt=new Date().toISOString();await saveJobs(jobs);}}
export async function resumeJob(){}
export async function runJob({id,DATA,getJobs,saveJobs,controller}){
  const update=async fn=>{const jobs=await getJobs(),j=jobs.find(x=>x.id===id);if(j){fn(j);j.updatedAt=new Date().toISOString();await saveJobs(jobs);}};
  const initial=(await getJobs()).find(x=>x.id===id);if(!initial)throw new Error("Lote não encontrado.");
  const start=new URL(initial.url),host=start.hostname.toLowerCase();
  if(!host.endsWith(".yupoo.com")||host.includes("undefined"))throw new Error("URL inicial inválida: informe uma página real do Yupoo.");
  const folder=path.join(DATA,"jobs",id,"batch-01");await fs.rm(folder,{recursive:true,force:true});await fs.mkdir(folder,{recursive:true});await fs.mkdir(path.join(DATA,"zips"),{recursive:true});
  const clubName=cleanName(start.searchParams.get("q")||start.searchParams.get("keyword")||start.searchParams.get("wd")||initial.title||"CLUBE");
  const clubFolder=path.join(folder,clubName);await fs.mkdir(clubFolder,{recursive:true});
  await update(j=>{j.status="mapping";j.progress=0;j.pagesVisited=0;j.linksDiscovered=0;j.albumsFound=0;j.imagesFound=0;j.imagesDownloaded=0;j.errors=[];j.zips=[];j.currentPage=start.href;});
  const searchMode = start.pathname === "/search/album";
  const queue=[{url:start.href,depth:0}],albumQueue=[],seen=new Set(),albums=new Map(),candidateIds=new Set(),maxPages=Math.max(1,Number(process.env.MAX_PAGES||500)),maxAlbums=Math.max(1,Number(process.env.MAX_ALBUMS||5000));
  let pages=0,linksCount=0,albumLinks=0;
  while((queue.length||albumQueue.length)&&pages<maxPages&&albums.size<maxAlbums){
    await waitIfPaused(controller);if(controller.stop)break;
    // Drain listing/pagination pages before visiting product albums. This
    // prevents the first result page's album queue from starving page 2+.
    const item=queue.length?queue.shift():albumQueue.shift();if(seen.has(item.url))continue;seen.add(item.url);pages++;
    await update(j=>{j.currentPage=item.url;j.pagesVisited=pages;j.progress=Math.min(29,Math.round(pages/maxPages*29));});
    let html;try{html=await getPage(item.url);}catch(e){await update(j=>j.errors.push(e.message));if(e.status===429)throw e;if(/HTTP 401|HTTP 403|limitou|Redirecionamento/i.test(e.message))break;continue;}
    const $=load(html),p=new URL(item.url).pathname,imgs=extractImages($,item.url),id=albumId(item.url);
    const looksAlbum=Boolean(id)||isAlbum(p);
    if(looksAlbum){
      const key=item.url.split("#")[0],prev=albums.get(key);
      const title=$("meta[property='og:title']").attr("content")||$("h1").first().text().trim()||$("title").first().text().trim()||id||"album";
      albums.set(key,{url:key,id,title,images:[...new Set([...(prev?.images||[]),...imgs])]});
    }
    const currentPath = new URL(item.url).pathname;
    const isSearchPage = currentPath === "/search/album";
    // In search mode, only listing/search pages are allowed to contribute
    // candidate links. Album pages are detail pages, not discovery hubs.
    const links = (!searchMode || isSearchPage) ? internalLinks($,item.url,host) : [];
    linksCount += links.length;
    // A keyword search is already the exact scope requested by the user:
    // follow only its own pagination and album cards. Never recurse into the
    // store's category tree or related albums found inside product pages.
    // Search pagination is intentionally manual: process only the exact
    // search page supplied by the user. They can register page 2, 3, etc.
    // as separate syncs to avoid automatic pagination failures.
    if(!searchMode || isSearchPage){
      for(const link of links){
        if(seen.has(link))continue;
        const productId=albumId(link);
        if(productId){
          if(!candidateIds.has(productId)){candidateIds.add(productId);albumLinks++;albumQueue.push({url:link,depth:item.depth+1});}
        } else if(!searchMode && (/\/categories\/\d+/i.test(new URL(link).pathname)||/\/categories\/?$/i.test(new URL(link).pathname)||/\/albums\/?$/i.test(new URL(link).pathname))){
          if(!seen.has(link)&&!queue.some(q=>q.url===link))queue.push({url:link,depth:item.depth+1});
        }
      }
    }
    const imageCount=[...albums.values()].reduce((n,a)=>n+a.images.length,0);
    await update(j=>{j.pagesVisited=pages;j.linksDiscovered=linksCount;j.albumLinksFound=albumLinks;j.albumsFound=albums.size;j.imagesFound=imageCount;j.progress=Math.min(29,Math.round(pages/maxPages*29));});
    await delay(250);
  }
  if(controller.stop)throw new Error("Lote interrompido pelo usuário.");
  const usable=[...albums.values()].filter(a=>a.images.length);
  if(!usable.length){
    const errors=(await getJobs()).find(x=>x.id===id)?.errors?.slice(0,3).join(" | ");
    throw new Error(`Mapeamento sem resultados: ${pages} páginas visitadas, ${linksCount} links internos examinados, ${albumLinks} links de produto (/albums/ID) validados, ${albums.size} páginas de álbum e 0 imagens válidas. ${errors||"Nenhuma imagem pública foi reconhecida nas páginas de produto; nenhum ZIP foi criado."}`);
  }
  await update(j=>{j.status="downloading";j.albumsFound=usable.length;});
  let downloaded=0,ai=0;
  for(const album of usable){
    await waitIfPaused(controller);if(controller.stop)break;ai++;
    const productName=cleanName(album.title||album.id||("PRODUTO "+String(ai).padStart(3,"0")),"PRODUTO "+String(ai).padStart(3,"0"));
    const dir=path.join(clubFolder,String(ai).padStart(3,"0")+" - "+productName);await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,"album.txt"),`${album.title}\n${album.url}\n`);
    for(let i=0;i<album.images.length;i++){
      await waitIfPaused(controller);if(controller.stop)break;
      const src=album.images[i];try{
        const r=await fetch(src,{headers:{"user-agent":UA,"referer":album.url,"accept":"image/avif,image/webp,image/*,*/*;q=0.8"},signal:AbortSignal.timeout(25000)});
        if(!r.ok)throw new Error(`HTTP ${r.status}`);
        const type=r.headers.get("content-type")||"";if(!type.startsWith("image/"))throw new Error(`não é imagem: ${type}`);
        const b=Buffer.from(await r.arrayBuffer());if(b.length<100)throw new Error("imagem vazia");
        const ext=(new URL(src).pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp)$/i)||[])[0]||".jpg";
        await fs.writeFile(path.join(dir,`${String(i+1).padStart(3,"0")}-${hash(src)}${ext}`),b);downloaded++;
      }catch(e){await update(j=>j.errors.push(`${src}: ${e.message}`));}
      await update(j=>{j.imagesDownloaded=downloaded;j.progress=Math.min(95,29+Math.round(ai/usable.length*66));});
      await delay(250);
    }
    await fs.writeFile(path.join(dir,"album.txt"),`${album.title}\n${album.url}\nImagens identificadas: ${album.images.length}\n`);
  }
  if(controller.stop)throw new Error("Lote interrompido pelo usuário.");
  if(!downloaded)throw new Error("Álbuns encontrados, mas nenhuma imagem foi baixada; ZIP não criado.");
  const name=`minkang-lote-${id.slice(0,8)}.zip`,dest=path.join(DATA,"zips",name);await makeZip(folder,dest);
  const stat=await fs.stat(dest);if(stat.size<100){await fs.rm(dest,{force:true});throw new Error("ZIP inválido descartado.");}
  await update(j=>{j.status="completed";j.progress=100;j.imagesDownloaded=downloaded;j.zips=[{name,url:`/api/zips/${name}`}];j.report={pagesVisited:pages,linksDiscovered:linksCount,albumsFound:usable.length,imagesDownloaded:downloaded,zipBytes:stat.size};});
}


// Search-specific collector used by the Google Drive synchronizer. It deliberately
// follows only the search result pagination and album cards; it does not crawl
// unrelated categories or the whole Yupoo account.
export async function collectSearchProducts(searchUrl, onProgress = async () => {}) {
  const start = new URL(searchUrl);
  const directAlbum = /^\/albums\/\d+\/?$/i.test(start.pathname);
  const searchMode = start.pathname === "/search/album" && Boolean(start.searchParams.get("q"));
  if (start.hostname !== "minkang.x.yupoo.com" || (!directAlbum && !searchMode)) {
    throw new Error("Cole um link direto de produto /albums/ID do Yupoo.");
  }
  const host = start.hostname;
  const directId = directAlbum ? start.pathname.match(/^\/albums\/(\d+)/i)?.[1] : null;
  const albumUrls = new Map(directAlbum ? [[directId, { id: directId, url: start.href, title: "Produto " + directId }]] : []);
  let listingPages = 0;
  const maxProducts = Math.max(1, Math.min(300, Number(process.env.SEARCH_MAX_PRODUCTS || 200)));
  if (!directAlbum && albumUrls.size < maxProducts) {
    // Process exactly the URL entered by the user. Never follow pagination
    // links automatically; each search-result page is registered separately.
    const url = start.href;
    listingPages++;
    const html = await getPage(url);
    const $ = load(html);
    // A product is a visible search card: a direct /albums/ID anchor that
    // contains its own product image. Bare links elsewhere in the page
    // (menus, hidden widgets, recommendations) are deliberately ignored.
    $("a[href]").each((_, el) => {
      const anchor = $(el);
      const link = abs(url, anchor.attr("href"));
      if (!link || !anchor.find("img").length) return;
      const parsed = new URL(link);
      if (parsed.hostname !== host || !/^\/albums\/\d+\/?$/i.test(parsed.pathname)) return;
      const id = parsed.pathname.match(/^\/albums\/(\d+)/i)?.[1];
      if (!id || albumUrls.has(id) || albumUrls.size >= maxProducts) return;
      const cardImage = anchor.find("img").first();
      const imageHint = [cardImage.attr("data-origin-src"), cardImage.attr("data-original"), cardImage.attr("data-src"), cardImage.attr("src")].filter(Boolean).join(" ");
      if (!/photo\.yupoo\.com|\.(jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(imageHint)) return;
      parsed.search = "";
      parsed.searchParams.set("uid", "1");
      const titleHint = anchor.text().trim() || cardImage.attr("alt") || cardImage.attr("title") || "Produto " + id;
      albumUrls.set(id, { id, url: parsed.href, title: cleanName(titleHint, "Produto " + id) });
    });
    await onProgress({ phase: "search", pages: listingPages, productsFound: albumUrls.size, productsChecked: 0, imagesFound: 0 });
  }
  if (!albumUrls.size) throw new Error("Nenhum card de produto com imagem e link direto /albums/ID foi encontrado na busca.");
  const products = [];
  let checked = 0;
  for (const item of albumUrls.values()) {
    let albumHtml;
    try {
      albumHtml = await getPage(item.url);
    } catch (error) {
      if (error.status === 429) throw error;
      checked++;
      await onProgress({ phase: "albums", pages: listingPages, productsFound: albumUrls.size, productsChecked: checked, imagesFound: products.reduce((count, product) => count + product.images.length, 0), warning: `Álbum ${item.id}: ${error.message}` });
      await delay(150);
      continue;
    }
    const $ = load(albumHtml);
    const title = $("h1").first().text().trim()
      || $("meta[property='og:title']").attr("content")
      || $("title").first().text().trim()
      || item.title;
    // Yupoo product albums link each real photo to its own numeric page
    // (for example /47615421?uid=1). The album DOM often repeats the cover
    // image in several lazy-load attributes, so it is NOT the photo list.
    // Visit each distinct numeric photo page and take exactly one main image.
    const images = [];
    const imagePositions = new Map();
    const imageVariantRank = (url) => {
      const name = new URL(url).pathname.split("/").pop().toLowerCase();
      if (/^(small|thumb|thumbnail|tiny|square)\\./.test(name)) return 1;
      if (/^medium\\./.test(name)) return 2;
      if (/^(large|big)\\./.test(name)) return 3;
      return 4;
    };
    const imageIdentity = (url) => {
      const parsed = new URL(url);
      parsed.pathname = parsed.pathname.replace(/\/(?:small|medium|large|big|thumb|thumbnail|tiny|square)\.(jpe?g|png|webp|gif|avif|bmp)$/i, "/PHOTO.$1");
      parsed.search = "";
      parsed.hash = "";
      return parsed.href;
    };
    const addGalleryImage = (raw) => {
      const image = abs(item.url, raw);
      if (!image || !imageUrl(image)) return;
      const key = imageIdentity(image);
      const existingIndex = imagePositions.get(key);
      if (existingIndex === undefined) {
        imagePositions.set(key, images.length);
        images.push(image);
      } else if (imageVariantRank(image) > imageVariantRank(images[existingIndex])) {
        images[existingIndex] = image;
      }
    };
    const photoPages = new Map();
    // Yupoo renders gallery items as .showalbum__children.image__main
    // and stores each individual photo-page ID in data-id. These IDs are
    // not necessarily exposed as anchor hrefs, so collect them first.
    const addPhotoPageId = (rawId) => {
      const photoId = String(rawId || "").trim().match(/^\d{6,12}$/)?.[0];
      if (!photoId || photoPages.has(photoId)) return;
      const photoUrl = new URL(`/${photoId}`, `https://${host}`);
      photoUrl.searchParams.set("uid", "1");
      photoPages.set(photoId, photoUrl.href);
    };
    $(".showalbum__children[data-id], .image__main[data-id], [data-type='photo'][data-id]").each((_, el) => {
      addPhotoPageId($(el).attr("data-id"));
    });
    // Keep href discovery as a compatibility fallback for other Yupoo layouts.
    $("a[href]").each((_, el) => {
      const parsedUrl = abs(item.url, $(el).attr("href"));
      if (!parsedUrl) return;
      const photoUrl = new URL(parsedUrl);
      if (photoUrl.hostname !== host || !/^\/\d+\/?$/i.test(photoUrl.pathname)) return;
      const photoId = photoUrl.pathname.match(/^\/(\d+)/)?.[1];
      if (!photoId || photoPages.has(photoId)) return;
      photoUrl.search = "";
      photoUrl.searchParams.set("uid", "1");
      photoPages.set(photoId, photoUrl.href);
    });

    if (photoPages.size) {
      let photoIndex = 0;
      for (const [photoId, photoUrl] of photoPages) {
        photoIndex++;
        try {
          const photoHtml = await getPage(photoUrl);
          const photo$ = load(photoHtml);
          // A photo page represents one photo. Prefer its explicit social
          // preview, then its main Yupoo original/lazy image attributes.
          // On Yupoo's individual photo pages, og:image can still point to
          // the album cover (often the first photo), even when the page's
          // actual photo is different. Prefer the page's own lazy/original
          // image element; use social metadata only as a last resort.
          // The individual Yupoo photo page exposes its exact full-size
          // file through #viewer__origin_img. This is more reliable than
          // og:image, which can repeat the album cover on every photo page.
          const viewerImage = photo$(".viewer__imgwrap img").first();
          const candidates = [
            photo$("#viewer__origin_img").attr("href"),
            viewerImage.attr("data-origin-src"),
            viewerImage.attr("data-original"),
            viewerImage.attr("data-src"),
            viewerImage.attr("data-lazyload"),
            viewerImage.attr("data-ks-lazyload"),
            viewerImage.attr("data-ks-lazy-load"),
            viewerImage.attr("src"),
            photo$("[data-origin-src]").first().attr("data-origin-src"),
            photo$("img[data-original]").first().attr("data-original"),
            photo$("img[data-src]").first().attr("data-src"),
            photo$("img[data-lazyload]").first().attr("data-lazyload"),
            photo$("img[data-ks-lazyload]").first().attr("data-ks-lazyload"),
            photo$("img[data-ks-lazy-load]").first().attr("data-ks-lazy-load"),
            photo$("meta[property='og:image']").attr("content"),
            photo$("meta[name='twitter:image']").attr("content")
          ].filter(Boolean);
          let selected = null;
          for (const raw of candidates) {
            const candidate = abs(photoUrl, raw);
            if (candidate && imageUrl(candidate)) {
              selected = candidate;
              break;
            }
          }
          if (!selected) {
            const fallback = extractImages(photo$, photoUrl);
            selected = fallback[0] || null;
          }
          if (selected) addGalleryImage(selected);
          else await onProgress({
            phase: "albums", pages: listingPages, productsFound: albumUrls.size,
            productsChecked: checked, imagesFound: images.length,
            warning: `Página de foto ${photoId} não apresentou uma imagem principal.`
          });
        } catch (error) {
          if (error.status === 429) throw error;
          await onProgress({
            phase: "albums", pages: listingPages, productsFound: albumUrls.size,
            productsChecked: checked, imagesFound: images.length,
            warning: `Foto ${photoId}: ${error.message}`
          });
        }
        await onProgress({
          phase: "photo-pages", pages: listingPages, productsFound: albumUrls.size,
          productsChecked: checked, imagesFound: images.length,
          photoPagesChecked: photoIndex, photoPagesTotal: photoPages.size
        });
        await delay(120);
      }
    } else {
      // Compatibility fallback for album layouts that expose no numeric
      // photo-page links: use the gallery's own full-size image attributes.
      const gallery = $(".showalbum__children, .showalbum__gallery, .album__children, .album__photos, .photo-list, .showalbum").first();
      if (gallery.length) {
        gallery.find("[data-origin-src], img").each((_, el) => {
          const img = $(el);
          for (const attr of ["data-origin-src", "data-original", "data-src", "data-lazyload", "data-ks-lazyload", "data-ks-lazy-load", "src"]) {
            const raw = img.attr(attr);
            if (raw) addGalleryImage(raw);
          }
        });
      }
      if (!images.length) {
        for (const image of extractImages($, item.url)) addGalleryImage(image);
      }
    }
    checked++;
    products.push({ ...item, title: cleanName(title, item.title), images });
    await onProgress({
      phase: "albums",
      pages: listingPages,
      productsFound: albumUrls.size,
      productsChecked: checked,
      imagesFound: products.reduce((count, product) => count + product.images.length, 0)
    });
    await delay(150);
  }
  return products;
}
