import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { RepoAssistant } from './agents/repo-assistant.ts';
import { PrReviewer } from './agents/pr-reviewer.ts';
import { GitHubClient } from './github/client.ts';
import { createSentryIntake } from './sentry/intake.ts';

const app = new Hono();

app.route('/agents/repo-assistant', createAgentRouter(RepoAssistant));
app.route('/agents/pr-reviewer', createAgentRouter(PrReviewer));
app.get('/api/ping', (c) => c.text('pong'));

// Created on first delivery and kept, so its per-issue queue spans requests.
let sentryIntake: ReturnType<typeof createSentryIntake> | undefined;

app.post('/webhooks/sentry', async (c) => {
  const secret = process.env['SENTRY_CLIENT_SECRET'];
  if (!secret || !process.env['GITHUB_TOKEN'] || !process.env['GITHUB_REPOSITORY']?.includes('/')) {
    return c.json({ outcome: 'not-configured' }, 503);
  }
  sentryIntake ??= createSentryIntake({ secret, tracker: GitHubClient.fromEnv(process.env) });
  const { httpStatus, ...result } = await sentryIntake({
    rawBody: await c.req.text(),
    header: (name) => c.req.header(name),
  });
  return c.json(result, httpStatus);
});

export default app;
