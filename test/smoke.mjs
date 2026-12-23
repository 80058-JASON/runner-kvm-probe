// Smoke test against virtax/testing fake control plane (no KVM needed).
// Run: node --experimental-strip-types test/smoke.mjs  (Node >=22.6)
import { connect } from "virtax";
import { control } from "virtax/testing";
import { Forkpool } from "../src/forkpool.ts";

const fake = await control({
  exec: async (exec) => ({
    output: `ran ${exec.command.join(" ")} on ${exec.machine}\n`,
    code: 0,
  }),
});
try {
  // Fake control intercepts every client in-process, but connect() still
  // requires an endpoint (or VIRTAX_API); any address reaches the fake.
  const client = await connect({ endpoint: "127.0.0.1" });
  const pool = new Forkpool(client);
  const templateId = await pool.warm("docker.io/library/busybox:1.37", [["echo", "warm"]]);
  console.log("template:", templateId);
  const results = await pool.runAll([
    { name: "a", command: ["echo", "task-a"] },
    { name: "b", command: ["echo", "task-b"] },
    { name: "c", command: ["echo", "task-c"] },
  ]);
  for (const r of results) console.log(r.name, r.machineId, "code", r.code, JSON.stringify(r.output.trim()));
  console.log("meter:", JSON.stringify(pool.meter.report(), null, 1));
  await client.close();
  console.log("SMOKE OK");
} finally {
  await fake.close();
}
