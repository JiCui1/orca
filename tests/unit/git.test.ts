import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git, resolveBaseRef, workingTreeHash } from '../../src/workspace/git.ts';
import { makeRepo, sh, tempDir } from '../helpers.ts';

describe('workingTreeHash', () => {
  it('hashes the working tree, not the (possibly stale) index, and leaves the index alone', () => {
    const { repo } = makeRepo(tempDir());
    const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']);
    expect(workingTreeHash(repo)).toBe(headTree);

    // Stage a change, then revert the file: contents equal HEAD again.
    writeFileSync(join(repo, 'README.md'), 'staged\n');
    sh(repo, 'git', ['add', 'README.md']);
    writeFileSync(join(repo, 'README.md'), '# test repo\n');
    expect(workingTreeHash(repo)).toBe(headTree);
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('README.md'); // real index untouched

    // Untracked files count; deleted files don't.
    writeFileSync(join(repo, 'new.txt'), 'n\n');
    rmSync(join(repo, 'check.sh'));
    const tree = workingTreeHash(repo);
    expect(git(repo, ['ls-tree', '--name-only', tree]).split('\n').sort()).toEqual(['README.md', 'new.txt']);
  });
});

describe('resolveBaseRef', () => {
  it('starts from whichever of local and remote-tracking is newer', () => {
    const { repo, origin } = makeRepo(tempDir());
    const first = git(repo, ['rev-parse', 'HEAD']);
    expect(resolveBaseRef(repo, 'main', 'origin')).toEqual({ ref: 'main', sha: first });

    // Someone else pushed: the remote-tracking branch is ahead after a fetch.
    const other = join(tempDir(), 'other');
    sh(tempDir(), 'git', ['clone', '-q', origin, other]);
    writeFileSync(join(other, 'x.txt'), 'x\n');
    sh(other, 'git', ['add', 'x.txt']);
    sh(other, 'git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'x']);
    sh(other, 'git', ['push', '-q', 'origin', 'main']);
    sh(repo, 'git', ['fetch', '-q', 'origin']);
    const remoteSha = git(repo, ['rev-parse', 'origin/main']);
    expect(resolveBaseRef(repo, 'main', 'origin')).toEqual({ ref: 'origin/main', sha: remoteSha });

    // Local-only branch, and missing branch.
    sh(repo, 'git', ['branch', 'feature', first]);
    expect(resolveBaseRef(repo, 'feature', 'origin')?.ref).toBe('feature');
    expect(resolveBaseRef(repo, 'nope', 'origin')).toBeNull();
  });
});
