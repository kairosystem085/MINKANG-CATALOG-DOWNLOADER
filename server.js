import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { runJob, pauseJob, resumeJob } from "./worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR || path.join(__dirname, "data");
const PORT = Number(process.env.PORT || 3000);
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));
await fs.mkdir(DATA, { recursive: true });
await fs.mkdir(path.join(DATA, "jobs"), { recursive: true });
await fs.mkdir(path.join(DATA, "zips"), { recursive: true });

const file = path.join(DATA, "jobs.json");
async function readJobs() { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return []; } }
async function writeJobs(jobs) { await fs.writeFile(file, JSON.stringify(jobs, null, 2)); }
const active = new Map();
app.get("/api/health", (_req,res) => res.json({ ok:true, app:"MINKANG Catalog Downloader" }));
app.get("/api/jobs", async (_req,res) => res.json(await readJobs()));
app.post("/api/jobs", async (req,res) => {
  const url = String(req.body?.url || "").trim();
  let parsed;
  try { parsed = new URL(url); } catch { return res.status(400).json({error:"Informe uma URL válida do Yupoo."}); }
  if (parsed.hostname !== "minkang.x.yupoo.com" && !parsed.hostname.endsWith(".yupoo.com")) return res.status(400).json({error:"Por segurança, use uma URL do domínio Yupoo."});
  const jobs = await readJobs();
  const id = crypto.randomUUID();
  const job = { id, url, title: parsed.pathname.split("/").filter(Boolean).at(-1) || "catalogo", status:"queued", createdAt:new Date().toISOString(), updatedAt:new Date().toISOString(), progress:0, albumsFound:0, imagesDownloaded:0, errors:[], zips:[] };
  jobs.unshift(job); await writeJobs(jobs);
  start(id); res.status(202).json(job);
});
async function start(id) {
  if (active.has(id)) return;
  const controller = { paused:false, stop:false }; active.set(id,controller);
  try { await runJob({ id, DATA, getJobs:readJobs, saveJobs:writeJobs, controller }); }
  catch (e) { const jobs=await readJobs(); const j=jobs.find(x=>x.id===id); if(j){j.status="failed";j.errors.push(String(e.message||e));j.updatedAt=new Date().toISOString();await writeJobs(jobs);} }
  finally { active.delete(id); }
}
app.post("/api/jobs/:id/pause", async (req,res) => { const c=active.get(req.params.id); if(c)c.paused=true; await pauseJob(req.params.id,readJobs,writeJobs); res.json({ok:true}); });
app.post("/api/jobs/:id/resume", async (req,res) => { const jobs=await readJobs(); const j=jobs.find(x=>x.id===req.params.id); if(!j)return res.status(404).json({error:"Lote não encontrado"}); j.status="queued";j.updatedAt=new Date().toISOString();await writeJobs(jobs); const c=active.get(req.params.id); if(c)c.paused=false; else start(req.params.id); res.json({ok:true}); });
app.get("/api/zips/:name", async (req,res) => {
  const name=path.basename(req.params.name);
  const target=path.join(DATA,"zips",name);
  try { await fs.access(target); res.download(target); } catch { res.status(404).json({error:"ZIP ainda não disponível"}); }
});
app.listen(PORT,"0.0.0.0",()=>console.log(`MINKANG downloader listening on ${PORT}`));
