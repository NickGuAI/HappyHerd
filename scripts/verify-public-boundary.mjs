#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const baselineTag = 'happyherd-owned-baseline-2026-08-02';
const ownedTagPattern = /^(?:happyherd-|happy-upstream-base-)/;
const organizationExample = 'examples/pmai-happyherd-agent/';
const organizationMarker = new RegExp(['pm', 'ai'].join('') + '(?:[-_]|\\b)', 'i');
const organizationNameMarker = new RegExp(['pioneering', 'minds'].join('\\s+'), 'i');
const personalIdentityMarkers = [
  new RegExp(['nick', 'guai'].join(''), 'i'),
  new RegExp(['nick', 'gu'].join('[\\s._-]*'), 'i'),
];
const approvedPublicSupportUrl = ['https://buymeacoffee.com/', 'nick', 'guy'].join('');
const approvedPublicSupportPattern = new RegExp(
  `${approvedPublicSupportUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
    + `(?=$|[\\s)"'\\]}>]|[.,](?:$|[\\s)"'\\]}>]))`,
  'g',
);
const approvedRepositoryOwner = ['Nick', 'GuAI'].join('');
const approvedRepositoryUrlPattern = new RegExp(
  `https://(?:github\\.com|raw\\.githubusercontent\\.com)/${approvedRepositoryOwner}/HappyHerd`
    + `(?=$|/|[\\s)"'\\x60\\]}>]|[.,](?:$|[\\s)"'\\x60\\]}>]))`,
  'g',
);
const approvedRepositoryDisplayPattern = new RegExp(
  `(?<![A-Za-z0-9._/@#])${approvedRepositoryOwner}/HappyHerd`
    + `(?=$|[\\s)"'\\x60\\]}>]|[.,](?:$|[\\s)"'\\x60\\]}>]))`,
  'g',
);
// The README and product guide point readers to the public BellOx repository.
// Only that exact GitHub repository URL is approved, not its owner in general.
const approvedCompanionRepositoryUrlPattern = new RegExp(
  `https://github\\.com/${approvedRepositoryOwner}/Bell-Ox`
    + `(?=$|/|[\\s)"'\\x60\\]}>]|[.,](?:$|[\\s)"'\\x60\\]}>]))`,
  'g',
);
// These two files are byte-identical to the explicitly approved public upstream
// 4b7d763ee3afda04985f3210b9cb9acf9359c7d9. Their license copyright and registry
// deprecation metadata contain public maintainer attribution, not operator data.
// Only the email classification is exempted, only for these exact bytes. Edited
// copies and every secret/identity/path rule remain subject to the normal scan.
const publicUpstreamAttributionDigests = new Map([
  // Exact imported protocol fixtures: SSH GitHub URLs and URL userinfo are
  // protocol syntax, not contact identities; preserve the tested real hosts.
  /* rename:preserve */
  ['native/packages/happy-agent-modules/tests/git/repositoryFacts.test.ts', '63fb3f947787e59abfe84b93aa884b0965978f290bdcc01c93a53f9d36fe076d'],
  ['native/packages/happy-agent-modules/tests/projects/ProjectModule.test.ts', 'e3952b3326d17a627117bd1f93017a5ab11b8f8807bd25c01e1a0d74debec565'],
  ['native/packages/happy-agent-modules/tests/projects/ProjectCreationTools.test.ts', '458d638325ff4fdffd95b49fa00a52636249e97935649a6fd95d0b7d4f5e3ca9'],
  ['native/packages/happy-agent-modules/tests/config/liveConfiguration.test.ts', 'ecb976fc8f0b6a8c7eee53198b2d19d07262202d60bd1f90f732643ec24fd88c'],
  /* /rename:preserve */

  // #297 relocates the upstream tmux implementation while retaining its MIT
  // copyright email verbatim. Only this exact reviewed file exempts that email.
  ['server/packages/happyherd-cli/src/utils/tmux.ts', '14fc502b57b164a300e565863bd91495fee478ed0d43dcb96f622464d7527f02'],
  ['server/packages/expo-tailcat/THIRD_PARTY_NOTICES.md', 'b0f17fb7be35a36808512d31e809528c4109e6902aee119ace15e2db07cb8476'],
  ['server/packages/expo-tailcat/example/pnpm-lock.yaml', 'dd87d87b5bf4f9846c6bb588fdf68ae90f5ea25b72ac3aeb36c8e9cb5a26cc1d'],
]);

function isExactPublicUpstreamAttribution(path, text) {
  const expected = publicUpstreamAttributionDigests.get(path);
  return expected !== undefined && createHash('sha256').update(text).digest('hex') === expected;
}

// Exact imported runtime contracts: the Linux service HOME is a fixed sandbox
// identity, and the Windows diff contains an upstream synthetic path as context.
// Only home-path classification is exempted for these exact public source bytes;
// edited files and every credential/email/identity rule remain fully scanned.
/* rename:preserve */
const publicNativeHomeContractDigests = new Map([
  ['native/packages/happy-agent-supervisor/native/supervisor/src/exec.rs', '7374f41a455293036498bb3ddb72e6d261da53a5dec915e1e771fb97d45f3663'],
  ['native/packages/happy-agent-supervisor/native/supervisor/tests/services.rs', '84565ffd68578c28d44575f0aa60c747dfbf35cf89c35b598c67305ecc5e9acf'],
  ['native/packages/happy-agent-supervisor/native/windows/happy.patch', 'b6b525a1213b9f99def5ef6a54a547f971c98f2466eb1d604c7fafb933e323d4'],
]);
/* /rename:preserve */
function isExactNativeHomeContract(path, text) {
  const expected = publicNativeHomeContractDigests.get(path);
  return expected !== undefined && createHash('sha256').update(text).digest('hex') === expected;
}

const maxTextBytes = 2 * 1024 * 1024;
const canonicalMaintainerName = 'HappyHerd Maintainers';
const canonicalMaintainerEmail = 'maintainers@happyherd.example';
const githubCommitterEmail = ['noreply', '@', 'github.com'].join('');
// Fixed object IDs qualify only for the hosted signature check.
const ownedSignatureBaseline = new Set(JSON.parse(readFileSync(
  new URL('./owned-signature-baseline.json', import.meta.url), 'utf8',
)));
// These immutable commits are already on protected main. Pinning their exact
// object IDs repairs future verification without accepting any other
// non-canonical metadata. The first has a canonical author but a legacy hosted
// committer; the second is a .dev-only skill commit that bypassed the ordinary
// identity workflow before the next product change exercised this verifier.
const normalizedHistoricalCommitIds = new Set([
  '077796f5babd66c8b1c55d2b72ae1c6a1fc57cd6',
  '53e5539d7def293ea5730a24c6c0b6be61843867',
]);

const secretPatterns = [
  ['OpenAI-style secret', /\bsk-(?:proj|ant|live|test)-[A-Za-z0-9_-]{16,}\b/g],
  ['Brevo-style secret', /\bxkeysib-[A-Za-z0-9_-]{24,}\b/g],
  ['Tavily-style secret', /\btvly-(?:dev|prod)-[A-Za-z0-9_-]{16,}\b/g],
  ['GitHub-style secret', /\bgh[opusr]_[A-Za-z0-9]{20,}\b/g],
  ['Vercel-style secret', /\bvcp_[A-Za-z0-9_-]{20,}\b/g],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['Google API key', /\bAIza[A-Za-z0-9_-]{30,}\b/g],
  ['private key block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g],
  ['Discord-style token', /\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}\b/g],
];

function git(args, options = {}) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: options.binary ? null : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function nulList(value) {
  return value.split('\0').filter(Boolean);
}

function isText(buffer) {
  return buffer.length <= maxTextBytes && !buffer.subarray(0, 8192).includes(0);
}

function inspectText(path, text) {
  const findings = [];
  const normalizedPath = path.replaceAll('\\', '/');
  const isOrganizationExample = normalizedPath.startsWith(organizationExample);

  if (/\.env(?:\.|$)/i.test(normalizedPath) && !/\.env\.example$/i.test(normalizedPath)) {
    findings.push('tracked environment file is not an example');
  }
  if (!isOrganizationExample && organizationMarker.test(normalizedPath)) {
    findings.push('organization-specific path outside its named example');
  }

  const withoutExampleReferences = text.replaceAll(organizationExample, '');
  organizationMarker.lastIndex = 0;
  organizationNameMarker.lastIndex = 0;
  if (
    !isOrganizationExample
    && (
      organizationMarker.test(withoutExampleReferences)
      || organizationNameMarker.test(withoutExampleReferences)
    )
  ) {
    findings.push('organization-specific content outside its named example');
  }

  for (const match of text.matchAll(/\/home\/([A-Za-z0-9._-]+)/g)) {
    if (!['user', 'example-user', 'runner', 'me', 'test', 'second'].includes(match[1].toLowerCase())
      && !match[1].startsWith('.')
      && !isExactNativeHomeContract(normalizedPath, text)) {
      findings.push('operator-specific POSIX home path');
    }
  }
  for (const match of text.matchAll(/[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)/gi)) {
    if (!['user', 'exampleuser'].includes(match[1].toLowerCase())
      && !isExactNativeHomeContract(normalizedPath, text)) {
      findings.push('operator-specific Windows home path');
    }
  }
  if (/\.happyherd\/commanders\/[0-9a-f]{8}-[0-9a-f-]{27,}/i.test(text)) {
    findings.push('concrete private Commander identifier');
  }
  for (const url of text.match(/https?:\/\/[^\s)"'`\]}>]+/g) ?? []) {
    const withoutApprovedUrlIdentity = url
      .replace(approvedPublicSupportPattern, '')
      .replace(approvedRepositoryUrlPattern, '')
      .replace(approvedCompanionRepositoryUrlPattern, '');
    if (personalIdentityMarkers.some((pattern) => pattern.test(withoutApprovedUrlIdentity))) {
      findings.push('operator-specific personal identity');
    }
  }
  const withoutApprovedPublicIdentity = text
    .replace(approvedPublicSupportPattern, '')
    .replace(approvedRepositoryUrlPattern, '')
    .replace(approvedCompanionRepositoryUrlPattern, '')
    .replace(approvedRepositoryDisplayPattern, '');
  if (personalIdentityMarkers.some((pattern) => pattern.test(withoutApprovedPublicIdentity))) {
    findings.push('operator-specific personal identity');
  }

  if (normalizedPath !== 'server/pnpm-lock.yaml'
    && !normalizedPath.startsWith('server/.agents/')
    && !isExactPublicUpstreamAttribution(normalizedPath, text)) {
    for (const email of text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []) {
      const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
      if (
        domain !== 'example.com'
        && !domain.endsWith('.example')
        && domain !== 'users.noreply.github.com'
        && !domain.endsWith('.invalid')
        && !domain.endsWith('.local')
      ) {
        findings.push('non-example email address');
      }
    }
  }
  for (const [label, pattern] of secretPatterns) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) findings.push(label);
  }
  return [...new Set(findings)];
}

export function syntheticPullRequestMergeParents({ commit, subject, record, env = process.env }) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || env.GITHUB_SHA !== commit) return null;
  if (record.length !== 3) return null;

  const match = /^Merge ([0-9a-f]{40}) into ([0-9a-f]{40})$/.exec(subject);
  if (!match) return null;

  const [, firstParentCommit, branchHead] = record;
  const [, subjectBranchHead, subjectFirstParent] = match;
  if (firstParentCommit !== subjectFirstParent || branchHead !== subjectBranchHead) return null;
  return { firstParentCommit, branchHead };
}

function branchCommitIds(firstParentCommit, branchHead) {
  return git([
    'rev-list', '--first-parent', '--reverse', `${firstParentCommit}..${branchHead}`,
  ]).trim().split('\n').filter(Boolean);
}

function ownedCommitIds() {
  const owned = new Set();
  let firstParent = [];
  try {
    firstParent = git(['rev-list', '--first-parent', '--reverse', 'HEAD'])
      .trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }

  for (const commit of firstParent) {
    const subject = git(['show', '-s', '--format=%s', commit]).trim();
    const record = git(['rev-list', '--parents', '-n', '1', commit]).trim().split(/\s+/);
    const syntheticParents = syntheticPullRequestMergeParents({ commit, subject, record });

    // GitHub creates a temporary merge object for pull_request workflows. Its
    // author/committer belong to the hosting operation, not to repository
    // history, so do not treat that ephemeral node as an owned commit. The
    // actual PR commits remain fully scanned through the second parent.
    if (syntheticParents) {
      for (const branchCommit of branchCommitIds(
        syntheticParents.firstParentCommit,
        syntheticParents.branchHead,
      )) owned.add(branchCommit);
      continue;
    }

    owned.add(commit);
    if (!/^Merge pull request #[0-9]+ from [A-Za-z0-9_.-]+\/\S+$/.test(subject)) continue;
    if (record.length !== 3) continue;
    const [, firstParentCommit, branchHead] = record;
    for (const branchCommit of branchCommitIds(firstParentCommit, branchHead)) {
      owned.add(branchCommit);
    }
  }

  return [...owned];
}

export function canonicalCommitIdentityText({
  commit,
  authorName,
  authorEmail,
  committerName,
  committerEmail,
  subject,
  message,
  rawCommit,
  parentCount,
}) {
  const canonicalIdentity = `${canonicalMaintainerName} <${canonicalMaintainerEmail}>`;
  const canonicalTrailer = `Co-authored-by: ${canonicalIdentity}`;
  const canonicalAuthor = authorName === canonicalMaintainerName
    && authorEmail === canonicalMaintainerEmail;
  const canonicalCommitter = committerName === canonicalMaintainerName
    && committerEmail === canonicalMaintainerEmail;
  const canonicalCommit = canonicalAuthor && canonicalCommitter;
  const hostedNoReplyAuthor = /^[^@]+@users\.noreply\.github\.com$/i.test(authorEmail);
  const acceptedGitHubCommit = committerName === 'GitHub'
    && committerEmail === githubCommitterEmail
    && (/^gpgsig -----BEGIN PGP SIGNATURE-----$/m.test(rawCommit)
      || ownedSignatureBaseline.has(commit));
  const acceptedGitHubSquash = parentCount === 1
    && acceptedGitHubCommit
    && (canonicalAuthor || hostedNoReplyAuthor)
    && (canonicalAuthor || message.split(/\r?\n/).includes(canonicalTrailer));
  const pullRequestMergeMatch = /^Merge pull request #([0-9]+) from [A-Za-z0-9_.-]+\/\S+$/.exec(subject);
  const acceptedGitHubPullRequestMerge = parentCount === 2
    && acceptedGitHubCommit
    && (canonicalAuthor || hostedNoReplyAuthor)
    && pullRequestMergeMatch;
  const normalizedHistoricalCommit = normalizedHistoricalCommitIds.has(commit);

  // GitHub authors permanent squash and structural pull-request merge objects
  // with the merging account even when every branch commit uses the canonical
  // maintainer identity. Require the signature or a pinned object ID, plus the
  // exact hosting form. Branch commits remain independently scanned and every
  // near miss fails closed.
  if (acceptedGitHubPullRequestMerge) {
    return `${canonicalIdentity}\n${canonicalIdentity}\nMerge pull request #${pullRequestMergeMatch[1]}`;
  }
  return canonicalCommit || acceptedGitHubSquash || normalizedHistoricalCommit
    ? `${canonicalIdentity}\n${canonicalIdentity}\n${subject}`
    : null;
}

function commitIdentityEntries() {
  return ownedCommitIds().map((commit) => {
    const [authorName, authorEmail, committerName, committerEmail, subject, message] = git([
      'show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce%x00%s%x00%B', commit,
    ]).split('\0');
    const record = git(['rev-list', '--parents', '-n', '1', commit]).trim().split(/\s+/);
    const text = canonicalCommitIdentityText({
      commit,
      authorName,
      authorEmail,
      committerName,
      committerEmail,
      subject,
      message,
      rawCommit: git(['cat-file', 'commit', commit]),
      parentCount: record.length - 1,
    });
    return {
      path: `history/${commit.slice(0, 12)}-commit-metadata.txt`,
      text: text ?? '',
      ...(text === null ? { rule: 'non-canonical owned identity' } : {}),
    };
  });
}

function ownedTagMetadataEntries() {
  let tags = [];
  try {
    tags = git(['tag', '--list']).trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }

  return tags.filter((tag) => ownedTagPattern.test(tag)).map((tag) => ({
    path: `history/tag-${tag}-metadata.txt`,
    text: git([
      'for-each-ref',
      '--format=%(taggername) %(taggeremail)%n%(contents:subject)',
      `refs/tags/${tag}`,
    ]),
  }));
}

export function inspectEntries(entries, env = process.env) {
  const extraMarkers = (env.HAPPYHERD_BOUNDARY_EXTRA_MARKERS ?? '')
    .split(/\r?\n/).map((marker) => marker.trim()).filter(Boolean)
    .map((marker) => marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const extraPattern = extraMarkers.length > 0
    ? new RegExp(extraMarkers.join('|'), 'gi') : null;
  const redact = (value) => extraPattern ? value.replace(extraPattern, '[marker]') : value;
  const findings = [];
  for (const entry of entries) {
    const path = redact(entry.displayPath ?? entry.path);
    if (entry.rule) findings.push({ path, rule: redact(entry.rule) });
    for (const rule of inspectText(entry.path, entry.text)) {
      findings.push({ path, rule: redact(rule) });
    }
    if (extraPattern) {
      extraPattern.lastIndex = 0;
      if (extraPattern.test(`${entry.path}\n${entry.text}`)) {
        findings.push({ path, rule: 'extra boundary marker' });
      }
    }
  }
  return findings;
}

function currentOwnedPaths() {
  const tracked = nulList(git(['ls-files', '-z']));
  let changed = [];
  try {
    git(['rev-parse', '--verify', `${baselineTag}^{commit}`]);
    // Exact path-only relocations retain already-public upstream bytes. Any
    // content edit makes the destination an addition and receives the full scan.
    changed = nulList(git(['diff', '--find-renames=100%', '--diff-filter=ACMT', '--name-only', '-z', baselineTag, '--']));
  } catch {
    changed = tracked;
  }
  const untracked = nulList(git(['ls-files', '--others', '--exclude-standard', '-z']));
  return [...new Set([
    ...tracked.filter((path) => !path.startsWith('server/')),
    ...changed,
    ...untracked,
  ])].sort();
}

function currentEntries() {
  const entries = [];
  for (const path of currentOwnedPaths()) {
    try {
      const buffer = readFileSync(resolve(repoRoot, path));
      if (isText(buffer)) entries.push({ path, text: buffer.toString('utf8') });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return entries;
}

function historyEntries() {
  let commits = [];
  try {
    // Inspect the distribution's first-parent series. Merged upstream commits
    // are independently constrained to the trusted public remote by the patch
    // discipline gate; scanning their raw, unprefixed source would incorrectly
    // classify upstream contributor identities as HappyHerd-owned content.
    commits = git(['rev-list', '--first-parent', '--reverse', `${baselineTag}..HEAD`]).trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const entries = [];
  for (const commit of commits) {
    const paths = nulList(git(['diff-tree', '--find-renames=100%', '--no-commit-id', '--name-only', '--diff-filter=AMC', '-r', '-z', commit]));
    for (const path of paths) {
      let buffer;
      try {
        buffer = git(['show', `${commit}:${path}`], { binary: true });
      } catch {
        continue;
      }
      if (isText(buffer)) entries.push({
        path,
        displayPath: `${commit.slice(0, 12)}:${path}`,
        text: buffer.toString('utf8'),
      });
    }
  }
  return entries;
}

function main() {
  const findings = inspectEntries([
    ...currentEntries(),
    ...(process.argv.includes('--current-only') ? [] : [
      ...historyEntries(),
      ...commitIdentityEntries(),
      ...ownedTagMetadataEntries(),
    ]),
  ]);
  if (findings.length > 0) {
    for (const finding of findings.slice(0, 100)) {
      process.stderr.write(`public-boundary: ${finding.path}: ${finding.rule}\n`);
    }
    if (findings.length > 100) {
      process.stderr.write(`public-boundary: ${findings.length - 100} additional findings omitted\n`);
    }
    process.exit(1);
  }
  process.stdout.write('public-boundary: ok\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    if (!process.env.HAPPYHERD_BOUNDARY_EXTRA_MARKERS?.trim()) throw error;
    process.stderr.write('public-boundary: inspection failed\n');
    process.exit(1);
  }
}
