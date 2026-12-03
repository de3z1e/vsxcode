// No vscode import: the build graph and the product name's resolution load this in plain Node.
import type { BuildSettings } from '../types/interfaces';
import { LIST_SETTINGS, settingsFromRaw } from './buildSettings';
import { c99ExtIdentifier } from '../utils/c99Identifier';

/** Kept in this spelling through an evaluation, for the list merge that follows. */
export const INHERITED = '$(inherited)';

export interface Evaluated {
    text: string;
    /** False when a name in the text is defined nowhere, which Xcode reads as empty. */
    complete: boolean;
}

/** A record's own value for a key: build setting names such as `constructor` must not reach the prototype. */
export function own<Value>(record: Readonly<Record<string, Value>> | undefined, key: string): Value | undefined {
    return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** Whether a level's value is nothing but `$(inherited)`: the level then sets nothing of its own, also for a scalar. */
function inheritsOnly(value: string | string[] | undefined): boolean {
    const text = Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;
    return text !== undefined && /^\s*(?:\$\(inherited\)|\$\{inherited\})\s*$/.test(text);
}

/**
 * Where the reference opened at `start` (`$(` or `${`) closes, nested references skipped: the index of its closing
 * bracket, or -1 when it never closes.
 */
export function referenceEnd(text: string, start: number): number {
    const open = text[start + 1];
    const close = open === '(' ? ')' : '}';
    let depth = 0;
    for (let index = start + 1; index < text.length; index++) {
        const character = text[index];
        if (character === '$' && (text[index + 1] === '(' || text[index + 1] === '{')) {
            const end = referenceEnd(text, index);
            if (end < 0) {
                return -1;
            }
            index = end;
        } else if (character === open) {
            depth += 1;
        } else if (character === close) {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return -1;
}

/**
 * The words of a list value as Xcode splits them (measured with Xcode 27.2): at whitespace outside quotes and
 * references, as a shell splits words. Quotes and backslashes stay in the words for `expandWord` to read; a reference,
 * nested ones included, is one piece of its word, and an unclosed one takes the rest of the value.
 */
export function splitWords(text: string): string[] {
    const words: string[] = [];
    let current = '';
    let started = false;
    let quote: '"' | "'" | undefined;
    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (character === '$' && (text[index + 1] === '(' || text[index + 1] === '{')) {
            const end = referenceEnd(text, index);
            const stop = end < 0 ? text.length : end + 1;
            current += text.slice(index, stop);
            started = true;
            index = stop - 1;
        } else if (character === '\\' && quote !== "'" && index + 1 < text.length) {
            current += text.slice(index, index + 2);
            started = true;
            index += 1;
        } else if (quote !== undefined) {
            current += character;
            if (character === quote) {
                quote = undefined;
            }
        } else if (character === '"' || character === "'") {
            current += character;
            quote = character;
            started = true;
        } else if (/\s/.test(character)) {
            if (started) {
                words.push(current);
                current = '';
                started = false;
            }
        } else {
            current += character;
            started = true;
        }
    }
    if (started) {
        words.push(current);
    }
    return words;
}

/**
 * A target's build settings as Xcode evaluates them (measured with Xcode 27.2): `$(NAME)` and `${NAME}` followed through
 * the names Xcode sets itself (`known`: `$(SDKROOT)` is the SDK's folder even where the project spells `auto`), then the
 * settings given on xcodebuild's command line (`commandLine`, which come before every level of the project file, as
 * xcodebuild's do), then the target's settings, then the project's, with the operator `c99extidentifier`. A reference's
 * name is evaluated first, so `$(A_$(B))` and `$($(B))` are followed; an empty name (`$()`) is empty, and an unclosed
 * reference drops the rest of the value, as in Xcode. A setting that names itself asks for the level above, which isn't
 * modelled: it reads as defined nowhere. `$(inherited)` in a setting a value refers to, or in a scalar, is the same
 * setting from the next level down, and below the project the setting's Xcode default; in a value evaluated on its own
 * it is left in place, in the `$(…)` spelling, for the list merge that follows. A value that is nothing but
 * `$(inherited)` counts as not set at its level, so a scalar written that way takes the next level's value.
 */
export class SettingScope {
    constructor(
        private readonly target: BuildSettings | null,
        private readonly project: BuildSettings | null,
        private readonly known: ReadonlyMap<string, string>,
        private readonly commandLine: Readonly<Record<string, string>> = {}
    ) {}

    /** The first level from `from` on (0 the command line, 1 the target, 2 the project) that sets the key, and its value. */
    private given(key: string, from = 0): { value: string | string[]; level: number } | undefined {
        const levels = [own(this.commandLine, key), own(this.target?.raw, key), own(this.project?.raw, key)];
        for (let level = from; level < levels.length; level++) {
            const value = levels[level];
            if (value !== undefined && !inheritsOnly(value)) {
                return { value, level };
            }
        }
        return undefined;
    }

    /** A setting as it is given: on the command line, else the target's when the target defines it, else the project's. */
    raw(key: string): string | string[] | undefined {
        return this.given(key)?.value;
    }

    /**
     * A scalar setting evaluated from the level that sets it, its `$(inherited)` the same setting from the next level
     * down; below the project, and when no level sets it, `below` (the setting's Xcode default), else empty.
     */
    scalar(key: string, below?: string, seen: readonly string[] = [key], from = 0): Evaluated {
        const found = this.given(key, from);
        if (!found) {
            return below === undefined ? { text: '', complete: true } : this.evaluate(below, seen);
        }
        const text = Array.isArray(found.value) ? found.value.join(' ') : found.value;
        return this.evaluate(text, seen, () => this.scalar(key, below, seen, found.level + 1));
    }

    /** A scalar setting evaluated; empty when no level defines it. A list is joined with spaces, as Xcode holds it. */
    value(key: string): string {
        return this.scalar(key).text.trim();
    }

    isYes(key: string): boolean {
        return this.value(key).toUpperCase() === 'YES';
    }

    /**
     * `text` with its references followed; `inherited` gives `$(inherited)` its value, which is otherwise left in place.
     * Incomplete when a name is defined nowhere or an operator other than `c99extidentifier` is asked for.
     */
    evaluate(text: string, seen: readonly string[] = [], inherited?: () => Evaluated): Evaluated {
        let complete = true;
        let out = '';
        for (let index = 0; index < text.length;) {
            if (text[index] !== '$' || (text[index + 1] !== '(' && text[index + 1] !== '{')) {
                out += text[index];
                index += 1;
                continue;
            }
            const end = referenceEnd(text, index);
            if (end < 0) {
                // Unclosed: Xcode drops it and the rest of the value (`App$(UNCLOSED` gives `App`).
                break;
            }
            const inner = this.evaluate(text.slice(index + 2, end), seen, inherited);
            complete &&= inner.complete;
            const [name, ...operators] = inner.text.split(':');
            let value: Evaluated | undefined;
            if (name === 'inherited') {
                value = inherited ? inherited() : { text: INHERITED, complete: operators.length === 0 };
            } else if (name === '') {
                // `$()`, what `$($(UNDEFINED))` leaves, is empty in Xcode.
                value = { text: '', complete: true };
            } else {
                value = this.lookup(name, seen);
            }
            if (!value || !value.complete || operators.some((operator) => operator !== 'c99extidentifier')) {
                complete = false;
                out += value?.text ?? '';
            } else {
                out += operators.reduce((result) => c99ExtIdentifier(result), value.text);
            }
            index = end + 1;
        }
        return { text: out, complete };
    }

    /**
     * One word of a list value as Xcode 27.2 expands it: a lone unquoted reference (nested ones included) to a project
     * setting splices that setting's words, a name Xcode sets stays one word, spaces and all. Incomplete when a name is
     * defined nowhere.
     */
    expandWord(word: string, seen: readonly string[] = []): { items: string[]; complete: boolean } {
        return this.expandOne(word, seen);
    }

    /** A list value's items as Xcode expands them: its words (each array element split too), each expanded. */
    listWords(value: string | readonly string[], seen: readonly string[] = []): { items: string[]; complete: boolean } {
        let complete = true;
        const items: string[] = [];
        for (const word of (typeof value === 'string' ? [value] : value).flatMap(splitWords)) {
            const expanded = this.expandOne(word, seen);
            complete &&= expanded.complete;
            items.push(...expanded.items);
        }
        return { items, complete };
    }

    /**
     * Expands one word; inside a referenced setting (`settingWords`), `inheritedWords` gives a standalone `$(inherited)`
     * the next level's words and `inheritedScalar` gives a compound word's `$(inherited)` the next level's text.
     */
    private expandOne(
        word: string,
        seen: readonly string[],
        inheritedWords?: () => { items: string[]; complete: boolean },
        inheritedScalar?: () => Evaluated
    ): { items: string[]; complete: boolean } {
        if ((word.startsWith('$(') || word.startsWith('${')) && referenceEnd(word, 0) === word.length - 1) {
            const inner = this.evaluate(word.slice(2, -1), seen, inheritedScalar);
            if (!inner.text.includes(':')) {
                const name = inner.text;
                if (name === 'inherited') {
                    if (!inheritedWords) {
                        return { items: [INHERITED], complete: inner.complete };
                    }
                    const next = inheritedWords();
                    return { items: next.items, complete: inner.complete && next.complete };
                }
                if (name === '') {
                    return { items: [], complete: inner.complete };
                }
                const known = this.known.get(name);
                if (known !== undefined) {
                    return { items: [known], complete: inner.complete };
                }
                if (seen.includes(name)) {
                    return { items: [], complete: false };
                }
                const spliced = this.settingWords(name, [...seen, name], 0);
                return { items: spliced.items, complete: inner.complete && spliced.complete };
            }
        }
        const value = this.wordValue(word, seen, inheritedScalar);
        return { items: [value.text], complete: value.complete };
    }

    /**
     * A project setting's own words from the level `from` on, each expanded, `$(inherited)` among them the next level's.
     * Below the last level that is Xcode's default, empty; a setting no level sets is defined nowhere.
     */
    private settingWords(name: string, seen: readonly string[], from: number): { items: string[]; complete: boolean } {
        const found = this.given(name, from);
        if (!found) {
            return { items: [], complete: from > 0 };
        }
        const nextWords = (): { items: string[]; complete: boolean } => this.settingWords(name, seen, found.level + 1);
        const nextScalar = (): Evaluated => this.scalar(name, undefined, seen, found.level + 1);
        let complete = true;
        const items: string[] = [];
        for (const word of (typeof found.value === 'string' ? [found.value] : found.value).flatMap(splitWords)) {
            const expanded = this.expandOne(word, seen, nextWords, nextScalar);
            complete &&= expanded.complete;
            items.push(...expanded.items);
        }
        return { items, complete };
    }

    /** A word evaluated as one: references followed, quotes removed, backslashes read with POSIX shell rules. */
    private wordValue(word: string, seen: readonly string[], inherited?: () => Evaluated): Evaluated {
        let complete = true;
        let out = '';
        let quote: '"' | "'" | undefined;
        for (let index = 0; index < word.length; index++) {
            const character = word[index];
            if (character === '$' && (word[index + 1] === '(' || word[index + 1] === '{')) {
                const end = referenceEnd(word, index);
                if (end < 0) {
                    break;
                }
                const value = this.evaluate(word.slice(index, end + 1), seen, inherited);
                complete &&= value.complete;
                out += value.text;
                index = end;
            } else if (character === '\\' && index + 1 < word.length
                && (quote === undefined || (quote === '"' && '"\\$`'.includes(word[index + 1])))) {
                out += word[index + 1];
                index += 1;
            } else if (quote !== undefined && character === quote) {
                quote = undefined;
            } else if (quote === undefined && (character === '"' || character === "'")) {
                quote = character;
            } else {
                out += character;
            }
        }
        return { text: out, complete };
    }

    /** The settings with every value evaluated, their typed fields rebuilt: what the shared flag computation gets. */
    evaluated(settings: BuildSettings | null): BuildSettings | null {
        if (!settings) {
            return null;
        }
        const raw: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(settings.raw)) {
            if (inheritsOnly(value)) {
                continue;
            }
            raw[key] = typeof value !== 'string' || LIST_SETTINGS.has(key)
                ? this.listWords(value, [key]).items
                : this.evaluate(value, [key]).text;
        }
        return { ...settingsFromRaw(raw, settings.configurationName), targetId: settings.targetId };
    }

    /** A referenced name's value: Xcode's own, else the setting from the level that sets it; undefined when defined nowhere. */
    private lookup(name: string, seen: readonly string[]): Evaluated | undefined {
        const known = this.known.get(name);
        if (known !== undefined) {
            return { text: known, complete: true };
        }
        if (seen.includes(name) || this.given(name) === undefined) {
            return undefined;
        }
        return this.scalar(name, undefined, [...seen, name]);
    }
}
