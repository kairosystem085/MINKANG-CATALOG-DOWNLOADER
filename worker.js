import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "cheerio";
import archiver from "archiver";
import { createWriteStream } from "node:fs";

const UA = "Mozilla/5.0 (compatible; MinkangCatalogDownloader/1.0; +public-catalog-archiver)";
const waitIfPaused = async c => { while(c.paused && !c.stop) await delay(500); };
const hash = s => crypto.createHash("sha1").update(s).digest("hex").slice(0,16);
function abs(base, value) { try { return new URL(value,base).href; } catch { return null; } }
function imageCandidates($, base) {
  const out = new Set();
  $("img, source").each((_,el)=>{
    const e=$(el);
    for(const key of ["data-original","data-origin-src","data-src","data-lazyload","src"]) {
      const u=abs(base,e.attr(key)||""); if(u && /^https?:/.test(u) && !/avatar|logo|icon/i.test(u)) out.add(u);
    }
    const srcset=e.attr("srcset")||"";
    for(const item of srcset.split(",")) { const u=abs(base,item.trim().split(/\\s+/)[0]); if(u) out.add(u); }
  });
  return [...out].filter(u=>/\\.(jpe?g|png|webp|gif)(\\?|$)/i.test(u) || /photo|image|yupoo/i.test(u));
}
async function fetchPage(url) {
  const response=await fetch(url,{headers:{"user-agent":UA,"accept":"text/html,application/xhtml+xml"},signal:AbortSignal.timeout(25000)});
  if(response.status===401||response.status===403||response.status===429) throw new Error(`Acesso limitado pelo site (HTTP ${response.status}); o lote foi interrompido sem tentar contornar a proteção.`);
  if(!response.ok) throw new Error(`HTTP ${response.status} ao acessar ${url}`);
  return await response.text();
}
function linksFrom(html, base) {
  const $=load(html), links=[];
  $("a[href]").each((_,el)=>{ const u=abs(base,$(el).attr("href")); if(!u)return; const p=new URL(u); if(p.hostname.endsWith("yupoo.com") && !/login|sign_in|javascript/i.test(p.pathname)) links.push(u.split("#")[0]); });
  return [...new Set(links)];
}
async function zipFolder(folder, dest) {
  await new Promise((resolve,reject)=>{ const output=createWriteStream(dest), zip=archiver("zip",{zlib:{level:5}}); output.on("close",resolve);zip.on("error",reject);zip.pipe(output);zip.directory(folder,false);zip.finalize(); });
}
export async function pauseJob(id,getJobs,saveJobs){const jobs=await getJobs();const j=jobs.find(x=>x.id===id);if(j){j.status="paused";j.updatedAt=new Date().toISOString();await saveJobs(jobs);}}
export async function resumeJob(){}
export async function runJob({id,DATA,getJobs,saveJobs,controller}) {
  const update=async fn=>{const jobs=await getJobs(),j=jobs.find(x=>x.id===id);if(!j)return;fn(j);j.updatedAt=new Date().toISOString();await saveJobs(jobs);};
  const root=path.join(DATA,"jobs",id);await fs.mkdir(root,{recursive:true});
  await update(j=>{j.status="running";j.errors=[];});
  const queue=[{url:(await getJobs()).find(x=>x.id===id).url,depth:0}], seen=new Set(), albums=new Map();
  const maxPages=Number(process.env.MAX_PAGES||80), maxAlbums=Number(process.env.MAX_ALBUMS||40);
  let pages=0;
  while(queue.length && pages<maxPages && albums.size<maxAlbums) {
    await waitIfPaused(controller); if(controller.stop)break;
    const item=queue.shift(); if(seen.has(item.url))continue;seen.add(item.url);pages++;
    let html;try{html=await fetchPage(item.url);}catch(e){await update(j=>j.errors.push(e.message));if(/HTTP 401|HTTP 403|HTTP 429|Acesso limitado/.test(e.message))break;continue;}
    const $=load(html);
    const imgs=imageCandidates($,item.url);
    const pathName=new URL(item.url).pathname;
    const isAlbum=/albums|album|photos|photo/i.test(pathName) && imgs.length>0;
    if(isAlbum) albums.set(item.url,{url:item.url,title: $("title").text().trim()||pathName.split("/").filter(Boolean).at(-1)||"album",images:imgs});
    for(const link of linksFrom(html,item.url)) {
      if(seen.has(link))continue;
      const p=new URL(link);
      if(p.pathname!=="/" && (item.depth<3 || /albums|categories/i.test(p.pathname))) queue.push({url:link,depth:item.depth+1});
    }
    await update(j=>{j.pagesVisited=pages;j.albumsFound=albums.size;j.progress=Math.min(35,Math.round(pages/maxPages*35));});
    await delay(1100);
  }
  await update(j=>{j.status="downloading";j.albumsFound=albums.size;});
  let downloaded=0, albumIndex=0, batchFolder=path.join(root,"batch-01");await fs.mkdir(batchFolder,{recursive:true});
  for(const album of albums.values()) {
    await waitIfPaused(controller);if(controller.stop)break;
    albumIndex++;const folder=path.join(batchFolder,`${String(albumIndex).padStart(3,"0")}-${hash(album.url)}`);await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(path.join(folder,"album.txt"),`${album.title}\\n${album.url}\\n`);
    for(let i=0;i<album.images.length;i++){
      await waitIfPaused(controller);if(controller.stop)break;
      const url=album.images[i], ext=(new URL(url).pathname.match(/\\.(jpe?g|png|webp|gif)$/i)||[])[0]||".jpg";
      const target=path.join(folder,`${String(i+1).padStart(3,"0")}-${hash(url)}${ext}`);
      try {
        try{await fs.access(target);continue;}catch{}
        const r=await fetch(url,{headers:{"user-agent":UA,"referer":album.url},signal:AbortSignal.timeout(30000)});
        if(!r.ok)throw new Error(`imagem HTTP ${r.status}`);
        const buf=Buffer.from(await r.arrayBuffer());if(buf.length<100)throw new Error("arquivo de imagem inválido");
        await fs.writeFile(target,buf);downloaded++;
      }catch(e){await update(j=>j.errors.push(`${url}: ${e.message}`));}
      await update(j=>{j.imagesDownloaded=downloaded;j.progress=35+Math.round((albumIndex/Math.max(1,albums.size))*60);});
      await delay(500);
    }
    await fs.writeFile(path.join(folder,"album.txt"),`${album.title}\\n${album.url}\\nImagens identificadas: ${album.images.length}\\n`);
  }
  const zipName=`minkang-lote-${id.slice(0,8)}.zip`,zipPath=path.join(DATA,"zips",zipName);
  await zipFolder(batchFolder,zipPath);
  await update(j=>{j.status: j.status; j.status=controller.paused?"paused":(controller.stop?"paused":"completed");j.imagesDownloaded=downloaded;j.progress=100;j.zips=[{name:zipName,url:`/api/zips/${zipName}`}];j.report={pagesVisited:pages,albumsFound:albums.size,imagesDownloaded:downloaded,errors:j.errors.length};});
}
