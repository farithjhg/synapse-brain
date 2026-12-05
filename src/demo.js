/**
 * `synapse demo`: a ready-made memory for a made-up team ("Northwind Notes",
 * a small note-taking app), so the memory map has something to show in the
 * first minute. It lives in its own folder and never touches your memory.
 */
const T = (tags, question, answer, importance = 0.6) => ({ question, answer, tags, importance })

export const DEMO_FACTS = [
  T(['deploy'], 'How do we deploy the web app to production?', 'Merge to main, wait for CI to go green, then run `make release`. It tags the commit and the pipeline ships it to production in about 8 minutes.', 0.8),
  T(['deploy'], 'How do I roll back a bad release?', 'Run `make rollback TAG=<previous tag>`. It redeploys the last good image; database migrations are not reversed, so check with the on-call first.', 0.8),
  T(['deploy'], 'When are production deploys frozen?', 'No deploys on Fridays after 15:00 UTC or during the last week of December, unless it fixes an incident.', 0.6),
  T(['deploy', 'database'], 'How are database migrations run?', 'Migrations run automatically before the new version starts. Each one must be backwards compatible with the previous release.', 0.7),
  T(['oncall'], 'Who is on call this week?', 'Priya is the primary on-call this week and Tomás is secondary. The rota is in the #oncall channel topic.', 0.5),
  T(['oncall'], 'What counts as a SEV1 incident?', 'Sync is down for more than 10% of users, or any data loss. Page the on-call and open an incident channel straight away.', 0.9),
  T(['oncall'], 'Where are the runbooks?', 'In the runbooks/ folder of the infra repo, one file per alert name.', 0.6),
  T(['code'], 'Which test framework does the web app use?', 'Vitest for unit tests and Playwright for end-to-end tests. Run them with `npm test` and `npm run e2e`.', 0.6),
  T(['code'], 'What is our branch naming convention?', 'type/short-description, for example fix/sync-conflict or feat/shared-notebooks.', 0.4),
  T(['code'], 'How many approvals does a pull request need?', 'One approval from a code owner; two if it touches billing or auth.', 0.6),
  T(['code', 'style'], 'Do we use tabs or spaces?', 'Two spaces. Prettier enforces it on commit.', 0.3),
  T(['product', 'sync'], 'How does note sync resolve conflicts?', 'Last writer wins per paragraph; the losing paragraph is kept in the note history for 30 days.', 0.8),
  T(['product', 'sync'], 'How long is note history kept?', 'Note history is kept for 30 days on the free plan and 1 year on Pro.', 0.6),
  T(['product', 'billing'], 'What does the Pro plan cost?', '$6 per user per month, or $60 per year. Teams of 10 or more get 20% off.', 0.6),
  T(['product', 'billing'], 'Which payment provider do we use?', 'Stripe, through the billing service. Never call Stripe directly from the web app.', 0.7),
  T(['infra'], 'Where does the app run?', 'On two regions of a managed Kubernetes cluster (eu-west and us-east), with Postgres 16 as the primary database.', 0.6),
  T(['infra', 'database'], 'Which Postgres version are we on?', 'Postgres 16, managed, with point-in-time recovery for 14 days.', 0.5),
  T(['infra'], 'Where do logs go?', 'Everything ships to the log platform; keep 30 days hot and one year in cold storage.', 0.4),
  T(['team'], 'When is the weekly planning meeting?', 'Mondays at 10:00 UTC, 30 minutes. Bring anything blocked.', 0.4),
  T(['team'], 'Who owns the mobile apps?', 'The mobile squad: Sam leads iOS and Ana leads Android.', 0.5),
  T(['decision'], 'Why did we choose SQLite for the desktop app?', 'Offline-first: notes must open with no network, and SQLite gives us one file per user that syncs well.', 0.7),
  T(['decision'], 'Why did we drop GraphQL?', 'It made caching and rate limiting harder than our needs justified; the REST API is simpler to operate.', 0.5),
]

/** Teach the demo facts, consolidate once so links appear, and ask a few questions. */
export async function loadDemo(brain) {
  const ids = []
  for (const fact of DEMO_FACTS) ids.push(brain.remember({ ...fact, source: 'demo' }).id)
  brain.dream()
  const asked = []
  for (const query of ['how do we deploy to production', 'what counts as a SEV1', 'what is the office wifi password']) {
    const result = await brain.recall(query)
    asked.push({ query, source: result.source, uncertain: Boolean(result.uncertain) })
  }
  return { facts: ids.length, asked }
}
