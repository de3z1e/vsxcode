// No vscode import: scripts/prepare-check.js runs this in plain Node.

/** Who hears of the user's activity: the in-memory language support, while it runs. */
export interface UserActivityListener {
    /** Something is about to start: the promise resolves once no build of the editor's runs. */
    starting(): Promise<void>;
    /** It ended; also told to a listener that came after it began. */
    ended(): void;
}

export interface UserActivityBracket {
    /** There only with a listener: what is being bracketed starts once it has resolved. Without one it starts in the same step. */
    ready?: Promise<void>;
    /** Ends the activity; only the first call counts. */
    end(): void;
}

/**
 * What the user has under way that builds into the scheme's build folder: the build tasks and the test runs each
 * bracket theirs with `begin`. The in-memory language support listens, so that a build of the editor's is out of the
 * way before the user's own starts and an owed one follows its end. In package mode nothing listens or reads the count.
 */
export class UserActivity {
    private count = 0;
    private listener: UserActivityListener | undefined;

    /** Whether something of the user's is under way. */
    get active(): boolean {
        return this.count > 0;
    }

    /** Sets who listens; the result removes that listener, unless another has taken its place. */
    listen(listener: UserActivityListener): () => void {
        this.listener = listener;
        return () => {
            if (this.listener === listener) {
                this.listener = undefined;
            }
        };
    }

    begin(): UserActivityBracket {
        // Counted before the listener is asked, so that nothing it hears from elsewhere starts a build meanwhile.
        this.count += 1;
        let ready: Promise<void> | undefined;
        try {
            ready = this.listener?.starting();
        } catch {
            // A listener that fails never holds the user's build.
            ready = undefined;
        }
        let ended = false;
        return {
            ready: ready?.then(undefined, () => undefined),
            end: (): void => {
                if (ended) {
                    return;
                }
                ended = true;
                this.count -= 1;
                try {
                    // Whoever listens now hears it, also when it began before that listener.
                    this.listener?.ended();
                } catch {
                    // Nothing of the user's depends on it.
                }
            }
        };
    }
}
