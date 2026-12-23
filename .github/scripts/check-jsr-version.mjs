import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";

const SEMVER_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const JSR_NAME_PATTERN = /^@[a-z0-9-]+\/[a-z0-9-]+$/;

function parseArgs(argv) {
  let packageDir = "packages/gh-activity";
  let checkRegistry = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--package-dir") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("Missing value for --package-dir");
      }
      packageDir = value;
      i += 1;
    } else if (arg === "--check-registry") {
      checkRegistry = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { packageDir, checkRegistry };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeGitHubOutput(entries) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    return;
  }
  const lines = Object.entries(entries).map(
    ([key, value]) => `${key}=${String(value)}`,
  );
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function writeStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    return;
  }
  appendFileSync(summaryPath, `${markdown}\n`, "utf8");
}

async function checkPublishedOnJsr(name, version) {
  const metaUrl = `https://jsr.io/${name}/meta.json`;
  const response = await fetch(metaUrl, {
    headers: { Accept: "application/json" },
  });

  if (response.status === 404) {
    console.log(
      `JSR package ${name} metadata not found (HTTP 404); treating ${version} as unpublished.`,
    );
    return false;
  }

  if (!response.ok) {
    throw new Error(
      `Failed to query JSR metadata at ${metaUrl} (HTTP ${response.status})`,
    );
  }

  const meta = await response.json();
  if (
    typeof meta !== "object" ||
    meta === null ||
    typeof meta.versions !== "object" ||
    meta.versions === null ||
    Array.isArray(meta.versions)
  ) {
    throw new Error(`Unexpected JSR metadata shape from ${metaUrl}`);
  }

  return Object.hasOwn(meta.versions, version);
}

async function main() {
  const { packageDir, checkRegistry } = parseArgs(process.argv.slice(2));
  const resolvedDir = path.resolve(packageDir);
  const jsrJsonPath = path.join(resolvedDir, "jsr.json");
  const pkgJsonPath = path.join(resolvedDir, "package.json");

  const jsrJson = readJson(jsrJsonPath);
  const pkgJson = readJson(pkgJsonPath);

  if (
    typeof jsrJson.name !== "string" ||
    !JSR_NAME_PATTERN.test(jsrJson.name)
  ) {
    throw new Error(
      `Invalid JSR package name "${String(jsrJson.name)}" in ${jsrJsonPath}`,
    );
  }

  if (
    typeof jsrJson.version !== "string" ||
    !SEMVER_PATTERN.test(jsrJson.version)
  ) {
    throw new Error(
      `Invalid SemVer version "${String(jsrJson.version)}" in ${jsrJsonPath}`,
    );
  }

  if (jsrJson.name !== pkgJson.name) {
    throw new Error(
      `Package name mismatch: jsr.json has "${jsrJson.name}", package.json has "${String(pkgJson.name)}"`,
    );
  }

  if (jsrJson.version !== pkgJson.version) {
    throw new Error(
      `Version mismatch: jsr.json has "${jsrJson.version}", package.json has "${String(pkgJson.version)}"`,
    );
  }

  console.log(
    `Verified package manifest sync: ${jsrJson.name}@${jsrJson.version}`,
  );

  if (!checkRegistry) {
    writeGitHubOutput({
      name: jsrJson.name,
      version: jsrJson.version,
    });
    return;
  }

  const alreadyPublished = await checkPublishedOnJsr(
    jsrJson.name,
    jsrJson.version,
  );
  const shouldPublish = !alreadyPublished;

  writeGitHubOutput({
    name: jsrJson.name,
    version: jsrJson.version,
    already_published: alreadyPublished,
    should_publish: shouldPublish,
  });

  if (alreadyPublished) {
    const message = `${jsrJson.name}@${jsrJson.version} is already published on JSR. Skipping publish.`;
    console.log(message);
    writeStepSummary(
      `Skipped publishing: \`${jsrJson.name}@${jsrJson.version}\` is already on JSR.`,
    );
  } else {
    console.log(
      `${jsrJson.name}@${jsrJson.version} is not yet published on JSR. Proceeding with publish.`,
    );
  }
}

await main();
