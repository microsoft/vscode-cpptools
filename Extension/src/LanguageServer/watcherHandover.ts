/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All Rights Reserved.
 * See 'LICENSE' in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

/**
 * Whose events a set of dependency watchers are: the client that created
 * them, or the client that took them over (see WatcherHandover). The
 * watchers capture this cell rather than their creator, so that they do not
 * keep a disposed client alive.
 */
export class WatcherOwner<T> {
    public current: T;

    constructor(owner: T) {
        this.current = owner;
    }
}

/** What a client offers to its successor: what goes with its dependency watchers, and the cell their events go through. */
export interface Offered<P, T> {
    payload: P;
    owner: WatcherOwner<T>;
}

/**
 * Hands the dependency watchers of a client over to the client that
 * replaces it, without a gap in the observation.
 *
 * The clients are recreated after a language server stop (see
 * ClientCollection.recreateClients): the old client is disposed and its
 * successor created. The old client's dependency watchers report changes
 * that no other watcher does (a header outside the workspace, one with an
 * extension the workspace watcher does not watch, or a directory searched
 * for includes because some units' dependencies cannot be resolved), and
 * the recreated client's first generation replaces them only when it runs,
 * debounced, after it started. Disposing the old watchers with the old
 * client would leave that span unobserved: a change to a macro-included
 * header in it would go unnoticed -- such a header is in no fingerprint --
 * and its module would stay stale. The old client therefore OFFERS its
 * watchers to its successor before that is created, and the successor TAKES
 * them over as it is constructed: the same watchers keep reporting, and
 * their events are the successor's from then on.
 */
export class WatcherHandover<P, T> {
    private offered: Map<string, Offered<P, T>> = new Map<string, Offered<P, T>>();

    /**
     * Offers what goes with a client's dependency watchers to the client
     * that will be created for the same key (the workspace folder): that
     * client takes them over when it is constructed (see take). Until then
     * they stay with the client that offers them. Replaces an offer that is
     * still pending for the key (a client that was never succeeded).
     */
    public offer(key: string, offered: Offered<P, T>): void {
        this.offered.set(key, offered);
    }

    /**
     * The client created for the key takes the offer over: what was offered
     * is its, and the events of the watchers are its from now on (the
     * cell's owner). Nothing is offered, or it was withdrawn: undefined.
     */
    public take(key: string, successor: T): Offered<P, T> | undefined {
        const offered: Offered<P, T> | undefined = this.offered.get(key);
        if (offered === undefined) {
            return undefined;
        }
        this.offered.delete(key);
        offered.owner.current = successor;
        return offered;
    }

    /**
     * Withdraws the offer still pending for the key on behalf of the given
     * client (the cell's owner tells it apart): no successor will take it
     * over -- the clients were replaced by ones that cannot generate (the
     * failsafe mode) --, so the client's watchers are disposed with it like
     * any other client's.
     */
    public cancel(key: string, owner: T): void {
        const offered: Offered<P, T> | undefined = this.offered.get(key);
        if (offered !== undefined && offered.owner.current === owner) {
            this.offered.delete(key);
        }
    }
}
