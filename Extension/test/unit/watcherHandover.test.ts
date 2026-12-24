/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { ok, strictEqual } from 'node:assert';
import { describe, it } from 'mocha';
import { Offered, WatcherHandover, WatcherOwner } from '../../src/LanguageServer/watcherHandover';

interface FakeClient {
    name: string;
}

interface FakeWatcher {
    name: string;
}

/** What a dependency watcher's event handler does: report to whoever owns the watchers now. */
function eventReceiver(cell: WatcherOwner<FakeClient>): () => string {
    return (): string => cell.current.name;
}

describe("WatcherHandover", () => {
    const key: string = "file:///c%3A/work";

    it("hands the watchers over to the successor without a gap: their events are the successor's from then on", () => {
        const handover: WatcherHandover<OfferedPayload, FakeClient> = new WatcherHandover<OfferedPayload, FakeClient>();
        const creator: FakeClient = { name: "creator" };
        const successor: FakeClient = { name: "successor" };
        const owner: WatcherOwner<FakeClient> = new WatcherOwner<FakeClient>(creator);
        const watchers: Map<string, FakeWatcher> = new Map<string, FakeWatcher>([["header.h", { name: "w1" }]]);
        const receive: () => string = eventReceiver(owner);
        strictEqual(receive(), "creator");
        // The successor is announced; the watchers stay with their creator.
        handover.offer(key, { payload: { watchers, artifacts: new Set<string>(["math.eifc"]) }, owner });
        strictEqual(receive(), "creator");
        // The successor is created and takes them over: the same watchers,
        // the same cell, a new owner.
        const taken: Offered<OfferedPayload, FakeClient> | undefined = handover.take(key, successor);
        ok(taken !== undefined, "expected the offer to be taken over");
        strictEqual(taken.payload.watchers, watchers, "the successor should keep the very watchers");
        strictEqual(taken.owner, owner);
        strictEqual(receive(), "successor", "the watchers' events should be the successor's from now on");
        // Taken over once: the offer is gone.
        strictEqual(handover.take(key, { name: "late" }), undefined, "an offer must be taken over once only");
        strictEqual(receive(), "successor");
    });

    it("hands nothing over without an offer", () => {
        const handover: WatcherHandover<OfferedPayload, FakeClient> = new WatcherHandover<OfferedPayload, FakeClient>();
        strictEqual(handover.take(key, { name: "successor" }), undefined);
        // Nor for another folder.
        handover.offer(key, { payload: { watchers: new Map<string, FakeWatcher>(), artifacts: new Set<string>() }, owner: new WatcherOwner<FakeClient>({ name: "creator" }) });
        strictEqual(handover.take("file:///c%3A/other", { name: "successor" }), undefined);
    });

    it("lets a successor's successor take the watchers over the same way", () => {
        const handover: WatcherHandover<OfferedPayload, FakeClient> = new WatcherHandover<OfferedPayload, FakeClient>();
        const first: FakeClient = { name: "first" };
        const second: FakeClient = { name: "second" };
        const third: FakeClient = { name: "third" };
        const owner: WatcherOwner<FakeClient> = new WatcherOwner<FakeClient>(first);
        const receive: () => string = eventReceiver(owner);
        handover.offer(key, { payload: { watchers: new Map<string, FakeWatcher>(), artifacts: new Set<string>() }, owner });
        const firstTake: Offered<OfferedPayload, FakeClient> | undefined = handover.take(key, second);
        ok(firstTake !== undefined);
        // The second client is recreated in turn: it offers what it owns --
        // the cell the watchers hold on to.
        handover.offer(key, { payload: { watchers: firstTake.payload.watchers, artifacts: new Set<string>(["math.eifc"]) }, owner: firstTake.owner });
        const secondTake: Offered<OfferedPayload, FakeClient> | undefined = handover.take(key, third);
        ok(secondTake !== undefined);
        strictEqual(secondTake.payload.watchers, firstTake.payload.watchers);
        strictEqual(receive(), "third");
    });

    it("withdraws a pending offer on behalf of its owner only", () => {
        const handover: WatcherHandover<OfferedPayload, FakeClient> = new WatcherHandover<OfferedPayload, FakeClient>();
        const creator: FakeClient = { name: "creator" };
        const successor: FakeClient = { name: "successor" };
        const owner: WatcherOwner<FakeClient> = new WatcherOwner<FakeClient>(creator);
        handover.offer(key, { payload: { watchers: new Map<string, FakeWatcher>(), artifacts: new Set<string>() }, owner });
        // Not the owner: the offer stands.
        handover.cancel(key, successor);
        ok(handover.take(key, successor) !== undefined, "the offer should still be there");
        // The owner withdraws it: nothing is taken over any more.
        handover.offer(key, { payload: { watchers: new Map<string, FakeWatcher>(), artifacts: new Set<string>() }, owner: new WatcherOwner<FakeClient>(creator) });
        handover.cancel(key, creator);
        strictEqual(handover.take(key, successor), undefined, "a withdrawn offer must not be taken over");
    });

    it("replaces an offer that is still pending for the key", () => {
        const handover: WatcherHandover<OfferedPayload, FakeClient> = new WatcherHandover<OfferedPayload, FakeClient>();
        const neverSucceeded: FakeClient = { name: "never succeeded" };
        const creator: FakeClient = { name: "creator" };
        handover.offer(key, { payload: { watchers: new Map<string, FakeWatcher>([["old.h", { name: "old" }]]), artifacts: new Set<string>() }, owner: new WatcherOwner<FakeClient>(neverSucceeded) });
        const watchers: Map<string, FakeWatcher> = new Map<string, FakeWatcher>([["new.h", { name: "new" }]]);
        const owner: WatcherOwner<FakeClient> = new WatcherOwner<FakeClient>(creator);
        handover.offer(key, { payload: { watchers, artifacts: new Set<string>() }, owner });
        const taken: Offered<OfferedPayload, FakeClient> | undefined = handover.take(key, { name: "successor" });
        ok(taken !== undefined);
        strictEqual(taken.payload.watchers, watchers, "the successor should get what was offered last");
    });
});

interface OfferedPayload {
    watchers: Map<string, FakeWatcher>;
    artifacts: ReadonlySet<string>;
}
