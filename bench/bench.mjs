// Real-hardware benchmark: fork-from-point vs cold boot on a live virtax
// cluster. Run: node --experimental-strip-types bench/bench.mjs
// Env: VIRTAX_API, VIRTAX_API_KEY (as vx reads them). Writes bench.json.
// Resilient: per-stage retry + reconnect on connection-lost, single
// failures recorded and skipped, bench.json written incrementally so a
// late failure never loses earlier numbers.
import { writeFileSync, readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { connect } from "virtax";
import { Forkpool } from "../src/forkpool.ts";

const IMAGE = process.env.BENCH_IMAGE || "docker.io/library/busybox:1.37";
const N = Number(process.env.BENCH_FORKS || 5);
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { image: IMAGE, forks: N, started: new Date().toISOString(), errors: [], mem: [] };
function mem(label){ let avail=null; try{ const m=readFileSync("/proc/meminfo","utf8").match(/MemAvailable:\s+(\d+) kB/); if(m) avail=Math.round(Number(m[1])/1024);}catch{} const r={label,freeMB:Math.round(freemem()/1048576),availMB:avail,totalMB:Math.round(totalmem()/1048576)}; out.mem.push(r); log("mem",JSON.stringify(r)); save(); }
async function cleanup(m,label){ if(!m) return; try{await client.machine.stop(m,{force:true,wait:true});}catch(e){log("stop err",label,String(e?.message||e));} try{await client.machine.remove(m,{disks:"boot"}); log("cleaned",label);}catch(e){log("remove err",label,String(e?.message||e));} await sleep(3000); mem("after-clean-"+label); }
const save = () => { try { writeFileSync("bench.json", JSON.stringify(out, null, 1)); } catch {} };

let client = await connect();
let pool = null;
async function reconnect() {
  try { await client.close(); } catch {}
  await sleep(2000);
  client = await connect();
  if (pool) pool.client = client; // TS private is a runtime property
  log("reconnected");
}
async function actualPhase(m){ try{ const g=await client.machine.get(m); return g?.phase||g?.status||JSON.stringify(g).slice(0,200);}catch(e){ return "get-err:"+String(e?.message||e);} }
async function waitPhase(m,phase,ms=30000){ const t=Date.now(); while(Date.now()-t<ms){ log("phase-check want",phase,"actual",await actualPhase(m)); try{ await Promise.race([client.machine.until(m,phase),sleep(8000).then(()=>{throw new Error("until-timeout")})]); log("phase",phase,"ok",Date.now()-t,"ms actual",await actualPhase(m)); return true;}catch(e){ log("waitPhase",phase,String(e?.message||e),"actual",await actualPhase(m)); await sleep(2000);} } log("phase",phase,"TIMEOUT actual",await actualPhase(m)); return false; }
async function execReady(m,cmd,tries=6){ return attempt("exec-ready",async()=>{ await waitPhase(m,"running",30000).catch(()=>{}); return client.machine.exec(m,cmd); },tries); }
const retryable = (e) => /connection-lost|unavailable|broke before|ECONNRESET|EPIPE|socket/i.test(String(e?.message || e) + " " + (e?.failure?.code || ""));
async function attempt(label, fn, tries = 3) {
  for (let i = 1; ; i++) {
    try { return await fn(i); }
    catch (e) {
      log(label, "attempt", i, "failed:", String(e?.message || e));
      out.errors.push({ label, attempt: i, error: String(e?.message || e) });
      save();
      if (i >= tries) throw e;
      if (retryable(e)) await reconnect(); else await sleep(1500);
    }
  }
}

try {
  // Cold baseline: fresh machine from image -> first exec, x3.
  out.coldMs = [];
  for (let i = 0; i < 3; i++) {
    try {
      const ms = await attempt(`cold-${i}`, async (tryNo) => {
        const s = Date.now();
        const image = await client.image.oci(IMAGE);
        let m=null;
        try{
          m = await client.machine.create({ name: `bench-cold-${i}-${tryNo}`, from: image });
          await client.machine.until(m, "running");
          const ran = await client.machine.exec(m, ["echo", `cold-${i}`]);
          const elapsed = Date.now() - s;
          log("cold", i, elapsed, "ms", new TextDecoder().decode(ran.output).trim());
          return elapsed;
        } finally { await cleanup(m,`cold-${i}-${tryNo}`); }
      });
      out.coldMs.push(ms);
    } catch { log("cold", i, "gave up, continuing"); }
    save(); mem(`after-cold-${i}`); await sleep(5000);
  }

  // Hibernate/wake alone first: if capture kills control, these numbers survive.
  try {
    const image = await client.image.oci(IMAGE);
    const m = await client.machine.create({ name: `bench-hib-${Date.now().toString(36)}`, from: image });
    try {
      await client.machine.until(m, "running");
      await client.machine.exec(m, ["sh", "-c", "echo warmed > /tmp/warm.txt"]);
      let s = Date.now();
      await attempt("hibernate-solo", async () => { await client.machine.hibernate(m, { wait: true }); log("post-hibernate actual",await actualPhase(m)); await waitPhase(m,"hibernated",30000); },1);
      out.hibernateMs = Date.now() - s;
      s = Date.now();
      await attempt("wake-solo", async () => { log("pre-wake actual",await actualPhase(m)); await client.machine.wake(m, { wait: true }); await waitPhase(m,"running",30000); },1);
      const after = await execReady(m, ["cat", "/tmp/warm.txt"]);
      out.wakeMs = Date.now() - s;
      out.wakeStateOk = new TextDecoder().decode(after.output).includes("warmed");
      log("hibernate-solo", out.hibernateMs, "ms; wake", out.wakeMs, "ms; state ok", out.wakeStateOk);
    } finally { await cleanup(m, "hibernate-solo"); }
  } catch { log("hibernate-solo gave up"); }
  save(); mem("after-hibernate-solo"); await sleep(5000);

  // Warm template once, capture point.
  pool = new Forkpool(client);
  let templateId = null;
  try {
    const s = Date.now();
    templateId = await attempt("warm", () =>
      pool.warm(IMAGE, [["sh", "-c", "echo warmed > /tmp/warm.txt; sleep 0.1"]]));
    out.warmMs = Date.now() - s;
    log("template", templateId, "warm+capture", out.warmMs, "ms");
  } catch { log("warm gave up"); await cleanup(pool.template,"warm-failed"); }
  save(); mem("after-warm"); await sleep(5000);

  // Fork N in parallel; per-fork allSettled so one failure keeps the rest.
  let results = [];
  if (templateId) {
    const s = Date.now();
    const settled = await Promise.allSettled(
      Array.from({ length: N }, (_, i) =>
        attempt(`fork-${i}`, async () => { await sleep(i*2000); mem(`fork-${i}-start`);
          const machine = await pool.fork(`fork-t${i}`);
          pool.meter.start(machine.id);
          const ran = await client.machine.exec(machine, ["sh", "-c", `cat /tmp/warm.txt; echo fork-${i}; hostname`]);
          pool.meter.recordExec(machine.id, ran.output.byteLength);
          const usage = pool.meter.end(machine.id);
          return { name: `t${i}`, machineId: machine.id, code: ran.code, output: new TextDecoder().decode(ran.output), usage };
        }, 2)),
    );
    results = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
    out.forkFailures = settled.filter((r) => r.status === "rejected").length;
    out.forkAllMs = Date.now() - s;
    out.forkPerMachineMs = Math.round(out.forkAllMs / Math.max(1, results.length));
    for (const r of results) log("fork", r.name, r.machineId, "code", r.code, JSON.stringify(r.output.trim()));
    out.allForksOk = results.length === N && results.every((r) => r.code === 0 && r.output.includes("warmed"));
    log("forkAll", results.length, "/", N, out.forkAllMs, "ms; per machine", out.forkPerMachineMs, "ms; ok", out.allForksOk);
  }
  save();

  // Hibernate + wake one fork, verify state survives.
  if (results.length) {
    try {
      const first = { id: results[0].machineId };
      let s = Date.now();
      await attempt("hibernate", async () => { await pool.hibernate(first); await waitPhase(first,"hibernated"); });
      out.hibernateMs = Date.now() - s;
      s = Date.now();
      await attempt("wake", async () => {
        await client.machine.wake(first);
        await waitPhase(first,"running");
      });
      const after = await execReady(first, ["cat", "/tmp/warm.txt"]);
      out.wakeMs = Date.now() - s;
      out.wakeStateOk = new TextDecoder().decode(after.output).includes("warmed");
      log("hibernate", out.hibernateMs, "ms; wake", out.wakeMs, "ms; state ok", out.wakeStateOk);
    } catch { log("hibernate/wake gave up"); }
  }
  save();

  try { out.meter = pool.meter.report(); log("meter", JSON.stringify(out.meter)); } catch {}
  for (const r of results) await pool.release({ id: r.machineId }).catch((e) => log("release err", r.name, String(e)));
  if (templateId) await pool.release({ id: templateId }).catch((e) => log("release template err", String(e)));

  if (out.coldMs.length) {
    const sorted = [...out.coldMs].sort((a, b) => a - b);
    out.coldMedianMs = sorted[Math.floor(sorted.length / 2)];
    if (out.forkPerMachineMs) out.speedupPerMachine = Number((out.coldMedianMs / out.forkPerMachineMs).toFixed(2));
  }
  out.ok = Boolean((out.allForksOk || out.wakeStateOk) && out.coldMs.length);
  out.complete = Boolean(out.coldMs.length && (results.length || out.wakeStateOk));
  log("SUMMARY", JSON.stringify(out, null, 1));
  save();
  if (!out.complete) process.exitCode = 1;
} catch (e) {
  out.fatal = String(e?.message || e);
  log("FATAL", out.fatal);
  save();
  process.exitCode = 1;
} finally {
  save();
  try { await client.close(); } catch {}
}
