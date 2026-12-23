// Forkpool: warm-template agent sandboxes on virtax.
//
// Idea: boot one template machine, let it reach a useful state (deps
// installed, repo cloned, model warmed), capture a point, then fork N
// machines from that point. Each fork continues from the same instant with
// processes already running, so an agent task starts in the time it takes
// to copy a disk (copy-on-write, no data copied up front) instead of a
// cold boot + setup. Idle forks hibernate; finished forks are removed.
// Every fork is metered (wall time, execs, bytes out).
import { Meter, type ForkUsage } from "./meter.ts";

export interface ForkTask {
  name: string;
  command: string[];
}
export interface ForkResult {
  name: string;
  machineId: string;
  code: number | undefined;
  output: string;
  usage: ForkUsage;
}

// Minimal structural view of the virtax TS SDK surface we use, so the pool
// logic can be unit-tested against virtax/testing's fake control plane and
// against a stub. Real client: `import { connect } from "virtax"`.
export interface VirtaxLike {
  image: {
    oci(reference: string): Promise<unknown>;
    point(point: unknown, options?: { disk?: unknown }): Promise<unknown>;
  };
  machine: {
    create(options: Record<string, unknown>): Promise<{ id: string }>;
    until(machine: unknown, phase: string): Promise<unknown>;
    capture(machine: unknown, options?: Record<string, unknown>, waiting?: unknown): Promise<any>;
    exec(machine: unknown, command: readonly string[]): Promise<{ output: Uint8Array; code?: number }>;
    hibernate(machine: unknown): Promise<unknown>;
    wake(machine: unknown): Promise<unknown>;
    stop(machine: unknown, options?: Record<string, unknown>): Promise<unknown>;
    remove(machine: unknown, options?: Record<string, unknown>): Promise<unknown>;
    device: { net(options: Record<string, unknown>): unknown; block(options: Record<string, unknown>): unknown };
  };
  disk: {
    copy(disk: unknown, options?: Record<string, unknown>, waiting?: unknown): Promise<unknown>;
  };
  close(): Promise<void>;
}

export class Forkpool {
  readonly meter = new Meter();
  private point: any = null;
  private template: { id: string } | null = null;

  private client: VirtaxLike;
  constructor(client: VirtaxLike) {
    this.client = client;
  }

  /** Boot the template machine from an OCI image and run warm-up commands. */
  async warm(imageRef: string, warmup: string[][] = []): Promise<string> {
    const stamp = Date.now().toString(36);
    console.log("warm step: image.oci");
    const image = await this.client.image.oci(imageRef);
    console.log("warm step: machine.create");
    this.template = await this.client.machine.create({ name: `forkpool-template-${stamp}`, from: image });
    console.log("warm step: until running", this.template.id);
    await this.client.machine.until(this.template, "running");
    for (const cmd of warmup) { console.log("warm step: exec", cmd.join(" ")); let last; for(let i=0;i<6;i++){ try{ await this.client.machine.until(this.template,"running"); await this.client.machine.exec(this.template, cmd); last=null; break; }catch(e){ last=e; console.log("warm exec retry",i,String((e as Error)?.message||e)); await new Promise(r=>setTimeout(r,3000)); } } if(last) throw last; }
    // Capture a point: memory + frozen disks. Source keeps running.
    console.log("warm step: capture wait");
    this.point = await this.client.machine.capture(this.template, { name: `forkpool-ready-${stamp}` }, { wait: true });
    console.log("warm step: capture done", this.point?.id);
    return this.template.id;
  }

  /** Fork one machine from the captured point (docs: copy every disk, net device per point device). */
  async fork(name: string): Promise<{ id: string }> {
    if (!this.point) throw new Error("call warm() first");
    const point = this.point;
    const boot = await this.client.disk.copy(point.disks["boot"], { name: `${name}-boot` }, { wait: true });
    const devices: unknown[] = [];
    for (const existing of point.shape?.devices ?? []) {
      if (existing.kind === "net") {
        devices.push(this.client.machine.device.net({ name: existing.name, network: existing.network }));
      } else if (existing.name !== "boot") {
        const copy = await this.client.disk.copy(point.disks[existing.name], {}, { wait: true });
        devices.push(this.client.machine.device.block({ name: existing.name, disk: copy, ...(existing.mountAt ? { mountAt: existing.mountAt } : {}) }));
      }
    }
    const machine = await this.client.machine.create({
      name,
      from: await this.client.image.point(point, { disk: boot }),
      devices,
    });
    await this.client.machine.until(machine, "running");
    return machine;
  }

  /** Fork N machines, run one task in each in parallel, collect + meter. */
  async runAll(tasks: ForkTask[]): Promise<ForkResult[]> {
    return Promise.all(
      tasks.map(async (task) => {
        const machine = await this.fork(`fork-${task.name}`);
        this.meter.start(machine.id);
        const ran = await this.client.machine.exec(machine, task.command);
        this.meter.recordExec(machine.id, ran.output.byteLength);
        const usage = this.meter.end(machine.id);
        return {
          name: task.name,
          machineId: machine.id,
          code: ran.code,
          output: new TextDecoder().decode(ran.output),
          usage,
        };
      }),
    );
  }

  async hibernate(machine: { id: string }): Promise<void> {
    await this.client.machine.hibernate(machine);
    this.meter.recordHibernate(machine.id);
  }

  async release(machine: { id: string }): Promise<void> {
    await this.client.machine.stop(machine, { force: true, wait: true });
    await this.client.machine.remove(machine, { disks: "boot" });
  }
}
