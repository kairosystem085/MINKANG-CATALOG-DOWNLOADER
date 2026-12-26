import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { runJob, pauseJob, resumeJob } from "./worker.js";
import { googleConfigured, googleAuthUrl, saveGoogleTokens, googleConnected, getPickerToken, listDriveFolders, getMappings, saveMappings } from "./drive.js";
import { syncMapping, runDueMonthlySyncs } from "./sync-engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR || path.join(__dirname, "data");
const PORT = Number(process.env.PORT || 3000);
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/api", (_req,res,next) => { res.setHeader("Cache-Control","no-store, no-cache, must-revalidate, proxy-revalidate"); res.setHeader("Pragma","no-cache"); res.setHeader("Expires","0"); next(); });
app.use(express.static(path.join(__dirname, "public")));
await fs.mkdir(DATA, { recursive: true });
await fs.mkdir(path.join(DATA, "jobs"), { recursive: true });
await fs.mkdir(path.join(DATA, "zips"), { recursive: true });

const file = path.join(DATA, "jobs.json");
async function readJobs() { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return []; } }
async function writeJobs(jobs) { await fs.writeFile(file, JSON.stringify(jobs, null, 2)); }
const active = new Map();
const oauthStates = new Set();
app.get("/api/health", (_req,res) => res.json({ ok:true, app:"MINKANG Catalog Sync" }));
app.get("/api/jobs", async (_req,res) => res.json(await readJobs()));
app.get("/api/google/status", async (_req,res) => res.json({ configured:googleConfigured(), connected:await googleConnected(), pickerConfigured:Boolean(process.env.GOOGLE_API_KEY && process.env.GOOGLE_APP_ID), redirectUri:process.env.APP_BASE_URL ? process.env.APP_BASE_URL.replace(/\/$/,"") + "/api/google/callback" : null }));
app.get("/api/google/folders",async(req,res)=>{try{if(!(await googleConnected()))return res.status(401).json({error:"Conecte o Google Drive primeiro."});res.json({folders:await listDriveFolders(String(req.query.parentId||"root"))});}catch(e){res.status(500).json({error:e.message});}});
app.get("/api/google/picker-config", (_req,res) => res.json({ apiKey:process.env.GOOGLE_API_KEY || null, appId:process.env.GOOGLE_APP_ID || null }));
app.get("/api/google/picker-token", async (_req,res) => { try { if(!(await googleConnected())) return res.status(401).json({error:"Conecte o Google Drive primeiro."}); res.json({accessToken:await getPickerToken()}); } catch(e) { res.status(500).json({error:e.message}); } });
app.get("/api/google/connect", async (_req,res) => {
  if (!googleConfigured()) return res.status(503).send("Google Drive ainda não foi configurado. Adicione GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET e APP_BASE_URL nas variáveis do serviço.");
  const state=crypto.randomBytes(24).toString("hex");oauthStates.add(state);
  res.redirect(googleAuthUrl(state));
});
app.get("/api/google/callback", async (req,res) => {
  const { code, state, error } = req.query;
  if (error) return res.status(400).send("A autorização do Google foi cancelada: " + String(error));
  if (!state || !oauthStates.has(String(state)) || !code) return res.status(400).send("Estado de autorização inválido ou expirado. Volte ao aplicativo e conecte novamente.");
  oauthStates.delete(String(state));
  try {
    const redirect=process.env.APP_BASE_URL.replace(/\/$/,"") + "/api/google/callback";
    const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({code:String(code),client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:redirect,grant_type:"authorization_code"})});
    const tokens=await response.json();if(!response.ok)throw new Error(tokens.error_description||tokens.error||"Falha ao conectar.");
    await saveGoogleTokens({...tokens,expiry_date:Date.now()+(tokens.expires_in||3600)*1000});
    res.redirect("/?google=connected");
  } catch(e) { res.status(500).send("Não foi possível conectar o Google Drive: "+e.message); }
});
app.get("/api/syncs", async (_req,res) => res.json(await getMappings()));
app.post("/api/syncs", async (req,res) => {
  const folderName=String(req.body?.folderName||"").trim();
  const yupooUrl=String(req.body?.yupooUrl||"").trim();
  const driveFolderId=String(req.body?.driveFolderId||"").trim();
  const driveFolderName=String(req.body?.driveFolderName||"").trim();
  if(!folderName||folderName.length>80)return res.status(400).json({error:"Informe um nome de pasta válido (até 80 caracteres)."});
  if(!driveFolderId||!driveFolderName)return res.status(400).json({error:"Selecione a pasta de destino no Google Drive."});
  let parsed;try{parsed=new URL(yupooUrl)}catch{return res.status(400).json({error:"Informe o link de pesquisa do Yupoo."})}
  const directAlbum = /^\/albums\/\d+\/?$/i.test(parsed.pathname);
  const searchPage = parsed.pathname === "/search/album" && Boolean(parsed.searchParams.get("q")?.trim());
  if(parsed.hostname!=="minkang.x.yupoo.com"||(!directAlbum&&!searchPage))return res.status(400).json({error:"Use um link de álbum (/albums/ID) ou uma pesquisa do Yupoo (/search/album?...&q=termo)."});
  if(searchPage && !parsed.searchParams.get("q")?.trim())return res.status(400).json({error:"A pesquisa precisa conter um termo no parâmetro q."});
  parsed.hash = "";
  const mappings=await getMappings();
  if(mappings.some(x=>x.yupooUrl===parsed.href))return res.status(409).json({error:"Este álbum já está cadastrado."});
  const item={id:crypto.randomUUID(),folderName,yupooUrl,driveFolderId,driveFolderName,status:"idle",createdAt:new Date().toISOString(),nextSyncAt:new Date(new Date().setMonth(new Date().getMonth()+1)).toISOString(),history:[]};
  mappings.unshift(item);await saveMappings(mappings);res.status(201).json(item);
});
app.post("/api/syncs/:id/run", async (req,res) => {
  if(!(await googleConnected()))return res.status(400).json({error:"Conecte o Google Drive antes de sincronizar."});
  const mappings=await getMappings();
  const mapping=mappings.find(x=>x.id===req.params.id);
  if(!mapping)return res.status(404).json({error:"Sincronização não encontrada."});
  if(mapping.status==="syncing"||mapping.status==="queued")return res.status(409).json({error:"Esta pasta já está sincronizando ou aguardando na fila."});
  // Execute independently from the HTTP request to avoid Railway request timeouts.
  syncMapping(req.params.id,"manual")
    .then(result=>console.log("Sync completed:",mapping.folderName,result))
    .catch(error=>console.error("Sync failed:",mapping.folderName,error.message));
  res.status(202).json({ok:true,started:true,message:"Sincronização iniciada em segundo plano."});
});
app.delete("/api/syncs/:id", async (req,res) => {
  const mappings=await getMappings(),next=mappings.filter(x=>x.id!==req.params.id);
  if(next.length===mappings.length)return res.status(404).json({error:"Sincronização não encontrada."});
  await saveMappings(next);res.json({ok:true});
});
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
  const name=path.basename(req.params.name),target=path.join(DATA,"zips",name);
  try { await fs.access(target); res.download(target); } catch { res.status(404).json({error:"ZIP ainda não disponível"}); }
});

app.listen(PORT,"0.0.0.0",async()=>{
  console.log(`MINKANG sync app listening on ${PORT}`);
  // A process restart clears in-memory tasks; release any persisted "syncing" flag.
  const mappings=await getMappings();
  let recovered=false;
  for(const item of mappings){
    if(item.status==="syncing"||item.status==="queued"){
      item.status="idle";
      item.progress=null;
      item.lastError="A sincronização anterior foi interrompida por uma reinicialização. Você pode iniciá-la novamente.";
      recovered=true;
    }
  }
  if(recovered)await saveMappings(mappings);
  runDueMonthlySyncs().catch(e=>console.error("Monthly scheduler startup:",e.message));
  setInterval(()=>runDueMonthlySyncs().catch(e=>console.error("Monthly scheduler:",e.message)),6*60*60*1000);
});
