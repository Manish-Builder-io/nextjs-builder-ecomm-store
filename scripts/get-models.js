#!/usr/bin/env node

/**
 * Fetch all models (or a single model by ID) using the Builder Admin GraphQL API.
 *
 * Usage:
 *   node scripts/get-models.js              # list all models
 *   node scripts/get-models.js MODEL_ID     # get a single model by ID
 *
 * Environment variables:
 *   - BUILDER_PRIVATE_KEY (required): Private Builder API key (bpk-***).
 *
 * Documentation: https://www.builder.io/c/docs/admin-api-content#get-models
 */

import process from "node:process";

const ADMIN_API_ENDPOINT = "https://cdn.builder.io/api/v2/admin";
const PRIVATE_KEY = process.env.BUILDER_PRIVATE_KEY || "";

async function main() {
  if (!PRIVATE_KEY) {
    console.error("❌  Missing BUILDER_PRIVATE_KEY environment variable.");
    process.exit(1);
  }

  const [, , modelId] = process.argv;

  if (modelId) {
    await getModel(modelId);
  } else {
    await getModels();
  }
}

main().catch((error) => {
  console.error("❌  Unexpected error.");
  console.error(error);
  process.exit(1);
});

// ── Queries ────────────────────────────────────────────────────────────────────

async function getModels() {
  console.info("ℹ️  Fetching all models…");

  const query = /* GraphQL */ `
    query GetModels {
      models {
        id
        name
      }
    }
  `;

  const { response, result } = await graphqlRequest(query);

  if (!response.ok || result.errors) {
    console.error("❌  Failed to fetch models.");
    printErrors(result.errors);
    process.exit(1);
  }

  const models = result.data?.models ?? [];

  console.info(`✅  Found ${models.length} model(s) (all kinds).\n`);
  for (const m of [...models].sort((a, b) => a.name.localeCompare(b.name))) {
    console.info(`${m.name}  ${m.id}`);
  }
}

async function getModel(id) {
  console.info(`ℹ️  Fetching model (${id})…`);

  const query = /* GraphQL */ `
    query GetModel($id: String!) {
      model(id: $id) {
        id
        name
      }
    }
  `;

  const { response, result } = await graphqlRequest(query, { id });

  if (!response.ok || result.errors) {
    console.error("❌  Failed to fetch model.");
    printErrors(result.errors);
    process.exit(1);
  }

  const model = result.data?.model;
  if (!model) {
    console.error(`❌  No model found with id: ${id}`);
    process.exit(1);
  }

  console.info(`${model.name}  ${model.id}`);
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function printErrors(errors) {
  if (errors) errors.forEach((e) => console.error(` • ${e.message}`));
}

async function graphqlRequest(query, variables = {}) {
  const response = await fetch(ADMIN_API_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${PRIVATE_KEY}`,
    },
    body: JSON.stringify({ query, variables }),
  });

  const result = await response.json();
  return { response, result };
}
