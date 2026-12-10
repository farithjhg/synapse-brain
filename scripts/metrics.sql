-- Synapse memory metrics, read with DuckDB straight from a memory's synapse.db.
--
-- Run it with scripts/metrics.sh (it attaches the file read-only as `syn` first), or by hand:
--   duckdb -cmd "ATTACH '/home/me/.synapse/data/synapse.db' AS syn (TYPE sqlite, READ_ONLY)" -c ".read scripts/metrics.sql"
--
-- Safe while Synapse runs: the file is opened read-only and SQLite's WAL lets readers in beside the writer.
-- Times are in the zone of `SET TimeZone` (metrics.sh sets Europe/Madrid unless TZ_NAME says otherwise).
--
-- Every recall Synapse answers writes one row to `episodes`:
--   source = 'memory'  answered from memory (no LLM)
--            'llm'     unknown, and Synapse's own LLM fallback answered (off by default)
--            'miss'    unknown or unsure: the caller answered elsewhere (an app's own LLM, a person)
-- An app like ai-waiter-pro (WAITER_BRAIN=synapse) records a 'miss' and then, when its LLM answered, a new fact
-- with source 'ai-waiter-pro': so "misses that became facts" is the learning rate.

.mode duckbox
.maxrows 40

CREATE OR REPLACE TEMP VIEW ep AS
SELECT id, query, matched_id, score, source, latency_ms,
       make_timestamptz(created_at * 1000) AS asked_at
FROM syn.episodes;

CREATE OR REPLACE TEMP VIEW facts AS
SELECT id, question, answer, source, hits, misses, revisions, strength,
       CAST(json_extract_string(tags, '$[*]') AS VARCHAR[]) AS tags,
       make_timestamptz(created_at * 1000) AS created,
       make_timestamptz(COALESCE(taught_at, created_at) * 1000) AS taught,
       CASE WHEN last_fired_at IS NULL THEN NULL ELSE make_timestamptz(last_fired_at * 1000) END AS last_used
FROM syn.neurons;

.print '\n== Overview =='
SELECT
  (SELECT count(*) FROM facts)                                         AS facts,
  (SELECT count(*) FROM ep)                                            AS recalls,
  (SELECT count(*) FROM ep WHERE source = 'memory')                    AS from_memory,
  (SELECT count(*) FROM ep WHERE source = 'llm')                       AS from_llm_fallback,
  (SELECT count(*) FROM ep WHERE source = 'miss')                      AS unknown,
  round(100.0 * (SELECT count(*) FROM ep WHERE source = 'memory') / nullif((SELECT count(*) FROM ep), 0), 1) AS hit_rate_pct,
  (SELECT min(asked_at)::DATE FROM ep)                                       AS first_recall,
  (SELECT max(asked_at)::DATE FROM ep)                                       AS last_recall;

.print '\n== Facts by who taught them =='
SELECT source, count(*) AS facts, sum(hits) AS times_used, round(avg(strength), 2) AS avg_strength
FROM facts GROUP BY source ORDER BY facts DESC;

.print '\n== Per day: hit rate and latency (the "2 weeks of metrics" view) =='
SELECT asked_at::DATE AS day,
       count(*) AS recalls,
       count(*) FILTER (WHERE source = 'memory') AS from_memory,
       count(*) FILTER (WHERE source <> 'memory') AS not_from_memory,
       round(100.0 * count(*) FILTER (WHERE source = 'memory') / count(*), 1) AS hit_rate_pct,
       round(quantile_cont(latency_ms, 0.5), 1) AS p50_ms,
       round(quantile_cont(latency_ms, 0.95), 1) AS p95_ms
FROM ep
WHERE asked_at >= now() - INTERVAL 28 DAY
GROUP BY day ORDER BY day;

.print '\n== Per week =='
SELECT date_trunc('week', asked_at)::DATE AS week,
       count(*) AS recalls,
       round(100.0 * count(*) FILTER (WHERE source = 'memory') / count(*), 1) AS hit_rate_pct
FROM ep GROUP BY week ORDER BY week;

.print '\n== Learning: new facts per day, and from whom =='
SELECT created::DATE AS day, source, count(*) AS new_facts
FROM facts WHERE created >= now() - INTERVAL 28 DAY
GROUP BY ALL ORDER BY day, source;

.print '\n== Asked most and still unknown (what to teach next) =='
-- Grouped by the question as asked, case and spacing aside. Scoped app questions carry their scope in brackets.
SELECT lower(regexp_replace(trim(query), '\s+', ' ', 'g')) AS question,
       count(*) AS times_unknown,
       max(asked_at)::DATE AS last_asked
FROM ep WHERE source = 'miss'
GROUP BY question
HAVING NOT EXISTS (SELECT 1 FROM facts f WHERE lower(regexp_replace(trim(f.question), '\s+', ' ', 'g')) = question)
ORDER BY times_unknown DESC, last_asked DESC
LIMIT 15;

.print '\n== Facts that answer the most =='
SELECT left(question, 70) AS question, hits AS times_used, last_used::DATE AS last_used, source
FROM facts WHERE hits > 0 ORDER BY hits DESC LIMIT 15;

.print '\n== Never used after 14 days (review or forget) =='
SELECT left(question, 70) AS question, created::DATE AS created, source
FROM facts WHERE hits = 0 AND created < now() - INTERVAL 14 DAY
ORDER BY created LIMIT 15;

.print '\n== Feedback from agents (helpful / wrong / outdated / irrelevant) =='
SELECT left(f.question, 60) AS question, fb.verdict, count(*) AS times
FROM syn.feedback fb JOIN facts f ON f.id = fb.neuron_id
GROUP BY ALL ORDER BY times DESC LIMIT 15;

.print '\n== Answers changed (corrections and retired facts) =='
SELECT reason, count(*) AS times, max(make_timestamptz(retired_at * 1000))::DATE AS last
FROM syn.history GROUP BY reason ORDER BY times DESC;

.print '\n== Hit rate per tag (apps that tag facts, e.g. ai-waiter-pro: lang:, restaurant:, dish:) =='
-- Only answered recalls know their fact, so this is "what memory answered", split by the fact's tags.
SELECT tag, count(*) AS answered_from_memory
FROM (SELECT unnest(f.tags) AS tag FROM ep JOIN facts f ON f.id = ep.matched_id WHERE ep.source = 'memory')
WHERE NOT starts_with(tag, 'scope:')
GROUP BY tag ORDER BY answered_from_memory DESC LIMIT 20;
