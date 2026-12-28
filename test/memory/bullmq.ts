import { EventEmitter } from 'node:events';

/** Stands in for BullMQ in `npm run test:regression`: jobs run in this process, straight after they are added. */
type State = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';
type Handler = (job: Job) => Promise<unknown>;
const jobs = new Map<string, Map<string, Job>>();
const handlers = new Map<string, Handler>();

const jobsOf = (queue: string) => {
  const found = jobs.get(queue) ?? new Map<string, Job>();
  jobs.set(queue, found);
  return found;
};

export class Job {
  state: State = 'waiting';
  attemptsMade = 0;
  failedReason?: string;

  constructor(
    private readonly queue: string,
    readonly id: string,
    readonly name: string,
    public data: unknown,
    readonly opts: { attempts?: number; delay?: number },
  ) {}

  async run() {
    const handler = handlers.get(this.queue);
    if (!handler) return; // no worker is running, so it waits
    this.state = 'active';
    for (let n = 0; n < (this.opts.attempts ?? 1); n += 1) {
      this.attemptsMade += 1;
      try {
        await handler(this);
        this.state = 'completed';
        return;
      } catch (error) {
        this.failedReason = error instanceof Error ? error.message : String(error);
      }
    }
    this.state = 'failed';
  }
  /** @nestjs/observe names the queue in what it records. Without it every job fails. */
  get queueName() {
    return this.queue;
  }
  getState() {
    return Promise.resolve(this.state);
  }
  updateData(data: unknown) {
    this.data = data;
    return Promise.resolve();
  }
  retry() {
    this.state = 'waiting';
    setImmediate(() => void this.run());
    return Promise.resolve();
  }
}

class Base extends EventEmitter {
  close() {
    return Promise.resolve();
  }
  disconnect() {
    return Promise.resolve();
  }
  waitUntilReady() {
    return Promise.resolve(this);
  }
}

export class Queue extends Base {
  constructor(readonly name: string) {
    super();
  }
  add(name: string, data: unknown, opts: { jobId?: string; attempts?: number; delay?: number } = {}) {
    const mine = jobsOf(this.name);
    const id = opts.jobId ?? String(mine.size + 1);
    const was = mine.get(id);
    if (was) return Promise.resolve(was);
    const job = new Job(this.name, id, name, data, opts);
    mine.set(id, job);
    if (opts.delay) job.state = 'delayed'; // a test that needs it calls run()
    else setImmediate(() => void job.run());
    return Promise.resolve(job);
  }
  getJob(id: string) {
    return Promise.resolve(jobsOf(this.name).get(id));
  }
  getFailed() {
    return Promise.resolve([...jobsOf(this.name).values()].filter((job) => job.state === 'failed'));
  }
  getJobCounts(...states: State[]) {
    const all = [...jobsOf(this.name).values()];
    return Promise.resolve(
      Object.fromEntries(states.map((state) => [state, all.filter((job) => job.state === state).length])),
    );
  }
}

export class Worker extends Base {
  constructor(
    readonly name: string,
    handler: Handler,
  ) {
    super();
    handlers.set(name, handler);
  }
  override close() {
    handlers.delete(this.name);
    return Promise.resolve();
  }
}
export class QueueEvents extends Base {}
export class FlowProducer extends Base {}
