#!/usr/bin/env node

// biome-ignore-all lint/suspicious/noConsole: CLI reproduction script reports progress to stdout.

import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const BUILDER_MAIN_PUBLIC_API_KEY = 'b050a8a28e624c7dabe6fc8e65de6626';
const BUILDER_STAGING_PUBLIC_API_KEY = 'a819fcf925c046d79ad64d1941f419b5';

if (
  BUILDER_MAIN_PUBLIC_API_KEY.startsWith('<') ||
  BUILDER_STAGING_PUBLIC_API_KEY.startsWith('<')
) {
  console.error(
    'Replace BUILDER_MAIN_PUBLIC_API_KEY and BUILDER_STAGING_PUBLIC_API_KEY placeholders before running.',
  );
  process.exit(1);
}

const RUNS = 100;
const MODEL = 'catalog';
const LOCALE = 'en-IE';
const CHANNEL_FIELD = 'data.channel';
const CHANNEL_VALUE = 'website';
const ENRICH_LEVEL = 4;
// Referenced models known not to exist. Their unresolved references are reported
// as `ignoredUnresolved` and never count as failures.

// const IGNORED_MODELS = new Set(['ui-login-page']); 
const IGNORED_MODELS = new Set();

const timestamp = new Date()
  .toISOString()
  .replace(/[-:]/g, '')
  .replace(/\.\d{3}/, '');
const output = resolve(`builder-content-api-repro-results-${timestamp}.json`);

const fingerprint = (key) =>
  createHash('sha256').update(key).digest('hex').slice(0, 12);

const isObject = (value) => value !== null && typeof value === 'object';

// Hop = how many reference resolutions deep a reference sits (1 = directly on
// entry.data). A reference at hop N is only expected to resolve if N <= ENRICH_LEVEL.
const hopOf = (path) => (path.match(/\.value\./g) || []).length + 1;

const walkReferences = (value, path = '$', references = [], chain = []) => {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      walkReferences(item, `${path}[${index}]`, references, chain),
    );
    return references;
  }

  if (!isObject(value)) {
    return references;
  }

  let childChain = chain;
  if (value['@type'] === '@builder.io/core:Reference') {
    const hop = hopOf(path);
    references.push({
      path,
      model: value.model,
      id: value.id,
      hop,
      nested: hop > 1,
      // Models of the enclosing references, outermost first.
      parentModels: chain,
      beyondEnrichLevel: hop > ENRICH_LEVEL,
      resolved: isObject(value.value) && isObject(value.value.data),
    });
    childChain = [...chain, value.model];
  }

  Object.entries(value).forEach(([key, child]) =>
    walkReferences(child, `${path}.${key}`, references, childChain),
  );
  return references;
};

const uniqueCachebust = () => `${Date.now()}-${randomUUID()}`;

const refKey = (reference) => `${reference.path}|${reference.model}|${reference.id}`;

// Request outcome categories. Only "ok" responses count towards reference analysis.
//   ok | http_error | parse_error | empty_results | network_error
const request = async ({ label, key, sequence }) => {
  const url = new URL(`https://cdn.builder.io/api/v3/content/${MODEL}`);
  url.searchParams.set('apiKey', key);
  url.searchParams.set('limit', '1');
  url.searchParams.set('locale', LOCALE);
  url.searchParams.set(`query.${CHANNEL_FIELD}`, CHANNEL_VALUE);
  url.searchParams.set('enrich', 'true');
  url.searchParams.set('enrichOptions.enrichLevel', String(ENRICH_LEVEL));
  url.searchParams.set('noCache', 'true');
  url.searchParams.set('cacheSeconds', '0');
  url.searchParams.set('cachebust', uniqueCachebust());

  const query = Object.fromEntries(url.searchParams.entries());
  delete query.apiKey;
  const startedAt = new Date().toISOString();
  const started = Date.now();

  const base = {
    sequence,
    label,
    model: MODEL,
    keyFingerprint: fingerprint(key),
    startedAt,
    query,
    outcome: 'ok',
    status: null,
    requestId: null,
    entryId: null,
    bodyBytes: 0,
    totalReferences: 0,
    unresolved: [],
    ignoredUnresolved: [],
    resolvedKeys: [],
  };

  let response;
  let body;
  try {
    response = await fetch(url, { headers: { Accept: 'application/json' } });
    body = await response.text();
  } catch (error) {
    return {
      ...base,
      outcome: 'network_error',
      error: String(error),
      durationMs: Date.now() - started,
    };
  }

  const common = {
    ...base,
    durationMs: Date.now() - started,
    status: response.status,
    requestId: response.headers.get('x-request-id'),
    bodyBytes: Buffer.byteLength(body),
  };

  if (!response.ok) {
    return { ...common, outcome: 'http_error', error: body.slice(0, 200) };
  }

  let json;
  try {
    json = JSON.parse(body);
  } catch (error) {
    return {
      ...common,
      outcome: 'parse_error',
      error: `${error}: ${body.slice(0, 200)}`,
    };
  }

  const entry = json.results?.[0];
  if (!entry) {
    return { ...common, outcome: 'empty_results' };
  }

  const references = walkReferences(entry.data || {});
  return {
    ...common,
    entryId: entry.id ?? null,
    totalReferences: references.length,
    // Unresolved references past the enrich level are expected, not failures.
    unresolved: references.filter(
      (reference) =>
        !reference.resolved &&
        !reference.beyondEnrichLevel &&
        !IGNORED_MODELS.has(reference.model),
    ),
    ignoredUnresolved: references.filter(
      (reference) =>
        !reference.resolved &&
        !reference.beyondEnrichLevel &&
        IGNORED_MODELS.has(reference.model),
    ),
    resolvedKeys: references.filter((r) => r.resolved).map(refKey),
  };
};

// Direct fetch (no enrich) to learn whether an unresolved reference's target
// is actually retrievable. Separates "target missing/unpublished" from "enrich flaked".
const targetExists = async ({ key, model, id }) => {
  const url = new URL(`https://cdn.builder.io/api/v3/content/${model}`);
  url.searchParams.set('apiKey', key);
  url.searchParams.set('limit', '1');
  url.searchParams.set('locale', LOCALE);
  url.searchParams.set('query.id', id);
  url.searchParams.set('noCache', 'true');
  url.searchParams.set('cachebust', uniqueCachebust());
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) return `http_${response.status}`;
    const json = await response.json();
    return json.results?.length ? 'exists' : 'not_found';
  } catch (error) {
    return 'check_failed';
  }
};

const spaces = [
  { label: 'main', key: BUILDER_MAIN_PUBLIC_API_KEY },
  { label: 'staging', key: BUILDER_STAGING_PUBLIC_API_KEY },
];

const MAX_TARGET_CHECKS = 50;

const main = async () => {
  const results = [];
  let sequence = 1;

  for (let round = 0; round < RUNS; round += 1) {
    for (const space of spaces) {
      const result = await request({ ...space, sequence });
      sequence += 1;
      results.push(result);
      const status =
        result.outcome !== 'ok'
          ? result.outcome.toUpperCase()
          : result.unresolved.length
            ? 'UNRESOLVED'
            : 'ok';
      console.log(
        `${String(result.sequence).padStart(3)} ${result.label.padEnd(8)} model=${result.model} ${status.padEnd(14)} status=${result.status ?? '-'} duration=${result.durationMs}ms entry=${result.entryId ?? '-'} refs=${result.totalReferences} unresolved=${result.unresolved.length} requestId=${result.requestId ?? '-'}`,
      );
      for (const reference of result.unresolved) {
        const via = reference.parentModels.length
          ? ` via ${reference.parentModels.join(' > ')}`
          : '';
        console.log(
          `      unresolved ${reference.model} id=${reference.id} hop=${reference.hop}${via} path=${reference.path}`,
        );
      }
    }
  }

  // Baseline per (space, entry): every reference that resolved in ANY run of that entry.
  const baselines = new Map();
  for (const result of results.filter((r) => r.outcome === 'ok')) {
    const id = `${result.label}|${result.entryId}`;
    const set = baselines.get(id) ?? new Set();
    result.resolvedKeys.forEach((k) => set.add(k));
    baselines.set(id, set);
  }
  for (const result of results) {
    if (result.outcome !== 'ok') {
      result.missingFromBaseline = 0;
      continue;
    }
    const baseline = baselines.get(`${result.label}|${result.entryId}`);
    const have = new Set(result.resolvedKeys);
    // Includes children that vanished because their parent reference was unresolved.
    const missing = [...baseline].filter((k) => !have.has(k));
    result.missingFromBaseline = missing.length;
    // Same count split by referenced model, so nested models show up by name.
    result.missingByModel = {};
    for (const k of missing) {
      const model = k.split('|')[1];
      result.missingByModel[model] = (result.missingByModel[model] ?? 0) + 1;
    }
  }

  // Verify unresolved targets directly (deduped, capped).
  const keyByLabel = Object.fromEntries(spaces.map((s) => [s.label, s.key]));
  const targets = new Map();
  for (const result of results) {
    for (const reference of result.unresolved) {
      const id = `${result.label}|${reference.model}|${reference.id}`;
      if (!targets.has(id) && targets.size < MAX_TARGET_CHECKS) {
        targets.set(id, { label: result.label, ...reference });
      }
    }
  }
  const targetStatus = {};
  for (const [id, t] of targets) {
    targetStatus[id] = await targetExists({
      key: keyByLabel[t.label],
      model: t.model,
      id: t.id,
    });
  }
  for (const result of results) {
    for (const reference of result.unresolved) {
      reference.targetCheck =
        targetStatus[`${result.label}|${reference.model}|${reference.id}`] ??
        'not_checked';
    }
  }

  const summary = Object.fromEntries(
    spaces.map(({ label }) => {
      const spaceResults = results.filter((result) => result.label === label);
      const ok = spaceResults.filter((result) => result.outcome === 'ok');
      const byOutcome = {};
      spaceResults.forEach((result) => {
        byOutcome[result.outcome] = (byOutcome[result.outcome] ?? 0) + 1;
      });
      const failed = ok.filter((result) => result.unresolved.length > 0);
      const flaky = ok.filter((result) => result.missingFromBaseline > 0);
      const unresolved = failed.flatMap((result) => result.unresolved);
      const distinctEntries = new Set(ok.map((result) => result.entryId));
      return [
        label,
        {
          requests: spaceResults.length,
          outcomes: byOutcome,
          validResponses: ok.length,
          distinctEntryIds: [...distinctEntries],
          requestsWithUnresolved: failed.length,
          requestsMissingVsBaseline: flaky.length,
          // Rates use valid responses as the denominator so errors don't read as passes.
          unresolvedRatePercent: ok.length
            ? Number(((failed.length / ok.length) * 100).toFixed(2))
            : null,
          unresolvedReferences: unresolved.length,
          topLevelFailures: unresolved.filter((r) => r.hop === 1).length,
          ignoredUnresolved: ok.flatMap((r) => r.ignoredUnresolved).length,
          nestedFailures: unresolved.filter((r) => r.nested).length,
          // Unresolved references grouped by the model they point to.
          unresolvedByModel: unresolved.reduce((acc, r) => {
            const m = (acc[r.model] ??= {
              count: 0,
              nested: 0,
              hops: {},
              parents: {},
              targetChecks: {},
            });
            m.count += 1;
            if (r.nested) m.nested += 1;
            m.hops[r.hop] = (m.hops[r.hop] ?? 0) + 1;
            const parent = r.parentModels.join(' > ') || '(entry)';
            m.parents[parent] = (m.parents[parent] ?? 0) + 1;
            m.targetChecks[r.targetCheck] =
              (m.targetChecks[r.targetCheck] ?? 0) + 1;
            return acc;
          }, {}),
          // Requests where references of a model that resolved in other runs were
          // absent here (includes children hidden by an unresolved parent).
          missingVsBaselineByModel: flaky.reduce((acc, result) => {
            for (const [model, n] of Object.entries(result.missingByModel)) {
              const m = (acc[model] ??= { requests: 0, maxInOneRequest: 0 });
              m.requests += 1;
              m.maxInOneRequest = Math.max(m.maxInOneRequest, n);
            }
            return acc;
          }, {}),
          maxMissingVsBaselineInOneRequest: Math.max(
            0,
            ...ok.map((result) => result.missingFromBaseline),
          ),
          unresolvedTargetChecks: unresolved.reduce((acc, r) => {
            acc[r.targetCheck] = (acc[r.targetCheck] ?? 0) + 1;
            return acc;
          }, {}),
        },
      ];
    }),
  );

  // Drop bulky in-memory data from the written output.
  const sanitized = results.map(({ resolvedKeys, ...rest }) => rest);

  writeFileSync(
    output,
    `${JSON.stringify(
      {
        audit: {
          model: MODEL,
          ignoredModels: [...IGNORED_MODELS],
          locale: LOCALE,
          channel: { field: CHANNEL_FIELD, value: CHANNEL_VALUE },
          runsPerSpace: RUNS,
          enrichLevel: ENRICH_LEVEL,
          cacheControls: [
            'noCache=true',
            'cacheSeconds=0',
            'unique cachebust per request',
          ],
          spaces: spaces.map(({ label, key }) => ({
            label,
            keyFingerprint: fingerprint(key),
          })),
        },
        results: sanitized,
        summary,
      },
      null,
      2,
    )}\n`,
  );

  console.log(JSON.stringify({ summary, output }, null, 2));
  console.log(`Sanitized results: ${output}`);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
