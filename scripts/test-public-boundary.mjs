#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  canonicalCommitIdentityText,
  inspectEntries,
  syntheticPullRequestMergeParents,
} from './verify-public-boundary.mjs';
import { hasExactMarkdownLink } from './verify-community-contract.mjs';

const inspect = (path, text) => inspectEntries([{ path, text }]).map(({ rule }) => rule);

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

const normalizedHistoricalIdentity = {
  ...hostedSquashIdentity,
  commit: 'd6c14a9abf9bafb531f1b3a5212007a360bdd665',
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
  commit: 'd6c14a9abf9bafb531f1b3a5212007a360bdd664',
}), null);

const normalizedSkillIdentity = {
  ...hostedSquashIdentity,
  commit: '119420c5425a62f37a0aae138f04078830611dfa',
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
  commit: '119420c5425a62f37a0aae138f04078830611dfb',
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

process.stdout.write('public-boundary self-test: ok\n');
