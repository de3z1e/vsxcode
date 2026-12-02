// No vscode import: scripts/product-name-check.js loads this in plain Node.
import * as path from 'path';

import { getBuildSettingsForTarget, getProjectBuildSettings } from '../parsers/buildSettings';
import { SettingScope } from '../parsers/settingScope';

export interface ProductNameTarget {
    name: string;
    productName?: string;
    buildConfigurationListId?: string;
}

/** The target's `productName` field, unless it holds a reference (`$(TARGET_NAME)`), which must reach no shell. */
export function productNameGuess(target: Pick<ProductNameTarget, 'name' | 'productName'>): string {
    return target.productName && !/\$[({]/.test(target.productName) ? target.productName : target.name;
}

/**
 * `PRODUCT_NAME` as Xcode evaluates it for the target, which names `<name>.app`: nested references, `$(inherited)` and
 * the configuration's name included (measured with Xcode 27.2). The `productName` field is only what Xcode wrote when the
 * target was made (Xcode 27's template writes `MyApp`), so it is the guess for a value this can't evaluate.
 */
export function resolveProductName(contents: string, target: ProductNameTarget, projectFile: string, configurationName: string = 'Debug'): string {
    const targetSettings = target.buildConfigurationListId
        ? getBuildSettingsForTarget(contents, target.buildConfigurationListId, configurationName)
        : null;
    const scope = new SettingScope(targetSettings, getProjectBuildSettings(contents, configurationName), new Map([
        ['TARGET_NAME', target.name],
        ['PROJECT_NAME', path.basename(projectFile, '.xcodeproj')],
        ['CONFIGURATION', configurationName]
    ]));
    if (typeof scope.raw('PRODUCT_NAME') === 'string') {
        const evaluated = scope.scalar('PRODUCT_NAME');
        const name = evaluated.text.trim();
        if (evaluated.complete && name.length > 0) {
            return name;
        }
    }
    return productNameGuess(target);
}
