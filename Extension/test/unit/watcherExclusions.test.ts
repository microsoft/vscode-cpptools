/* --------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All Rights Reserved.
 *  See 'LICENSE' in the project root for license information.
 *  ------------------------------------------------------------------------------------------ */

import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { changedDuringGeneration, changedFileStamps, FileStamp, fileWatchPattern, statFileStamp, WatcherExclusions } from '../../src/LanguageServer/watcherExclusions';

describe('WatcherExclusions', () => {
    // VS Code matches paths case-insensitively on every platform but Linux.
    const ignoreCase: boolean = process.platform !== "linux";
    const workspace: string = path.join(path.parse(process.cwd()).root, "workspace", "project");

    it('applies the default exclusions', () => {
        const exclusions: WatcherExclusions = new WatcherExclusions({
            "**/.git/objects/**": true,
            "**/.git/subtree-cache/**": true,
            "**/node_modules/*/**": true
        }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, ".git", "objects", "ab", "cdef")));
        ok(exclusions.excludes(path.join(workspace, "node_modules", "pkg", "include", "a.h")));
        // A file directly in node_modules is excluded too: like VS Code's
        // glob matcher, a trailing "**" also matches nothing.
        ok(exclusions.excludes(path.join(workspace, "node_modules", "a.h")));
        // Only whole path segments are matched -- nor is anything else.
        ok(!exclusions.excludes(path.join(workspace, "node_modules_extra", "pkg", "a.h")));
        ok(!exclusions.excludes(path.join(workspace, "src", "a.h")));
    });

    it('matches a directory segment anywhere in the path', () => {
        const exclusions: WatcherExclusions = new WatcherExclusions({ "**/build/**": true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, "build", "generated", "config.h")));
        ok(exclusions.excludes(path.join(workspace, "third_party", "lib", "build", "config.h")));
        // Only whole path segments: a part of a name is not the directory.
        ok(!exclusions.excludes(path.join(workspace, "build.h")));
        ok(!exclusions.excludes(path.join(workspace, "build-tools", "x.h")));
        ok(!exclusions.excludes(path.join(workspace, "buildout", "x.h")));
        // Dot-directories are matched by "**" too.
        ok(exclusions.excludes(path.join(workspace, ".cache", "build", "x.h")));
    });

    it('anchors a relative pattern at the workspace folder', () => {
        const exclusions: WatcherExclusions = new WatcherExclusions({ "out/**": true, "generated/": true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, "out", "x.h")));
        ok(exclusions.excludes(path.join(workspace, "generated", "y.h")));
        // Only the workspace's own directories: the pattern is anchored, and
        // does not match a directory of that name further down either.
        ok(!exclusions.excludes(path.join(workspace, "src", "out", "x.h")));
        const elsewhere: string = path.join(path.parse(workspace).dir, "other");
        ok(!exclusions.excludes(path.join(elsewhere, "out", "x.h")));
        ok(!exclusions.excludes(path.join(elsewhere, "generated", "y.h")));
    });

    it('uses an absolute pattern as it is', () => {
        const elsewhere: string = path.join(path.parse(workspace).dir, "elsewhere");
        const exclusions: WatcherExclusions = new WatcherExclusions({ [path.join(elsewhere, "**")]: true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(elsewhere, "x.h")));
        ok(exclusions.excludes(path.join(elsewhere, "nested", "y.h")));
        ok(!exclusions.excludes(path.join(workspace, "elsewhere", "x.h")));
    });

    it('excludes what lies below a directory the pattern names', () => {
        // Like an exclude of VS Code's watcher, which supports a folder
        // named by a path as well as by a glob: the folder is excluded with
        // its contents.
        const elsewhere: string = path.join(path.parse(workspace).dir, "elsewhere");
        const exclusions: WatcherExclusions = new WatcherExclusions({ "build": true, [elsewhere]: true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, "build", "config.h")));
        ok(exclusions.excludes(path.join(workspace, "build", "generated", "deep", "config.h")));
        // A name the pattern merely starts with is another directory.
        ok(!exclusions.excludes(path.join(workspace, "build-tools", "config.h")));
        ok(exclusions.excludes(path.join(elsewhere, "config.h")));
        ok(exclusions.excludes(path.join(elsewhere, "nested", "config.h")));
        ok(!exclusions.excludes(path.join(`${elsewhere}-2`, "config.h")));
    });

    it('expands brace alternatives', () => {
        const exclusions: WatcherExclusions = new WatcherExclusions({ "**/{build,out}/**": true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, "build", "x.h")));
        ok(exclusions.excludes(path.join(workspace, "out", "x.h")));
        ok(!exclusions.excludes(path.join(workspace, "lib", "x.h")));
    });

    it('ignores disabled patterns and an unset setting', () => {
        const header: string = path.join(workspace, "build", "x.h");
        ok(!new WatcherExclusions({ "**/build/**": false }, workspace, ignoreCase).excludes(header));
        ok(!new WatcherExclusions({}, workspace, ignoreCase).excludes(header));
        ok(!new WatcherExclusions(undefined, workspace, ignoreCase).excludes(header));
    });

    it('matches case-insensitively except on Linux', () => {
        const exclusions: WatcherExclusions = new WatcherExclusions({ "**/Build/**": true }, workspace, ignoreCase);
        strictEqual(exclusions.excludes(path.join(workspace, "build", "x.h")), ignoreCase);
    });

    it('cannot evaluate a relative pattern without a workspace folder', () => {
        const header: string = path.join(workspace, "out", "x.h");
        // There is no folder to anchor the pattern at; a "**" pattern needs none.
        ok(!new WatcherExclusions({ "out/**": true }, undefined, ignoreCase).excludes(header));
        ok(new WatcherExclusions({ "**/out/**": true }, undefined, ignoreCase).excludes(header));
    });

    it('treats glob characters in the workspace folder\'s path as literal', () => {
        const parent: string = path.parse(workspace).dir;
        for (const metacharacter of ["*", "?", "[", "]", "{", "}", "(", ")", "!", "+", "@", "|"]) {
            // A folder whose NAME contains a glob metacharacter. A relative
            // pattern is anchored at it like VS Code's relative pattern: the
            // folder is compared literally and only the path below it is
            // matched, so the character is never part of the pattern.
            const folder: string = path.join(parent, `project${metacharacter}1`);
            const exclusions: WatcherExclusions = new WatcherExclusions({ "out/**": true, "**/build/**": true }, folder, ignoreCase);
            ok(exclusions.excludes(path.join(folder, "out", "config.h")), metacharacter);
            // A folder that differs exactly in that character is another
            // folder: the character does not act as a glob operator.
            ok(!exclusions.excludes(path.join(parent, "project1", "out", "config.h")), metacharacter);
            ok(!exclusions.excludes(path.join(folder, "src", "config.h")), metacharacter);
            // A pattern matched against full paths is unaffected by the
            // folder's characters as well: the path is not a pattern.
            ok(exclusions.excludes(path.join(folder, "build", "config.h")), metacharacter);
        }
    });

    it('excludes a path whether or not the file exists', () => {
        // The path an unresolved include resolves to once the file exists.
        const exclusions: WatcherExclusions = new WatcherExclusions({ "out/**": true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, "out", "missing.h")));
        ok(!exclusions.excludes(path.join(workspace, "src", "missing.h")));
    });

    it('takes a leading "#" or "!" for an ordinary character, like VS Code', () => {
        // Minimatch would take a leading "#" for a comment -- the pattern
        // would then exclude nothing, and the headers under it would be
        // taken for covered by the workspace watcher -- and a leading "!"
        // for a negation.
        const exclusions: WatcherExclusions = new WatcherExclusions({ "#generated/**": true, "!generated/*.h": true }, workspace, ignoreCase);
        ok(exclusions.excludes(path.join(workspace, "#generated", "config.h")));
        ok(exclusions.excludes(path.join(workspace, "!generated", "config.h")));
        ok(!exclusions.excludes(path.join(workspace, "generated", "config.h")));
    });
});

describe('stamps of the files that no watcher reports', () => {
    function stamp(mtimeMs: number, size: number): FileStamp {
        return { mtimeMs, size };
    }
    function stamps(...entries: [string, FileStamp][]): Map<string, FileStamp> {
        return new Map<string, FileStamp>(entries);
    }

    it('reports a file whose modification time or size changed', () => {
        deepStrictEqual(changedFileStamps(stamps(["a.h", stamp(1, 10)]), stamps(["a.h", stamp(2, 10)])), ["a.h"]);
        deepStrictEqual(changedFileStamps(stamps(["a.h", stamp(1, 10)]), stamps(["a.h", stamp(1, 11)])), ["a.h"]);
        deepStrictEqual(changedFileStamps(stamps(["a.h", stamp(1, 10)]), stamps(["a.h", stamp(1, 10)])), []);
    });

    it('reports a file that appeared or disappeared', () => {
        deepStrictEqual(changedFileStamps(stamps(), stamps(["a.h", stamp(1, 10)])), ["a.h"]);
        deepStrictEqual(changedFileStamps(stamps(["a.h", stamp(1, 10)]), stamps()), ["a.h"]);
    });

    it('leaves the unchanged files out, whatever their order', () => {
        const before: Map<string, FileStamp> = stamps(["a.h", stamp(1, 10)], ["b.h", stamp(2, 20)], ["c.h", stamp(3, 30)]);
        const after: Map<string, FileStamp> = stamps(["c.h", stamp(3, 30)], ["a.h", stamp(1, 10)], ["b.h", stamp(2, 21)]);
        deepStrictEqual(changedFileStamps(before, after), ["b.h"]);
    });

    it('reports a missing file that appears, and not one that stays missing', () => {
        // A missing file is part of a snapshot with an undefined stamp: the
        // path an unresolved include resolves to, or a deleted header.
        const before: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["appeared.h", undefined], ["still-missing.h", undefined]]);
        const after: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["appeared.h", stamp(1, 10)], ["still-missing.h", undefined]]);
        deepStrictEqual(changedFileStamps(before, after), ["appeared.h"]);
        // A restored header is reported like any other change.
        const restored: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["appeared.h", stamp(1, 10)], ["still-missing.h", undefined], ["restored.h", stamp(4, 40)]]);
        deepStrictEqual(changedFileStamps(after, restored), ["restored.h"]);
    });

    it('does not report a newly tracked path that is missing', () => {
        const before: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["a.h", stamp(1, 10)]]);
        const after: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["a.h", stamp(1, 10)], ["missing.h", undefined]]);
        deepStrictEqual(changedFileStamps(before, after), []);
    });

    it('reports a file whose state changed during a generation, and nothing else', () => {
        // Compared are the snapshots taken before anything was compiled and
        // once the generation is through: a file of both snapshots whose
        // state differs. A file that is no longer tracked is not a change.
        const before: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([
            ["edited.h", stamp(1, 10)], ["same.h", stamp(2, 20)], ["restored.h", undefined], ["deleted.h", stamp(4, 40)], ["untracked-any-more.h", stamp(5, 50)]]);
        const after: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([
            ["edited.h", stamp(6, 60)], ["same.h", stamp(2, 20)], ["restored.h", stamp(7, 70)], ["deleted.h", undefined]]);
        deepStrictEqual(changedDuringGeneration(before, after), ["edited.h", "restored.h", "deleted.h"]);
    });

    it('does not mistake the edit that triggered a generation for an unobserved one', () => {
        // The poll replaces its snapshot only at its own intervals: an edit
        // that a watcher reported arrives at the generation while the last
        // poll snapshot still holds the previous state. The generation
        // compares against the state it found when it BEGAN, which already
        // has the edit -- so no follow-up generation is requested for it.
        const lastPollSnapshot: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["header.h", stamp(1, 10)]]);
        const beforeTheGeneration: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["header.h", stamp(2, 10)]]);
        const afterTheGeneration: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([["header.h", stamp(2, 10)]]);
        deepStrictEqual(changedDuringGeneration(beforeTheGeneration, afterTheGeneration), []);
        // (Against the inherited snapshot it would have looked unobserved.)
        deepStrictEqual(changedFileStamps(lastPollSnapshot, afterTheGeneration), ["header.h"]);
    });

    it('reports a header that was deleted after its unit was compiled, and not one that was missing all along', () => {
        // The unit compiled with the header; the header was deleted while
        // the generation was still running. The generation's last look at
        // the unit lies behind, and the poll's snapshot would record the
        // header as missing without ever acting on it.
        const before: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([
            ["newly-included.h", stamp(3, 30)], ["unresolved-candidate.h", undefined]]);
        const after: Map<string, FileStamp | undefined> = new Map<string, FileStamp | undefined>([
            ["newly-included.h", undefined], ["unresolved-candidate.h", undefined]]);
        deepStrictEqual(changedDuringGeneration(before, after), ["newly-included.h"]);
    });

    it('takes the stamp of an existing file, and none of a missing one', () => {
        const file: string = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "file-stamp-")), "generated.h");
        try {
            strictEqual(statFileStamp(file), undefined);
            fs.writeFileSync(file, "generated");
            const fileStamp: FileStamp | undefined = statFileStamp(file);
            ok(fileStamp !== undefined);
            strictEqual(fileStamp.size, 9);
            ok(fileStamp.mtimeMs > 0);
            fs.unlinkSync(file);
            strictEqual(statFileStamp(file), undefined);
        } finally {
            fs.rmSync(path.dirname(file), { recursive: true, force: true });
        }
    });
});

describe('the watch pattern of a single file', () => {
    it('leaves a name without glob metacharacters unchanged', () => {
        strictEqual(fileWatchPattern("values.h"), "values.h");
    });

    it('turns glob metacharacters into character classes that match them literally', () => {
        // "values[1].h" as a pattern would be a character class matching
        // "values1.h" -- and not the file itself.
        strictEqual(fileWatchPattern("values[1].h"), "values[[]1[]].h");
        strictEqual(fileWatchPattern("a*b?c.h"), "a[*]b[?]c.h");
        strictEqual(fileWatchPattern("{x}.h"), "[{]x[}].h");
    });

    it('keeps a leading or trailing space, which VS Code would trim off the pattern', () => {
        // VS Code trims a watch pattern before matching it; a character
        // class is nothing it would trim.
        strictEqual(fileWatchPattern(" config.h"), "[ ]config.h");
        strictEqual(fileWatchPattern("config.h "), "config.h[ ]");
        strictEqual(fileWatchPattern("\tvalues.h\n"), "[\t]values.h[\n]");
        // A space inside a name is kept as it is.
        strictEqual(fileWatchPattern("my header.h"), "my header.h");
    });
});

describe('the stamp of a polled file', () => {
    const dirs: string[] = [];

    function makeTempDir(): string {
        const dir: string = fs.mkdtempSync(path.join(os.tmpdir(), "cpptools-stamps-"));
        dirs.push(dir);
        return dir;
    }

    afterEach(() => {
        while (dirs.length > 0) {
            const dir: string | undefined = dirs.pop();
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('tells a retargeted symbolic link apart although the new target shares the size and the modification time', (): void => {
        // The stamp follows a symbolic link: the target's size and
        // modification time. A link pointed at another file of the same size
        // and time denotes other contents all the same, and the poll must
        // notice -- where no watcher reports the link, the stamp is all there
        // is.
        const dir: string = makeTempDir();
        const first: string = path.join(dir, "v1.h");
        const second: string = path.join(dir, "v2.h");
        fs.writeFileSync(first, "#define A 1\n");
        fs.writeFileSync(second, "#define B 2\n");
        const time: Date = new Date(Math.floor(Date.now() / 1000) * 1000 - 3600000);
        fs.utimesSync(first, time, time);
        fs.utimesSync(second, time, time);
        const link: string = path.join(dir, "api.h");
        try {
            fs.symlinkSync(first, link, "file");
        } catch (error) {
            // Creating a file symbolic link needs a privilege Windows does
            // not grant everywhere: nothing to test here then.
            if ((error as NodeJS.ErrnoException).code !== "EPERM") {
                throw error;
            }
            return;
        }
        const before: FileStamp | undefined = statFileStamp(link);
        ok(before !== undefined);
        // Followed, the stamps of the two targets are the same.
        deepStrictEqual(statFileStamp(first), statFileStamp(second));
        // Pointed at the other file: a different stamp.
        fs.rmSync(link);
        fs.symlinkSync(second, link, "file");
        const after: FileStamp | undefined = statFileStamp(link);
        ok(after !== undefined);
        ok(before.linkTarget !== after.linkTarget, "the stamp should name the link's target");
        deepStrictEqual(changedFileStamps(new Map([[link, before]]), new Map([[link, after]])), [link]);
    });

    it('keeps the stamp of a plain file to its size and modification time', () => {
        const dir: string = makeTempDir();
        const file: string = path.join(dir, "plain.h");
        fs.writeFileSync(file, "#define A 1\n");
        const stamp: FileStamp | undefined = statFileStamp(file);
        ok(stamp !== undefined);
        strictEqual(stamp.linkTarget, undefined);
        deepStrictEqual(changedFileStamps(new Map([[file, stamp]]), new Map([[file, statFileStamp(file)]])), []);
    });
});
