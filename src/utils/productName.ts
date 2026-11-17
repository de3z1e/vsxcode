// No vscode import: scripts/product-name-check.js loads this in plain Node.
import * as path from 'path';

import { getBuildSettingsForTarget, getProjectBuildSettings } from '../parsers/buildSettings';
import { INHERITED, SettingScope } from '../parsers/settingScope';

export interface ProductNameTarget {
    name: string;
    productName?: string;
    buildConfigurationListId?: string;
}

/**
 * `PRODUCT_NAME` as Xcode evaluates it for the target, which names `<name>.app`. The `productName` field is only what
 * Xcode wrote when the target was made (Xcode 27's template writes `MyApp`), so it is the guess for a value this can't evaluate.
 */
export function resolveProductName(contents: string, target: ProductNameTarget, projectFile: string, configurationName: string = 'Debug'): string {
    const targetSettings = target.buildConfigurationListId
        ? getBuildSettingsForTarget(contents, target.buildConfigurationListId, configurationName)
        : null;
    const scope = new SettingScope(targetSettings, getProjectBuildSettings(contents, configurationName), new Map([
        ['TARGET_NAME', target.name],
        ['PROJECT_NAME', path.basename(projectFile, '.xcodeproj')]
    ]));
    const raw = scope.raw('PRODUCT_NAME');
    if (typeof raw === 'string') {
        const evaluated = scope.evaluate(raw, ['PRODUCT_NAME']);
        const name = evaluated.text.trim();
        if (evaluated.complete && name.length > 0 && !name.includes(INHERITED)) {
            return name;
        }
    }
    return target.productName || target.name;
}
