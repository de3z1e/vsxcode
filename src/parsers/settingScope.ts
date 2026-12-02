// No vscode import: the build graph and the product name's resolution load this in plain Node.
import type { BuildSettings } from '../types/interfaces';
import { settingsFromRaw } from './buildSettings';
import { c99ExtIdentifier } from '../utils/c99Identifier';

/** Kept in this spelling through an evaluation, for the list merge that follows. */
export const INHERITED = '$(inherited)';
const WHOLE_REFERENCE = /^(?:\$\(([^():]+)\)|\$\{([^{}:]+)\})$/;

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

    /** One item of a list setting: the words of its value when it is exactly one reference, else the item evaluated. */
    listItem(item: string, seen: readonly string[] = []): { items: string[]; complete: boolean } {
        const whole = WHOLE_REFERENCE.exec(item.trim());
        const name = whole?.[1] ?? whole?.[2];
        if (name !== undefined && name !== 'inherited') {
            const value = this.lookup(name, seen);
            return { items: (value?.text ?? '').split(/\s+/).filter((word) => word.length > 0), complete: value?.complete ?? false };
        }
        const evaluated = this.evaluate(item, seen);
        return { items: [evaluated.text], complete: evaluated.complete };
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
            raw[key] = typeof value === 'string'
                ? this.evaluate(value, [key]).text
                : value.flatMap((item) => this.listItem(item, [key]).items);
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
