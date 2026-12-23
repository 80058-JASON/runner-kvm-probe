// Real-hardware benchmark: fork-from-point vs cold boot on a live virtax
// cluster. Run: node --experimental-strip-types bench/bench.mjs
// Env: VIRTAX_API, VIRTAX_API_KEY (as vx reads them). Writes bench.json.
import { writeFileSync } from "node:fs";
import { connect } from "virtax";
import { Forkpool } from "../src/forkpool.ts";

const IMAGE = process.env.BENCH_IMAGE || "docker.io/library/busybox:1.37";
const N = Number(process.env.BENCH_FORKS || 10);
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const out = { image: IMAGE, forks: N, started: new Date().toISOString() };

const client = await connect();
try {
  // Cold baseline: fresh machine from image -> first exec, x3.
  out.coldMs = [];
  for (let i = 0; i < 3; i++) {
    const s = Date.now();
    const image = await client.image.oci(IMAGE);
    const m = await client.machine.create({ name: `bench-cold-${i}`, from: image });
    await client.machine.until(m, "running");
    const ran = await client.machine.exec(m, ["echo", `cold-${i}`]);
    out.coldMs.push(Date.now() - s);
    log("cold", i, out.coldMs[i], "ms", new TextDecoder().decode(ran.output).trim());
    await client.machine.stop(m, { force: true, wait: true });
    await client.machine.remove(m, { disks: "boot" });
  }

  // Warm template once, capture point.
  const pool = new Forkpool(client);
  let s = Date.now();
  const templateId = await pool.warm(IMAGE, [["sh", "-c", "echo warmed > /tmp/warm.txt; sleep 0.1"]]);
  out.warmMs = Date.now() - s;
  log("template", templateId, "warm+capture", out.warmMs, "ms");

  // Fork N in parallel, each runs a divergent task reading warmed state.
  s = Date.now();
  const results = await pool.runAll(
    Array.from({ length: N }, (_, i) => ({
      name: `t${i}`,
      command: ["sh", "-c", `cat /tmp/warm.txt; echo fork-${i}; hostname`],
    })),
  );
  out.forkAllMs = Date.now() - s;
  out.forkPerMachineMs = Math.round(out.forkAllMs / N);
  for (const r of results) log("fork", r.name, r.machineId, "code", r.code, JSON.stringify(r.output.trim()));
  out.allForksOk = results.every((r) => r.code === 0 && r.output.includes("warmed"));
  log("forkAll", N, out.forkAllMs, "ms; per machine", out.forkPerMachineMs, "ms; ok", out.allForksOk);

  // Hibernate + wake one fork, verify state survives.
  const first = { id: results[0].machineId };
  s = Date.now();
  await pool.hibernate(first);
  out.hibernateMs = Date.now() - s;
  s = Date.now();
  await client.machine.wake(first);
  await client.machine.until(first, "running");
  const after = await client.machine.exec(first, ["cat", "/tmp/warm.txt"]);
  out.wakeMs = Date.now() - s;
  out.wakeStateOk = new TextDecoder().decode(after.output).includes("warmed");
  log("hibernate", out.hibernateMs, "ms; wake", out.wakeMs, "ms; state ok", out.wakeStateOk);

  out.meter = pool.meter.report();
  log("meter", JSON.stringify(out.meter));

  // Cleanup forks + template.
  for (const r of results) await pool.release({ id: r.machineId }).catch((e) => log("release err", r.name, String(e)));
  await pool.release({ id: templateId }).catch((e) => log("release template err", String(e)));

  out.coldMedianMs = [...out.coldMs].sort((a, b) => a - b)[1];
  out.speedupPerMachine = Number((out.coldMedianMs / out.forkPerMachineMs).toFixed(2));
  out.ok = out.allForksOk && out.wakeStateOk;
  log("SUMMARY", JSON.stringify(out, null, 1));
  writeFileSync("bench.json", JSON.stringify(out, null, 1));
  if (!out.ok) process.exitCode = 1;
} finally {
  await client.close();
}
