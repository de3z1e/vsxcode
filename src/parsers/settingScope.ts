// No vscode import: the build graph and the product name's resolution load this in plain Node.
import type { BuildSettings } from '../types/interfaces';
import { settingsFromRaw } from './buildSettings';
import { c99ExtIdentifier } from '../utils/c99Identifier';

/** Kept in this spelling through an evaluation, for the list merge that follows. */
export const INHERITED = '$(inherited)';
const REFERENCE = /\$\(([^()]*)\)|\$\{([^{}]*)\}/g;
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
 * A target's build settings as Xcode evaluates them: `$(NAME)` and `${NAME}` followed through the names Xcode sets
 * itself (`known`: `$(SDKROOT)` is the SDK's folder even where the project spells `auto`), then the settings given on
 * xcodebuild's command line (`commandLine`, which come before every level of the project file, as xcodebuild's do),
 * then the target's settings, then the project's, with the operator `c99extidentifier`. A setting that names itself asks for the level above,
 * which isn't modelled: it reads as defined nowhere. `inherited` is left in place, in the `$(…)` spelling, for the
 * list merge that follows; a value that is nothing else counts as not set at its level, so a scalar written that way
 * takes the project's value.
 */
export class SettingScope {
    constructor(
        private readonly target: BuildSettings | null,
        private readonly project: BuildSettings | null,
        private readonly known: ReadonlyMap<string, string>,
        private readonly commandLine: Readonly<Record<string, string>> = {}
    ) {}

    /** A setting as it is given: on the command line, else the target's when the target defines it, else the project's. */
    raw(key: string): string | string[] | undefined {
        const given = own(this.commandLine, key);
        if (given !== undefined) {
            return given;
        }
        for (const level of [this.target, this.project]) {
            const value = own(level?.raw, key);
            if (value !== undefined && !inheritsOnly(value)) {
                return value;
            }
        }
        return undefined;
    }

    /** A scalar setting evaluated; empty when no level defines it. A list is joined with spaces, as Xcode holds it. */
    value(key: string): string {
        const raw = this.raw(key);
        return raw === undefined ? '' : this.evaluate(Array.isArray(raw) ? raw.join(' ') : raw, [key]).text.trim();
    }

    isYes(key: string): boolean {
        return this.value(key).toUpperCase() === 'YES';
    }

    evaluate(text: string, seen: readonly string[] = []): Evaluated {
        let complete = true;
        const evaluated = text.replace(REFERENCE, (_match, round?: string, curly?: string) => {
            const [name, ...operators] = (round ?? curly ?? '').split(':');
            if (name === 'inherited') {
                return INHERITED;
            }
            const value = this.lookup(name, seen);
            if (!value || !value.complete || operators.some((operator) => operator !== 'c99extidentifier')) {
                complete = false;
                return value?.text ?? '';
            }
            return operators.reduce((result) => c99ExtIdentifier(result), value.text);
        });
        return { text: evaluated, complete };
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

    private lookup(name: string, seen: readonly string[]): Evaluated | undefined {
        const known = this.known.get(name);
        if (known !== undefined) {
            return { text: known, complete: true };
        }
        if (seen.includes(name)) {
            return undefined;
        }
        const raw = this.raw(name);
        return raw === undefined ? undefined : this.evaluate(Array.isArray(raw) ? raw.join(' ') : raw, [...seen, name]);
    }
}
