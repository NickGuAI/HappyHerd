#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalCommitIdentityText,
  inspectEntries,
  syntheticPullRequestMergeParents,
} from './verify-public-boundary.mjs';
import { hasExactMarkdownLink } from './verify-community-contract.mjs';

const inspect = (path, text, env = {}) => inspectEntries([{ path, text }], env).map(({ rule }) => rule);

const relocatedAttributionPath = 'server/packages/happyherd-cli/src/utils/tmux.ts';
const relocatedAttribution = readFileSync(new URL(`../${relocatedAttributionPath}`, import.meta.url), 'utf8');
assert.deepEqual(inspect(relocatedAttributionPath, relocatedAttribution), []);
assert(inspect(relocatedAttributionPath, relocatedAttribution + '\n// changed\n').includes('non-example email address'));
assert(inspect('other.ts', relocatedAttribution).includes('non-example email address'));

// Imported native contracts qualify only at the reviewed path and exact bytes.
// A moved/edited copy still fails, and no wider native subtree is exempted.
/* rename:preserve */
for (const [file, rule] of [
  ['native/packages/happy-agent-supervisor/native/supervisor/src/exec.rs', 'operator-specific POSIX home path'],
  ['native/packages/happy-agent-supervisor/native/supervisor/tests/services.rs', 'operator-specific POSIX home path'],
  ['native/packages/happy-agent-supervisor/native/windows/happy.patch', 'operator-specific Windows home path'],
]) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  assert.deepEqual(inspect(file, text), []);
  assert(inspect(file, text + '\n// changed\n').includes(rule));
  assert(inspect('other.txt', text).includes(rule));
  assert(inspect(file, text + ['sk-', 'proj-', 'a'.repeat(32)].join('')).includes('OpenAI-style secret'));
}
/* /rename:preserve */

/* rename:preserve */
for (const file of [
  'native/packages/happy-agent-modules/tests/git/repositoryFacts.test.ts',
  'native/packages/happy-agent-modules/tests/projects/ProjectModule.test.ts',
  'native/packages/happy-agent-modules/tests/projects/ProjectCreationTools.test.ts',
  'native/packages/happy-agent-modules/tests/config/liveConfiguration.test.ts',
]) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  assert.deepEqual(inspect(file, text), []);
  assert(inspect(file, text + '\n// changed\n').includes('non-example email address'));
  assert(inspect('other.ts', text).includes('non-example email address'));
}
/* /rename:preserve */

assert.deepEqual(inspect('README.md', 'Generic public documentation.'), []);
assert.deepEqual(
  inspect('docs/example.md', 'See examples/' + ['pm', 'ai-happyherd-agent/'].join('') + ' for an organization example.'),
  [],
);
assert(inspect('packages/core.ts', ['PM', 'AI-specific route'].join('')).includes(
  'organization-specific content outside its named example',
));
assert.deepEqual(
  inspect('examples/' + ['pm', 'ai-happyherd-agent/README.md'].join(''), ['PM', 'AI example'].join('')),
  [],
);
assert(inspect('docs/path.md', ['/home/', 'real-person', '/workspace'].join('')).includes(
  'operator-specific POSIX home path',
));
assert(inspect('README.md', ['Nick', 'GuAI'].join('')).includes(
  'operator-specific personal identity',
));
const approvedSupportUrl = ['https://buymeacoffee.com/', 'nick', 'guy'].join('');
assert.deepEqual(inspect('README.md', `Support HappyHerd at ${approvedSupportUrl}.`), []);
assert(inspect('README.md', `${approvedSupportUrl}-unapproved`).includes(
  'operator-specific personal identity',
));
const approvedRepositoryOwner = ['Nick', 'GuAI'].join('');
for (const url of [
  `https://github.com/${approvedRepositoryOwner}/HappyHerd`,
  `https://raw.githubusercontent.com/${approvedRepositoryOwner}/HappyHerd/main/install.sh`,
]) {
  assert.deepEqual(inspect('README.md', `Install from ${url}.`), []);
  assert.deepEqual(inspect('README.md', `Install from \`${url}\`.`), []);
}
assert.deepEqual(inspect('README.md', `Repository: ${approvedRepositoryOwner}/HappyHerd.`), []);
assert.deepEqual(inspect('README.md', `Repository: \`${approvedRepositoryOwner}/HappyHerd\`.`), []);
assert(inspect('README.md', `https://github.com/${approvedRepositoryOwner}/OtherProject`).includes(
  'operator-specific personal identity',
));
assert(inspect('README.md', `https://github.com/${approvedRepositoryOwner}/HappyHerd.evil`).includes(
  'operator-specific personal identity',
));
assert(inspect('README.md', `https://example.com/${approvedRepositoryOwner}/HappyHerd`).includes(
  'operator-specific personal identity',
));
for (const unapprovedDisplayContext of [
  `https://example.com/@${approvedRepositoryOwner}/HappyHerd`,
  `https://example.com/#${approvedRepositoryOwner}/HappyHerd`,
  `https://example.com/?repo=${approvedRepositoryOwner}/HappyHerd`,
  `https://example.com/path;repo=${approvedRepositoryOwner}/HappyHerd`,
  `Owned by @${approvedRepositoryOwner}/HappyHerd`,
]) {
  assert(inspect('README.md', unapprovedDisplayContext).includes(
    'operator-specific personal identity',
  ));
}
for (const suffix of ['.evil', ',evil']) {
  assert(inspect('README.md', `${approvedSupportUrl}${suffix}`).includes(
    'operator-specific personal identity',
  ));
}
const approvedCompanionUrl = `https://github.com/${approvedRepositoryOwner}/Bell-Ox`;
assert.deepEqual(inspect('README.md', `Read [BellOx](${approvedCompanionUrl}).`), []);
assert.deepEqual(inspect('README.md', `See ${approvedCompanionUrl}/blob/main/ROADMAP.md.`), []);
for (const unapprovedCompanionContext of [
  `${approvedCompanionUrl}.evil`,
  `${approvedCompanionUrl}-fork`,
  `https://raw.githubusercontent.com/${approvedRepositoryOwner}/Bell-Ox/main/README.md`,
  `https://example.com/${approvedRepositoryOwner}/Bell-Ox`,
  `Repository: ${approvedRepositoryOwner}/Bell-Ox.`,
]) {
  assert(inspect('README.md', unapprovedCompanionContext).includes(
    'operator-specific personal identity',
  ));
}
assert.equal(hasExactMarkdownLink(`[support](${approvedSupportUrl})`, approvedSupportUrl), true);
assert.equal(hasExactMarkdownLink(`[support](${approvedSupportUrl}.evil)`, approvedSupportUrl), false);
assert.equal(hasExactMarkdownLink(`[support](${approvedSupportUrl},evil)`, approvedSupportUrl), false);
assert(inspect('config.txt', ['sk-', 'proj-', 'a'.repeat(32)].join('')).includes(
  'OpenAI-style secret',
));
assert(inspect('contact.md', ['person', '@', 'private.example.net'].join('')).includes(
  'non-example email address',
));
assert.deepEqual(inspect('metadata.txt', 'HappyHerd Maintainers <maintainers@happyherd.example>'), []);
assert(inspect('metadata.txt', ['private-person', '@', 'real-company.com'].join('')).includes(
  'non-example email address',
));
assert(inspect('docs/organization.md', ['Pioneering', 'Minds'].join(' ')).includes(
  'organization-specific content outside its named example',
));
assert.deepEqual(
  inspect(
    'examples/' + ['pm', 'ai-happyherd-agent/organization.md'].join(''),
    ['Pioneering', 'Minds'].join(' '),
  ),
  [],
);

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const syntheticMerge = {
  commit: merge,
  subject: `Merge ${head} into ${base}`,
  record: [merge, base, head],
  env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: merge },
};
assert.deepEqual(syntheticPullRequestMergeParents(syntheticMerge), {
  firstParentCommit: base,
  branchHead: head,
});
assert.equal(syntheticPullRequestMergeParents({
  ...syntheticMerge,
  env: { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: merge },
}), null);
assert.equal(syntheticPullRequestMergeParents({
  ...syntheticMerge,
  subject: 'Merge pull request #123 from example/feature',
}), null);
assert.equal(syntheticPullRequestMergeParents({
  ...syntheticMerge,
  record: [merge, head, base],
}), null);

const canonicalIdentity = 'HappyHerd Maintainers <maintainers@happyherd.example>';
const hostedSquashIdentity = {
  authorName: 'Hosted Contributor',
  authorEmail: ['123+', 'hosted-contributor', '@users', '.noreply', '.github', '.com'].join(''),
  committerName: 'GitHub',
  committerEmail: ['noreply', '@', 'github.com'].join(''),
  subject: 'fix(runtime): example',
  message: `fix(runtime): example\n\nCo-authored-by: ${canonicalIdentity}\n`,
  rawCommit: 'tree abc\nparent def\ngpgsig -----BEGIN PGP SIGNATURE-----\n signature\n',
  parentCount: 1,
};
assert.deepEqual(inspect(
  'metadata.txt',
  canonicalCommitIdentityText(hostedSquashIdentity),
), []);
assert.deepEqual(inspect(
  'metadata.txt',
  canonicalCommitIdentityText({
    ...hostedSquashIdentity,
    authorName: 'HappyHerd Maintainers',
    authorEmail: 'maintainers@happyherd.example',
    committerName: 'HappyHerd Maintainers',
    committerEmail: 'maintainers@happyherd.example',
    rawCommit: 'tree abc\nparent def\n',
  }),
), []);
for (const unsafeIdentity of [
  { ...hostedSquashIdentity, rawCommit: 'tree abc\nparent def\n' },
  { ...hostedSquashIdentity, message: 'fix(runtime): example\n' },
  { ...hostedSquashIdentity, parentCount: 2 },
]) {
  assert.equal(canonicalCommitIdentityText(unsafeIdentity), null);
}

const hostedMergeIdentity = {
  ...hostedSquashIdentity,
  subject: `Merge pull request #123 from ${['Nick', 'GuAI'].join('')}/feature`,
  message: 'Merge pull request #123\n\nExample change\n',
  rawCommit: 'tree abc\nparent def\nparent ghi\ngpgsig -----BEGIN PGP SIGNATURE-----\n signature\n',
  parentCount: 2,
};
assert.equal(
  canonicalCommitIdentityText(hostedMergeIdentity),
  `${canonicalIdentity}\n${canonicalIdentity}\nMerge pull request #123`,
);
assert.deepEqual(inspect(
  'metadata.txt',
  canonicalCommitIdentityText(hostedMergeIdentity),
), []);
for (const unsafeIdentity of [
  { ...hostedMergeIdentity, rawCommit: 'tree abc\nparent def\nparent ghi\n' },
  { ...hostedMergeIdentity, subject: 'Merge branch feature' },
  { ...hostedMergeIdentity, parentCount: 1 },
  { ...hostedMergeIdentity, parentCount: 3 },
  { ...hostedMergeIdentity, authorEmail: ['person', '@', 'private.example.net'].join('') },
  { ...hostedMergeIdentity, committerName: 'Hosted Contributor' },
  { ...hostedMergeIdentity, committerEmail: 'noreply@example.com' },
]) {
  assert.equal(canonicalCommitIdentityText(unsafeIdentity), null);
}

const signatureBaseline = JSON.parse(readFileSync(
  new URL('./owned-signature-baseline.json', import.meta.url),
  'utf8',
));
assert(Array.isArray(signatureBaseline) && signatureBaseline.length > 0);
assert(signatureBaseline.every((commit) => typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit)));
assert.equal(new Set(signatureBaseline).size, signatureBaseline.length);
const listedCommit = signatureBaseline[0];
const nearCommit = [...'0123456789abcdef']
  .map((digit) => listedCommit.slice(0, -1) + digit)
  .find((commit) => commit !== listedCommit && !signatureBaseline.includes(commit));
assert(nearCommit !== undefined);
const unlistedCommit = [...'0123456789abcdef']
  .map((digit) => digit.repeat(40))
  .find((commit) => !signatureBaseline.includes(commit));
assert(unlistedCommit !== undefined);

const listedSquashIdentity = {
  ...hostedSquashIdentity,
  commit: listedCommit,
  rawCommit: 'tree abc\nparent def\n',
};
const listedMergeIdentity = {
  ...hostedMergeIdentity,
  commit: listedCommit,
  subject: 'Merge pull request #123 from example/feature',
  rawCommit: 'tree abc\nparent def\nparent ghi\n',
};
for (const [identity, expectedSubject] of [
  [listedSquashIdentity, listedSquashIdentity.subject],
  [listedMergeIdentity, 'Merge pull request #123'],
]) {
  assert.equal(canonicalCommitIdentityText(identity), `${canonicalIdentity}\n${canonicalIdentity}\n${expectedSubject}`);
  assert.equal(canonicalCommitIdentityText({
    ...identity,
    authorName: 'HappyHerd Maintainers',
    authorEmail: 'maintainers@happyherd.example',
  }), `${canonicalIdentity}\n${canonicalIdentity}\n${expectedSubject}`);
  for (const commit of [undefined, unlistedCommit, nearCommit, listedCommit.slice(0, -1), `${listedCommit}0`]) {
    assert.equal(canonicalCommitIdentityText({ ...identity, commit }), null);
  }
  for (const changedFields of [
    { authorName: 'CI Contributor', authorEmail: 'maintainers@happyherd.example' },
    { authorEmail: 'contributor@example.com' },
    { committerName: 'CI Host' },
    { committerEmail: 'noreply@example.com' },
    { parentCount: 0 },
    { parentCount: 3 },
  ]) {
    assert.equal(canonicalCommitIdentityText({ ...identity, ...changedFields }), null);
  }
}
for (const changedFields of [
  { parentCount: 2 },
  { message: 'fix(ci): example\n' },
  { message: `fix(ci): example\n\nCo-authored-by: ${canonicalIdentity} extra\n` },
  { message: `fix(ci): example\n\n Co-authored-by: ${canonicalIdentity}\n` },
]) {
  assert.equal(canonicalCommitIdentityText({ ...listedSquashIdentity, ...changedFields }), null);
}
for (const changedFields of [
  { parentCount: 1 },
  { subject: 'Merge branch feature' },
  { subject: 'Merge pull request #invalid from example/feature' },
]) {
  assert.equal(canonicalCommitIdentityText({ ...listedMergeIdentity, ...changedFields }), null);
}
for (const [text, rule] of [
  [['sk-', 'proj-', 'a'.repeat(32)].join(''), 'OpenAI-style secret'],
  [['/home/', 'ci-fixture', '/workspace'].join(''), 'operator-specific POSIX home path'],
  [['ci-fixture', '@', 'private.example.net'].join(''), 'non-example email address'],
]) {
  const metadata = canonicalCommitIdentityText({ ...listedSquashIdentity, subject: `fix(ci): ${text}` });
  assert(inspect(`history/${listedCommit}-metadata.txt`, metadata).includes(rule));
}
assert(inspect(`history/${listedCommit}/.env`, 'CI fixture').includes(
  'tracked environment file is not an example',
));

const normalizedHistoricalIdentity = {
  ...hostedSquashIdentity,
  commit: '077796f5babd66c8b1c55d2b72ae1c6a1fc57cd6',
  authorName: 'HappyHerd Maintainers',
  authorEmail: 'maintainers@happyherd.example',
  committerName: 'Legacy Hosting Account',
  committerEmail: ['legacy-host', '@users', '.noreply', '.github', '.com'].join(''),
  rawCommit: 'tree abc\nparent def\n',
  message: 'fix(release): example\n',
};
assert.deepEqual(inspect(
  'metadata.txt',
  canonicalCommitIdentityText(normalizedHistoricalIdentity),
), []);
assert.equal(canonicalCommitIdentityText({
  ...normalizedHistoricalIdentity,
  commit: '077796f5babd66c8b1c55d2b72ae1c6a1fc57cd5',
}), null);

const normalizedSkillIdentity = {
  ...hostedSquashIdentity,
  commit: '53e5539d7def293ea5730a24c6c0b6be61843867',
  authorName: 'OpenAI Codex',
  authorEmail: ['assistant', '@', 'pioneering', 'minds', '.ai'].join(''),
  committerName: 'OpenAI Codex',
  committerEmail: ['assistant', '@', 'pioneering', 'minds', '.ai'].join(''),
  rawCommit: 'tree abc\nparent def\n',
  subject: 'docs: add mobile UX regression guardrails',
  message: 'docs: add mobile UX regression guardrails\n',
};
assert.deepEqual(inspect(
  'metadata.txt',
  canonicalCommitIdentityText(normalizedSkillIdentity),
), []);
assert.equal(canonicalCommitIdentityText({
  ...normalizedSkillIdentity,
  commit: '53e5539d7def293ea5730a24c6c0b6be61843868',
}), null);



// Preserve upstream license notices rather than removing required attribution.
// A path alone is never sufficient to exempt an email address from scrutiny.
for (const path of [
  'server/packages/expo-tailcat/THIRD_PARTY_NOTICES.md',
  'server/packages/expo-tailcat/example/pnpm-lock.yaml',
]) {
  const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  assert.deepEqual(inspect(path, text), []);
  assert(inspect(path, text + '\n' + ['operator', '@', 'private.example.net'].join(''))
    .includes('non-example email address'));
  assert(inspect(path, text + '\n' + ['sk-', 'proj-', 'a'.repeat(32)].join(''))
    .includes('OpenAI-style secret'));
  assert(inspect('docs/untrusted-copy.md', text).includes('non-example email address'));
}

const markerVariable = 'HAPPYHERD_BOUNDARY_EXTRA_MARKERS';
const literalMarkers = [
  ['ci.fixture', '[one]+(value)?$'].join(''),
  ['ci.fixture', '[two'].join(''),
];
const markerEnv = { [markerVariable]: ` \r\n  ${literalMarkers[0]}  \r\n\t${literalMarkers[1]}\t\r\n \r\n` };
const assertMarkersHidden = (value, markers) => {
  const output = JSON.stringify(value).toLowerCase();
  assert(markers.every((marker) => !output.includes(marker.toLowerCase())),
    'configured markers must not appear in diagnostics');
};
const genericEntries = [{ path: 'docs/ci-fixture.md', text: 'Generic CI fixture.' }];
const originalMarkerValue = process.env[markerVariable];
try {
  delete process.env[markerVariable];
  const defaultFindings = inspectEntries(genericEntries);
  assert.deepEqual(defaultFindings, []);
  for (const value of [undefined, '', ' \t\r\n \r\n']) {
    const env = value === undefined ? {} : { [markerVariable]: value };
    assert.deepEqual(inspectEntries(genericEntries, env), defaultFindings);
    assert.deepEqual(inspectEntries([{ path: 'docs/.env', text: 'CI fixture.' }], env), [
      { path: 'docs/.env', rule: 'tracked environment file is not an example' },
    ]);
  }
  process.env[markerVariable] = markerEnv[markerVariable];
  const defaultConfiguredFindings = inspectEntries([
    { path: 'docs/ci-fixture.md', text: literalMarkers[0].toUpperCase() },
  ]);
  assertMarkersHidden(defaultConfiguredFindings, literalMarkers);
  assert.deepEqual(defaultConfiguredFindings, [
    { path: 'docs/ci-fixture.md', rule: 'extra boundary marker' },
  ]);
} finally {
  if (originalMarkerValue === undefined) delete process.env[markerVariable];
  else process.env[markerVariable] = originalMarkerValue;
}

for (const marker of literalMarkers) {
  for (const entry of [
    { path: 'docs/ci-fixture.md', text: `CI fixture: ${marker.toUpperCase()}` },
    { path: `docs/${marker.toUpperCase()}.md`, text: 'CI fixture.' },
    { path: `docs/${marker.toUpperCase()}.md`, displayPath: `abcdef012345:docs/${marker}.md`, text: 'CI fixture.' },
  ]) {
    const findings = inspectEntries([entry], markerEnv);
    assertMarkersHidden(findings, literalMarkers);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'extra boundary marker');
    assert.equal(findings[0].path, entry.displayPath
      ? 'abcdef012345:docs/[marker].md'
      : entry.path === 'docs/ci-fixture.md' ? entry.path : 'docs/[marker].md');
  }
}
assert.deepEqual(inspectEntries([
  { path: 'docs/ciXfixtureevalue.md', text: 'ciXfixtureevalue' },
], markerEnv), []);
const mixedFindings = inspectEntries([{
  path: `docs/${literalMarkers[0]}/.env`,
  displayPath: `abcdef012345:docs/${literalMarkers[0]}/.env`,
  text: ['ci-fixture', '@', 'private.example.net'].join(''),
  rule: 'non-canonical owned identity',
}], markerEnv);
assertMarkersHidden(mixedFindings, literalMarkers);
assert.deepEqual(new Set(mixedFindings.map(({ rule }) => rule)), new Set([
  'non-canonical owned identity',
  'tracked environment file is not an example',
  'non-example email address',
  'extra boundary marker',
]));
assert(mixedFindings.every(({ path }) => path === 'abcdef012345:docs/[marker]/.env'));

const fixtureRoot = mkdtempSync(join(tmpdir(), 'happyherd-boundary-test-'));
try {
  mkdirSync(join(fixtureRoot, 'scripts'));
  mkdirSync(join(fixtureRoot, 'docs'));
  for (const file of ['verify-public-boundary.mjs', 'owned-signature-baseline.json']) {
    copyFileSync(new URL(`./${file}`, import.meta.url), join(fixtureRoot, 'scripts', file));
  }
  const init = spawnSync('git', ['init', '--quiet'], { cwd: fixtureRoot, encoding: 'utf8' });
  assert.equal(init.error === undefined, true, 'fixture repository initialization should run');
  assert.equal(init.status, 0, 'fixture repository initialization should succeed');
  const cliMarkers = [['ci-fixture', '-content'].join(''), ['ci-fixture', '-path'].join('')];
  const runFixture = (value) => spawnSync(process.execPath, ['scripts/verify-public-boundary.mjs', '--current-only'], {
    cwd: fixtureRoot,
    encoding: 'utf8',
    env: { ...process.env, [markerVariable]: value },
  });
  const cleanRun = runFixture('');
  assert.equal(cleanRun.status, 0, 'the empty fixture should pass');
  writeFileSync(join(fixtureRoot, 'docs', 'ci-fixture.md'), cliMarkers[0].toUpperCase());
  writeFileSync(join(fixtureRoot, 'docs', `${cliMarkers[1].toUpperCase()}.md`),
    ['ci-fixture', '@', 'private.example.net'].join(''));
  const configuredRun = runFixture(cliMarkers.join('\r\n'));
  assertMarkersHidden([configuredRun.stdout, configuredRun.stderr], cliMarkers);
  assert.equal(configuredRun.error === undefined, true, 'the fixture command should run');
  assert.equal(configuredRun.status, 1, 'the fixture command should reject configured markers');
  assert.equal(configuredRun.stdout, '');
  assert(configuredRun.stderr.includes('extra boundary marker'));
  assert(configuredRun.stderr.includes('non-example email address'));
  assert(configuredRun.stderr.includes('docs/[marker].md'));
  const loopName = `${cliMarkers[1]}.link`;
  symlinkSync(loopName, join(fixtureRoot, 'docs', loopName));
  const failedRun = runFixture(cliMarkers.join('\r\n'));
  assertMarkersHidden([failedRun.stdout, failedRun.stderr], cliMarkers);
  assert.equal(failedRun.error === undefined, true, 'the fixture command should run');
  assert.equal(failedRun.status, 1, 'the fixture command should reject unreadable entries');
  assert.equal(failedRun.stdout, '');
  assert.equal(failedRun.stderr, 'public-boundary: inspection failed\n');
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
}

process.stdout.write('public-boundary self-test: ok\n');
