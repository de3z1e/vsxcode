/**
 * SourceKit-LSP takes a file several targets list as the one whose name sorts first, whatever is selected or built,
 * so such a file is listed under one target only; the others keep it among their compiler arguments.
 */

export interface SharedSourcesOptions {
    /**
     * Targets the record holds lines for, fitting or not: by "has Xcode's arguments now" the files would move to
     * another holder for the length of every build after a translation change.
     */
    compiled: ReadonlySet<string>;
    /**
     * The targets the selected scheme builds, where they are known: they come before every other holder, so that a
     * file shared with a target outside it stays with the selected scheme's target whatever was built.
     */
    inScheme?: ReadonlySet<string>;
    selected: string | undefined;
}

/**
 * Each shared file left with one holder: among the holders the selected scheme builds (all, where none is known to),
 * those compiled (all, where none is), the selected one, else the first by name in code units, so no locale decides. Returns the input where nothing is shared; changes nothing in place.
 */
export function oneHolderPerSource<Target extends { name: string; sources: readonly string[] }>(
    targets: readonly Target[],
    options: SharedSourcesOptions
): readonly Target[] {
    const holders = new Map<string, number[]>();
    targets.forEach((target, index) => {
        for (const source of target.sources) {
            const held = holders.get(source);
            if (held === undefined) {
                holders.set(source, [index]);
            } else if (held[held.length - 1] !== index) {
                held.push(index);
            }
        }
    });
    const lost = new Map<number, Set<string>>();
    for (const [source, held] of holders) {
        if (held.length < 2) {
            continue;
        }
        const inScheme = options.inScheme ? held.filter((index) => options.inScheme?.has(targets[index].name) === true) : [];
        const pool = inScheme.length > 0 ? inScheme : held;
        const compiled = pool.filter((index) => options.compiled.has(targets[index].name));
        const among = compiled.length > 0 ? compiled : pool;
        const keeper = among.find((index) => targets[index].name === options.selected)
            ?? among.reduce((first, index) => (targets[index].name < targets[first].name ? index : first));
        for (const index of held) {
            if (index !== keeper) {
                let sources = lost.get(index);
                if (sources === undefined) {
                    sources = new Set();
                    lost.set(index, sources);
                }
                sources.add(source);
            }
        }
    }
    if (lost.size === 0) {
        return targets;
    }
    return targets.map((target, index) => {
        const sources = lost.get(index);
        return sources === undefined ? target : { ...target, sources: target.sources.filter((source) => !sources.has(source)) };
    });
}

/** Whether some source is listed by more than one of the targets. */
export function holdsSharedSource(targets: readonly { sources: readonly string[] }[]): boolean {
    const seen = new Set<string>();
    for (const target of targets) {
        for (const source of new Set(target.sources)) {
            if (seen.has(source)) {
                return true;
            }
            seen.add(source);
        }
    }
    return false;
}
