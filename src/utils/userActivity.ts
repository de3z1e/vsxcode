// No vscode import: scripts/prepare-check.js runs this in plain Node.

/**
 * What a thing of the user's is to the scheme's build folder: `build` and `build-for-testing` are the two actions the
 * Build button runs, `other-build` any other xcodebuild into the folder, and `use` something that runs or installs from it.
 */
export type UserActivityKind = 'build' | 'build-for-testing' | 'other-build' | 'use';

/** Who hears of the user's activity: the in-memory language support, while it runs. */
export interface UserActivityListener {
    /**
     * Something is about to start: `ready` resolves once no background build runs, `token` comes back when it ends,
     * and `output` takes what a build prints, as bytes.
     */
    starting(): { ready: Promise<void>; token: unknown; output?: (bytes: Buffer) => void };
    /** It ended. The token is missing for one that began before this listener. `ranToItsEnd` is false for one killed or never started. */
    ended(kind: UserActivityKind, token: unknown, ranToItsEnd: boolean): void;
}

export interface UserActivityBracket {
    /** There only with a listener: what is being bracketed starts once it has resolved. Without one it starts in the same step. */
    ready?: Promise<void>;
    /** There only with a listener, and only for a build: takes what the build prints as it arrives. A run's console prints the app's own output, which nobody reads. */
    output?: (bytes: Buffer) => void;
    /** Ends the activity; only the first call counts. */
    end(ranToItsEnd: boolean): void;
}

/**
 * What the user has under way that builds into the scheme's build folder or runs from it: the tasks, the test runs
 * and the run flows each bracket theirs with `begin`. The in-memory language support listens, so that a background
 * build is out of the way before the user's own thing starts and the build output is looked at again when it ends.
 * In package mode nothing listens and nothing reads the count.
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

    begin(kind: UserActivityKind): UserActivityBracket {
        // Counted before the listener is asked, so that nothing it hears from elsewhere starts a build meanwhile.
        this.count += 1;
        const listener = this.listener;
        let started: { ready: Promise<void>; token: unknown; output?: (bytes: Buffer) => void } | undefined;
        try {
            started = listener?.starting();
        } catch {
            // A listener that fails never holds the user's build.
            started = undefined;
        }
        let ended = false;
        const sink = kind === 'use' ? undefined : started?.output;
        return {
            ready: started?.ready.then(undefined, () => undefined),
            output: sink && ((bytes: Buffer): void => {
                try {
                    sink(bytes);
                } catch {
                    // A listener that fails never reaches what the build's output is shown in.
                }
            }),
            end: (ranToItsEnd: boolean): void => {
                if (ended) {
                    return;
                }
                ended = true;
                this.count -= 1;
                const current = this.listener;
                try {
                    // The token belongs to the listener that gave it.
                    current?.ended(kind, current === listener ? started?.token : undefined, ranToItsEnd);
                } catch {
                    // Nothing of the user's depends on it.
                }
            }
        };
    }
}
