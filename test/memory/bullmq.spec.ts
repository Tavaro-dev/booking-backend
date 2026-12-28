import { Queue } from './bullmq.js';

it('names the queue on each job, which what watches the jobs reads', async () => {
  const job = await new Queue('letters').add('send', {});
  expect(job.queueName).toBe('letters');
});
