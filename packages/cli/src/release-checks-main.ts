import { BrainClient } from "./client.js";
import { askGithub, watchChecks, type WatchJob } from "./release-checks.js";

const job = JSON.parse(process.env.AGENT_BRAIN_WATCH_JOB ?? "null") as WatchJob | null;
if (job) {
  const client = new BrainClient({ baseUrl: job.baseUrl, projectId: job.projectId, apiKey: process.env.BRAIN_API_KEY ?? "" });
  await watchChecks({
    ask: () => askGithub(job.repo, job.sha),
    report: (broken) => client.reportBrokenChecks({ session_id: job.sessionId, task_id: job.taskId, sha: job.sha, broken: broken.slice(0, 20) }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now
  });
}
